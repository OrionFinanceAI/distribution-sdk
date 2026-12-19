import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Address,
  type Hex,
  createTestClient,
  createWalletClient,
  getAddress,
  http,
  parseAbi,
  zeroAddress,
} from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { mainnet } from 'viem/chains';
import {
  OrionDistributionError,
  decodeDistributionDepositLogs,
  encodeErc20Approve,
  routerAbi,
} from '@orionfinanceai/distribution-sdk/viem';
import {
  ASSETS_ARG_POS,
  type PostHook,
  orionPostHookFixed,
  orionPostHookPatched,
  patchUint256Arg,
} from '../src/posthook';
import { distributorId, type Fork, getRouterAddress, HOLDER, startFork, vaultAbi } from './fork';

const erc20Abi = parseAbi([
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
]);
const USER: Address = getAddress('0x00000000000000000000000000000000000b0b01');

describe('Trustware posthook shape', () => {
  const base = {
    vault: getAddress('0x00000000000000000000000000000000000a11ce'),
    distributorId,
    asset: getAddress('0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'),
    beneficiary: USER,
  };

  it('fixed mode: target is the router, fundAmount equals the encoded assets', () => {
    const hook = orionPostHookFixed({ ...base, assets: 5_000_000n });
    expect(hook.target).toBe(getRouterAddress(1));
    expect(hook.toApprovalAddress).toBe(hook.target);
    expect(hook.fundToken).toBe(base.asset);
    expect(hook.fundAmount).toBe('5000000');
    expect(hook.fullAmount).toBeUndefined();
    expect(hook.value).toBeUndefined(); // ERC-20 funding: nothing native attached
    expect(hook.callData.slice(0, 10)).toBe('0x37f4e445');
    const assetsWord = hook.callData.slice(
      10 + ASSETS_ARG_POS * 64,
      10 + (ASSETS_ARG_POS + 1) * 64,
    );
    expect(BigInt(`0x${assetsWord}`)).toBe(5_000_000n);
  });

  it('patched mode: no fundAmount, position points at the assets argument', () => {
    const hook = orionPostHookPatched(base);
    expect(hook.fullAmount).toBe(true);
    expect(hook.amountInputPos).toBe(2);
    expect(hook.fundAmount).toBeUndefined();
    expect(hook.toApprovalAddress).toBe(hook.target);
    // Patching the placeholder yields exactly the fixed-mode calldata.
    const fixed = orionPostHookFixed({ ...base, assets: 7_000_000n });
    expect(patchUint256Arg(hook.callData, hook.amountInputPos!, 7_000_000n)).toBe(fixed.callData);
  });

  it('refuses a zero beneficiary and an unsupported chain at build time', () => {
    expect(() => orionPostHookFixed({ ...base, beneficiary: zeroAddress, assets: 1n })).toThrow(
      OrionDistributionError,
    );
    expect(() => orionPostHookFixed({ ...base, assets: 1n, chainId: 8453 })).toThrow(
      OrionDistributionError,
    );
  });
});

