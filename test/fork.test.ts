// Mainnet fork test against the real router, config and vaults, using a local anvil fork.
// Forks mainnet from the first responding public RPC below (read-only requests for public chain
// data). Requires `anvil` (Foundry) on PATH. Only local fork state is touched; no real
// transactions are sent.
import { type ChildProcess, spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Address,
  type PublicClient,
  createPublicClient,
  createTestClient,
  createWalletClient,
  http,
  parseAbi,
  parseEventLogs,
} from 'viem';
import { mainnet } from 'viem/chains';
import { getRouterAddress } from '../src/index.js';
import { distributorIdFromString, orionDistributionActions, routerAbi } from '../src/viem.js';
import { buildDepositCalls } from '../src/index.js';

const PUBLIC_RPCS = [
  'https://ethereum-rpc.publicnode.com',
  'https://eth.llamarpc.com',
  'https://rpc.ankr.com/eth',
  'https://cloudflare-eth.com',
];

async function pickPublicRpc(): Promise<string> {
  for (const url of PUBLIC_RPCS) {
    try {
      const chainId = await createPublicClient({
        transport: http(url, { timeout: 8_000 }),
      }).getChainId();
      if (chainId === 1) return url;
    } catch {
      // try the next one
    }
  }
  throw new Error('no public mainnet RPC reachable');
}
const HOLDER: Address = '0x37305B1cD40574E4C5Ce33f8e8306Be057fD7341'; // USDC holder to impersonate
const PORT = 18545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;
const id = distributorIdFromString('sdk-fork-test');

const configAbi = parseAbi(['function getAllOrionVaults(uint8) view returns (address[])']);
const vaultAbi = parseAbi([
  'function pendingDepositOf(address) view returns (uint256)',
  'function cancelDepositRequest(uint256 amount)',
  'event DepositRequestCancelled(address indexed user, uint256 indexed amount)',
]);
const erc20Abi = parseAbi(['function balanceOf(address) view returns (uint256)']);

