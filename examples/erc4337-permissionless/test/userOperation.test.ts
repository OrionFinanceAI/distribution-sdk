import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Address,
  createTestClient,
  createWalletClient,
  decodeErrorResult,
  getAddress,
  http,
  parseAbi,
} from 'viem';
import { entryPoint07Address, type SmartAccount } from 'viem/account-abstraction';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';
import { toSimpleSmartAccount } from 'permissionless/accounts';
import {
  decodeDistributionDepositLogs,
  orionDistributionActions,
  routerAbi,
} from '@orionfinanceai/distribution-sdk/viem';
import { buildUserOperationCalls } from '../src/depositCalls';
import { distributorId, type Fork, getRouterAddress, HOLDER, startFork, vaultAbi } from './fork';
import { submitUserOperation } from './localBundler';

const erc20Abi = parseAbi([
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
]);
const BENEFICIARY: Address = getAddress('0x00000000000000000000000000000000000b0b01');

describe('ERC-4337 smart account deposit on a mainnet fork', () => {
  let fork: Fork;
  let account: SmartAccount;
  let bundler: ReturnType<typeof createWalletClient>;

  const pending = (who: Address) =>
    fork.client.readContract({
      address: fork.vault,
      abi: vaultAbi,
      functionName: 'pendingDepositOf',
      args: [who],
    });
  const tokenBalance = (who: Address) =>
    fork.client.readContract({
      address: fork.asset,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [who],
    });
  const input = (beneficiary: Address) => ({
    chainId: 1,
    vault: fork.vault,
    distributorId,
    assets: fork.amount,
    asset: fork.asset,
    beneficiary,
  });

  beforeAll(async () => {
    fork = await startFork();
    const admin = createTestClient({ mode: 'anvil', chain: mainnet, transport: http(fork.rpc) });

    // A permissionless.js SimpleAccount (EntryPoint 0.7), owned by a random key used only here.
    account = await toSimpleSmartAccount({
      client: fork.client,
      owner: privateKeyToAccount(generatePrivateKey()),
      entryPoint: { address: entryPoint07Address, version: '0.7' },
    });
    // The account is not deployed yet: its first UserOperation deploys it through the factory.
    expect(await fork.client.getCode({ address: account.address })).toBeUndefined();

    // ETH for the account to prefund the EntryPoint (no paymaster), and for the bundler EOA.
    const bundlerAccount = privateKeyToAccount(generatePrivateKey());
    await admin.setBalance({ address: account.address, value: 10n ** 18n });
    await admin.setBalance({ address: bundlerAccount.address, value: 10n ** 18n });
    bundler = createWalletClient({
      account: bundlerAccount,
      chain: mainnet,
      transport: http(fork.rpc),
    });

    // Fund the (counterfactual) account with the vault asset from the impersonated holder.
    const holder = createWalletClient({
      account: HOLDER,
      chain: mainnet,
      transport: http(fork.rpc),
    });
    const hash = await holder.writeContract({
      address: fork.asset,
      abi: erc20Abi,
      functionName: 'transfer',
      args: [account.address, fork.amount * 5n],
    });
    await fork.client.waitForTransactionReceipt({ hash });
  }, 120_000);

  afterAll(() => fork?.stop());

  it('first UserOperation deploys the account and deposits for it, in one batch', async () => {
    const orion = fork.client.extend(orionDistributionActions({ distributorId }));
    const pre = await orion.simulateDeposit({
      vault: fork.vault,
      assets: fork.amount,
      payer: account.address,
      beneficiary: account.address,
    });
    expect(pre.issues).toEqual([{ code: 'INSUFFICIENT_ALLOWANCE', party: 'payer' }]);

    const pendingBefore = await pending(account.address);
    const balanceBefore = await tokenBalance(account.address);
    const { receipt, success } = await submitUserOperation({
      client: fork.client,
      bundler,
      account,
      calls: buildUserOperationCalls(input(account.address)),
    });
    expect(receipt.status).toBe('success');
    expect(success).toBe(true); // the UserOperation itself executed, not just the handleOps call

    expect(await fork.client.getCode({ address: account.address })).toBeDefined(); // deployed
    expect((await pending(account.address)) - pendingBefore).toBe(fork.amount);
    expect(balanceBefore - (await tokenBalance(account.address))).toBe(fork.amount);
    expect(
      await fork.client.readContract({
        address: fork.asset,
        abi: erc20Abi,
        functionName: 'allowance',
        args: [account.address, getRouterAddress(1)],
      }),
    ).toBe(0n); // exact approval consumed
    expect(decodeDistributionDepositLogs(receipt.logs, { router: getRouterAddress(1) })).toEqual([
      {
        distributorId,
        vault: fork.vault,
        beneficiary: account.address,
        payer: account.address,
        assets: fork.amount,
      },
    ]);
  });

  it('smart account pays for a different beneficiary, who owns the queued deposit', async () => {
    const accountPending = await pending(account.address);
    const accountBalance = await tokenBalance(account.address);
    expect(await pending(BENEFICIARY)).toBe(0n);

    const { receipt, success } = await submitUserOperation({
      client: fork.client,
      bundler,
      account,
      calls: buildUserOperationCalls(input(BENEFICIARY)),
    });
    expect(success).toBe(true);

    expect(await pending(BENEFICIARY)).toBe(fork.amount);
    expect(await pending(account.address)).toBe(accountPending);
    expect(accountBalance - (await tokenBalance(account.address))).toBe(fork.amount);
    expect(decodeDistributionDepositLogs(receipt.logs, { router: getRouterAddress(1) })).toEqual([
      {
        distributorId,
        vault: fork.vault,
        beneficiary: BENEFICIARY,
        payer: account.address,
        assets: fork.amount,
      },
    ]);
  });

  it('a deposit that reverts leaves no approval behind (the batch is atomic)', async () => {
    const allowance = () =>
      fork.client.readContract({
        address: fork.asset,
        abi: erc20Abi,
        functionName: 'allowance',
        args: [account.address, getRouterAddress(1)],
      });
    const before = await allowance();
    // An unregistered vault makes the router revert inside the UserOperation's call.
    const { success, revertReason } = await submitUserOperation({
      client: fork.client,
      bundler,
      account,
      calls: buildUserOperationCalls({ ...input(BENEFICIARY), vault: HOLDER }),
    });
    expect(success).toBe(false);
    // The failure is the router's own error, not a gas or signature problem.
    expect(decodeErrorResult({ abi: routerAbi, data: revertReason! })).toMatchObject({
      errorName: 'VaultNotAllowed',
      args: [HOLDER],
    }); // handleOps succeeded, the UserOperation's execution reverted
    expect(await allowance()).toBe(before); // the approve was rolled back with it
  });
});