describe('destination call on a mainnet fork (simulated provider executor)', () => {
  let fork: Fork;
  // Stands in for whatever contract the routing provider uses to run the destination call. It is
  // the router's msg.sender, so it is the payer. The real executor depends on the provider.
  const executor = privateKeyToAddress(generatePrivateKey());
  let wallet: ReturnType<typeof createWalletClient>;

  const pending = (who: Address) =>
    fork.client.readContract({
      address: fork.vault,
      abi: vaultAbi,
      functionName: 'pendingDepositOf',
      args: [who],
    });
  const balance = (who: Address) =>
    fork.client.readContract({
      address: fork.asset,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [who],
    });

  /** What the provider does with a posthook: grant the allowance, then call `target`. */
  async function runPostHook(hook: PostHook, callData: Hex, amount: bigint) {
    const approve = await wallet.sendTransaction({
      account: executor,
      chain: mainnet,
      to: hook.fundToken!,
      data: encodeErc20Approve(hook.toApprovalAddress!, amount),
    });
    await fork.client.waitForTransactionReceipt({ hash: approve });
    const hash = await wallet.sendTransaction({
      account: executor,
      chain: mainnet,
      to: hook.target,
      data: callData,
    });
    return fork.client.waitForTransactionReceipt({ hash });
  }

  beforeAll(async () => {
    fork = await startFork();
    const admin = createTestClient({ mode: 'anvil', chain: mainnet, transport: http(fork.rpc) });
    await admin.setBalance({ address: executor, value: 10n ** 18n });
    await admin.impersonateAccount({ address: executor });
    wallet = createWalletClient({ chain: mainnet, transport: http(fork.rpc) });
    // The bridged funds land on the executor.
    const fund = await wallet.sendTransaction({
      account: HOLDER,
      chain: mainnet,
      to: fork.asset,
      data: `0xa9059cbb${executor.slice(2).toLowerCase().padStart(64, '0')}${(fork.amount * 4n).toString(16).padStart(64, '0')}`,
    });
    await fork.client.waitForTransactionReceipt({ hash: fund });
  }, 120_000);

  afterAll(() => fork?.stop());

  const input = () => ({
    vault: fork.vault,
    distributorId,
    asset: fork.asset,
    beneficiary: USER,
  });

  it('fixed posthook queues the deposit for the beneficiary, paid by the executor', async () => {
    const hook = orionPostHookFixed({ ...input(), assets: fork.amount });
    const [userBefore, executorBefore] = [await pending(USER), await balance(executor)];

    const receipt = await runPostHook(hook, hook.callData, fork.amount);
    expect(receipt.status).toBe('success');

    expect((await pending(USER)) - userBefore).toBe(fork.amount);
    expect(executorBefore - (await balance(executor))).toBe(fork.amount);
    const [event] = decodeDistributionDepositLogs(receipt.logs, { router: hook.target });
    expect(event).toMatchObject({
      distributorId,
      vault: getAddress(fork.vault),
      beneficiary: USER,
      payer: getAddress(executor),
      assets: fork.amount,
    });
  });

  it('patched posthook: the patched amount is what gets deposited', async () => {
    const hook = orionPostHookPatched(input());
    const patched = patchUint256Arg(hook.callData, hook.amountInputPos!, fork.amount);
    const before = await pending(USER);

    const receipt = await runPostHook(hook, patched, fork.amount);
    expect(receipt.status).toBe('success');
    expect((await pending(USER)) - before).toBe(fork.amount);
  });

  it('an unpatched placeholder would deposit 1 unit, which is why patching must happen', async () => {
    const hook = orionPostHookPatched(input());
    const before = await pending(USER);
    await runPostHook(hook, hook.callData, 1n);
    expect((await pending(USER)) - before).toBe(1n);
  });

  it('an allowance smaller than the encoded amount reverts and moves nothing', async () => {
    const hook = orionPostHookFixed({ ...input(), assets: fork.amount });
    const before = await pending(USER);
    const approve = await wallet.sendTransaction({
      account: executor,
      chain: mainnet,
      to: fork.asset,
      data: encodeErc20Approve(hook.toApprovalAddress!, fork.amount - 1n),
    });
    await fork.client.waitForTransactionReceipt({ hash: approve });
    await expect(
      fork.client.simulateContract({
        address: hook.target,
        abi: routerAbi,
        functionName: 'requestDepositWithDistribution',
        args: [fork.vault, distributorId, fork.amount, USER],
        account: executor,
      }),
    ).rejects.toThrow();
    expect(await pending(USER)).toBe(before);
  });

  it('a vault that is not registered reverts with VaultNotAllowed', async () => {
    await expect(
      fork.client.simulateContract({
        address: getRouterAddress(1),
        abi: routerAbi,
        functionName: 'requestDepositWithDistribution',
        args: [getAddress('0x00000000000000000000000000000000000a11ce'), distributorId, 1n, USER],
        account: executor,
      }),
    ).rejects.toThrow(/VaultNotAllowed/);
  });
});