describe('mainnet fork (anvil)', () => {
  let anvil: ChildProcess;
  let pub: PublicClient;
  let vault: Address;
  let amount: bigint;

  const wallet = () =>
    createWalletClient({ account: HOLDER, chain: mainnet, transport: http(RPC) }).extend(
      orionDistributionActions({ distributorId: id }),
    );

  beforeAll(async () => {
    const forkUrl = await pickPublicRpc();
    anvil = spawn('anvil', ['--fork-url', forkUrl, '--port', String(PORT), '--silent'], {
      stdio: 'ignore',
    });
    pub = createPublicClient({ chain: mainnet, transport: http(RPC) });
    for (let i = 0; ; i++) {
      try {
        await pub.getChainId();
        break;
      } catch (e) {
        if (i > 60) throw e;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    const test = createTestClient({ mode: 'anvil', chain: mainnet, transport: http(RPC) });
    await test.impersonateAccount({ address: HOLDER });
    await test.setBalance({ address: HOLDER, value: 10n ** 18n });

    // Pick the first whitelisted transparent vault the holder can deposit into.
    const state = wallet();
    const config = (await state.getDepositState({ vault: HOLDER })).config; // router.config()
    const vaults = await pub.readContract({
      address: config,
      abi: configAbi,
      functionName: 'getAllOrionVaults',
      args: [0],
    });
    for (const v of vaults) {
      const s = await state.getDepositState({ vault: v });
      const a = s.minDepositAmount > 1_000_000n ? s.minDepositAmount : 1_000_000n;
      if (s.balance < a) continue;
      // Allowance is 0 on a fresh router, so only allowance may be reported as an issue.
      const r = await state.simulateDeposit({ vault: v, assets: a });
      if (r.issues.every((i) => i === 'INSUFFICIENT_ALLOWANCE')) {
        vault = v;
        amount = a;
        break;
      }
    }
    if (!vault) throw new Error('no vault accepts a deposit from the holder on this fork');
  }, 120_000);

  afterAll(() => {
    anvil?.kill();
  });

  it('reads real state', async () => {
    const s = await wallet().getDepositState({ vault });
    expect(s.router).toBe(getRouterAddress(1));
    expect(s.isVault).toBe(true);
    expect(s.isSystemIdle).toBe(true);
    expect(s.balance).toBeGreaterThanOrEqual(amount);
  });

  it('preflight flags a non-vault address', async () => {
    const r = await wallet().simulateDeposit({ vault: HOLDER, assets: amount });
    expect(r.issues).toContain('VAULT_NOT_REGISTERED');
  });

  it('approves exactly and deposits via the viem action; emits DistributionDeposit', async () => {
    const before = await pub.readContract({
      address: vault,
      abi: vaultAbi,
      functionName: 'pendingDepositOf',
      args: [HOLDER],
    });
    const { hash, approvalHash } = await wallet().requestDepositWithDistribution({
      vault,
      assets: amount,
    });
    expect(approvalHash).toBeDefined();
    const receipt = await pub.waitForTransactionReceipt({ hash });
    expect(receipt.status).toBe('success');
    const [ev] = parseEventLogs({
      abi: routerAbi,
      logs: receipt.logs,
      eventName: 'DistributionDeposit',
    });
    expect(ev?.args).toEqual({ distributorId: id, vault, user: HOLDER, assets: amount });
    const after = await pub.readContract({
      address: vault,
      abi: vaultAbi,
      functionName: 'pendingDepositOf',
      args: [HOLDER],
    });
    expect(after - before).toBe(amount); // credited to the user (msg.sender), not the router
  }, 60_000);

  it('buildDepositCalls batch works when sent by the user', async () => {
    const s = await wallet().getDepositState({ vault });
    const [approve, deposit] = buildDepositCalls({
      chainId: 1,
      vault,
      distributorId: id,
      assets: amount,
      asset: s.asset,
    });
    const w = createWalletClient({ account: HOLDER, chain: mainnet, transport: http(RPC) });
    const before = await pub.readContract({
      address: vault,
      abi: vaultAbi,
      functionName: 'pendingDepositOf',
      args: [HOLDER],
    });
    for (const c of [approve, deposit]) {
      const hash = await w.sendTransaction({ to: c.to, data: c.data, value: c.value });
      expect((await pub.waitForTransactionReceipt({ hash })).status).toBe('success');
    }
    const after = await pub.readContract({
      address: vault,
      abi: vaultAbi,
      functionName: 'pendingDepositOf',
      args: [HOLDER],
    });
    expect(after - before).toBe(amount);
  }, 60_000);

  it('lifecycle: partial cancel, full cancel, and over-cancel revert', async () => {
    const pending = () =>
      pub.readContract({
        address: vault,
        abi: vaultAbi,
        functionName: 'pendingDepositOf',
        args: [HOLDER],
      });
    const { asset } = await wallet().getDepositState({ vault });
    const usdc = () =>
      pub.readContract({
        address: asset,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [HOLDER],
      });
    const w = createWalletClient({ account: HOLDER, chain: mainnet, transport: http(RPC) });
    const cancel = (a: bigint) =>
      w.writeContract({
        address: vault,
        abi: vaultAbi,
        functionName: 'cancelDepositRequest',
        args: [a],
      });

    // Both earlier deposits sit in one queue entry for the user.
    const queued = await pending();
    expect(queued).toBeGreaterThanOrEqual(amount * 2n);

    // Partial cancel: refund goes to the user; the event is emitted for the user.
    const bal0 = await usdc();
    const hash = await cancel(amount);
    const receipt = await pub.waitForTransactionReceipt({ hash });
    expect(receipt.status).toBe('success');
    const [ev] = parseEventLogs({
      abi: vaultAbi,
      logs: receipt.logs,
      eventName: 'DepositRequestCancelled',
    });
    expect(ev?.args).toEqual({ user: HOLDER, amount });
    expect(await pending()).toBe(queued - amount);
    expect((await usdc()) - bal0).toBe(amount);

    // Cancelling more than is queued reverts.
    await expect(
      pub.simulateContract({
        account: HOLDER,
        address: vault,
        abi: vaultAbi,
        functionName: 'cancelDepositRequest',
        args: [(await pending()) + 1n],
      }),
    ).rejects.toThrow();

    // Cancel the remainder: queue is empty and all funds are back with the user.
    const rest = await pending();
    const bal1 = await usdc();
    expect((await pub.waitForTransactionReceipt({ hash: await cancel(rest) })).status).toBe(
      'success',
    );
    expect(await pending()).toBe(0n);
    expect((await usdc()) - bal1).toBe(rest);
    expect(await usdc()).toBe(bal0 + queued);
  }, 60_000);
});
