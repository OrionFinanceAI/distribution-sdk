import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Safe from '@safe-global/protocol-kit';
import {
  type Address,
  createTestClient,
  createWalletClient,
  getAddress,
  http,
  parseAbi,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';
import {
  decodeDistributionDepositLogs,
  orionDistributionActions,
} from '@orionfinanceai/distribution-sdk/viem';
import { buildSafeDepositTransactions, depositFromSafe } from '../src/safeDeposit';
import { distributorId, type Fork, getRouterAddress, HOLDER, startFork, vaultAbi } from './fork';

const erc20Abi = parseAbi([
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
]);
const BENEFICIARY: Address = getAddress('0x00000000000000000000000000000000000b0b01');

describe('Safe batch deposit on a mainnet fork', () => {
  let fork: Fork;
  let kit: Safe;
  let safe: Address;
  const ownerKey = generatePrivateKey(); // random per run, only ever used on the local fork
  const owner = privateKeyToAccount(ownerKey);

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

  beforeAll(async () => {
    fork = await startFork();
    const admin = createTestClient({ mode: 'anvil', chain: mainnet, transport: http(fork.rpc) });
    await admin.setBalance({ address: owner.address, value: 10n ** 18n });

    // Deploy a 1-of-1 Safe on the fork with Protocol Kit.
    const predicted = await Safe.init({
      provider: fork.rpc,
      signer: ownerKey,
      predictedSafe: {
        safeAccountConfig: { owners: [owner.address], threshold: 1 },
        safeDeploymentConfig: { saltNonce: '0x1' },
      },
    });
    const deployTx = await predicted.createSafeDeploymentTransaction();
    const ownerWallet = createWalletClient({
      account: owner,
      chain: mainnet,
      transport: http(fork.rpc),
    });
    const deployHash = await ownerWallet.sendTransaction({
      to: deployTx.to as Address,
      data: deployTx.data as `0x${string}`,
      value: BigInt(deployTx.value),
    });
    expect((await fork.client.waitForTransactionReceipt({ hash: deployHash })).status).toBe(
      'success',
    );
    safe = (await predicted.getAddress()) as Address;
    kit = await predicted.connect({ provider: fork.rpc, signer: ownerKey, safeAddress: safe });
    expect(await kit.isSafeDeployed()).toBe(true);

    // Fund the Safe with the vault asset from the impersonated holder.
    const holder = createWalletClient({
      account: HOLDER,
      chain: mainnet,
      transport: http(fork.rpc),
    });
    const fundHash = await holder.writeContract({
      address: fork.asset,
      abi: erc20Abi,
      functionName: 'transfer',
      args: [safe, fork.amount * 5n],
    });
    await fork.client.waitForTransactionReceipt({ hash: fundHash });
  }, 120_000);

  afterAll(() => fork?.stop());

  it('builds approve + deposit with the beneficiary encoded', () => {
    const txs = buildSafeDepositTransactions({
      chainId: 1,
      vault: fork.vault,
      distributorId,
      assets: fork.amount,
      asset: fork.asset,
      beneficiary: BENEFICIARY,
    });
    expect(txs.map((t) => t.to)).toEqual([fork.asset, getRouterAddress(1)]);
    expect(txs.map((t) => t.value)).toEqual(['0', '0']);
  });

  it('Safe as payer and beneficiary: one Safe transaction deposits for the Safe', async () => {
    const orion = fork.client.extend(orionDistributionActions({ distributorId }));
    const pre = await orion.simulateDeposit({
      vault: fork.vault,
      assets: fork.amount,
      payer: safe,
      beneficiary: safe,
    });
    expect(pre.issues).toEqual([{ code: 'INSUFFICIENT_ALLOWANCE', party: 'payer' }]);
    expect(pre.state.payer).toBe(safe);

    const nonceBefore = await kit.getNonce();
    const pendingBefore = await pending(safe);
    const balanceBefore = await tokenBalance(safe);
    const hash = await depositFromSafe(kit, {
      chainId: 1,
      vault: fork.vault,
      distributorId,
      assets: fork.amount,
      asset: fork.asset,
      beneficiary: safe,
    });
    const receipt = await fork.client.waitForTransactionReceipt({ hash });
    expect(receipt.status).toBe('success');

    expect(await kit.getNonce()).toBe(nonceBefore + 1); // one Safe transaction, not two
    expect((await pending(safe)) - pendingBefore).toBe(fork.amount);
    expect(balanceBefore - (await tokenBalance(safe))).toBe(fork.amount);
    expect(
      await fork.client.readContract({
        address: fork.asset,
        abi: erc20Abi,
        functionName: 'allowance',
        args: [safe, getRouterAddress(1)],
      }),
    ).toBe(0n); // exact approval consumed
    expect(decodeDistributionDepositLogs(receipt.logs, { router: getRouterAddress(1) })).toEqual([
      { distributorId, vault: fork.vault, beneficiary: safe, payer: safe, assets: fork.amount },
    ]);
  });

  it('Safe pays for a different beneficiary: the beneficiary owns the queued deposit', async () => {
    const safePending = await pending(safe);
    const safeBalance = await tokenBalance(safe);
    expect(await pending(BENEFICIARY)).toBe(0n);

    const hash = await depositFromSafe(kit, {
      chainId: 1,
      vault: fork.vault,
      distributorId,
      assets: fork.amount,
      asset: fork.asset,
      beneficiary: BENEFICIARY,
    });
    const receipt = await fork.client.waitForTransactionReceipt({ hash });
    expect(receipt.status).toBe('success');

    expect(await pending(BENEFICIARY)).toBe(fork.amount);
    expect(await pending(safe)).toBe(safePending); // the Safe owns nothing new
    expect(safeBalance - (await tokenBalance(safe))).toBe(fork.amount); // but it paid
    expect(decodeDistributionDepositLogs(receipt.logs, { router: getRouterAddress(1) })).toEqual([
      {
        distributorId,
        vault: fork.vault,
        beneficiary: BENEFICIARY,
        payer: safe,
        assets: fork.amount,
      },
    ]);
  });

  it('a deposit that would revert is rejected before anything is sent: no approval is left behind', async () => {
    // An unregistered vault makes the router revert. Protocol Kit's gas estimation fails first, so
    // nothing is sent; this does not exercise a mid-batch rollback on chain.
    const allowanceBefore = await fork.client.readContract({
      address: fork.asset,
      abi: erc20Abi,
      functionName: 'allowance',
      args: [safe, getRouterAddress(1)],
    });
    await expect(
      depositFromSafe(kit, {
        chainId: 1,
        vault: HOLDER, // not an Orion vault
        distributorId,
        assets: fork.amount,
        asset: fork.asset,
        beneficiary: BENEFICIARY,
      }),
    ).rejects.toThrow();
    expect(
      await fork.client.readContract({
        address: fork.asset,
        abi: erc20Abi,
        functionName: 'allowance',
        args: [safe, getRouterAddress(1)],
      }),
    ).toBe(allowanceBefore);
  });
});
