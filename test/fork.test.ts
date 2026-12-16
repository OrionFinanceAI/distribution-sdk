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
import { buildDepositCalls, getRouterAddress } from '../src/index.js';
import {
  decodeDistributionDepositLogs,
  distributorIdFromString,
  orionDistributionActions,
  routerAbi,
} from '../src/viem.js';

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
const erc20Abi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);

// Test-only executor, standing in for an aggregator executor or bridge receiver. Runtime bytecode
// compiled with solc 0.8.34 from:
//   contract Executor {
//     function depositFor(address router, address vault, bytes32 id, address asset,
//                         uint256 assets, address user) external {
//       IERC20(asset).transferFrom(user, address(this), assets);   // user approved the executor
//       IERC20(asset).approve(router, assets);
//       IRouter(router).requestDepositWithDistribution(vault, id, assets, user);
//     }
//   }
const EXECUTOR: Address = '0x00000000000000000000000000000000000E0001';
const EXECUTOR_CODE =
  '0x608060405234801561000f575f5ffd5b5060043610610029575f3560e01c8063da50609b1461002d575b5f5ffd5b6100476004803603810190610042919061027b565b610049565b005b8273ffffffffffffffffffffffffffffffffffffffff166323b872dd8230856040518463ffffffff1660e01b815260040161008693929190610322565b6020604051808303815f875af11580156100a2573d5f5f3e3d5ffd5b505050506040513d601f19601f820116820180604052508101906100c6919061038c565b508273ffffffffffffffffffffffffffffffffffffffff1663095ea7b387846040518363ffffffff1660e01b81526004016101029291906103b7565b6020604051808303815f875af115801561011e573d5f5f3e3d5ffd5b505050506040513d601f19601f82011682018060405250810190610142919061038c565b508573ffffffffffffffffffffffffffffffffffffffff166337f4e445868685856040518563ffffffff1660e01b815260040161018294939291906103ed565b5f604051808303815f87803b158015610199575f5ffd5b505af11580156101ab573d5f5f3e3d5ffd5b50505050505050505050565b5f5ffd5b5f73ffffffffffffffffffffffffffffffffffffffff82169050919050565b5f6101e4826101bb565b9050919050565b6101f4816101da565b81146101fe575f5ffd5b50565b5f8135905061020f816101eb565b92915050565b5f819050919050565b61022781610215565b8114610231575f5ffd5b50565b5f813590506102428161021e565b92915050565b5f819050919050565b61025a81610248565b8114610264575f5ffd5b50565b5f8135905061027581610251565b92915050565b5f5f5f5f5f5f60c08789031215610295576102946101b7565b5b5f6102a289828a01610201565b96505060206102b389828a01610201565b95505060406102c489828a01610234565b94505060606102d589828a01610201565b93505060806102e689828a01610267565b92505060a06102f789828a01610201565b9150509295509295509295565b61030d816101da565b82525050565b61031c81610248565b82525050565b5f6060820190506103355f830186610304565b6103426020830185610304565b61034f6040830184610313565b949350505050565b5f8115159050919050565b61036b81610357565b8114610375575f5ffd5b50565b5f8151905061038681610362565b92915050565b5f602082840312156103a1576103a06101b7565b5b5f6103ae84828501610378565b91505092915050565b5f6040820190506103ca5f830185610304565b6103d76020830184610313565b9392505050565b6103e781610215565b82525050565b5f6080820190506104005f830187610304565b61040d60208301866103de565b61041a6040830185610313565b6104276060830184610304565b9594505050505056fea26469706673582212209906de41664d7cb79fd09654e53bb840ad4d4976b095fdc38369ce83a9cd8be864736f6c63430008220033' as const;
const executorAbi = parseAbi([
  'function depositFor(address router, address vault, bytes32 id, address asset, uint256 assets, address user)',
]);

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
      if (r.issues.every((i) => i.code === 'INSUFFICIENT_ALLOWANCE')) {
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
    expect(r.issues).toContainEqual({ code: 'VAULT_NOT_REGISTERED', party: 'vault' });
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
    expect(ev?.args).toEqual({
      distributorId: id,
      vault,
      beneficiary: HOLDER,
      payer: HOLDER,
      assets: amount,
    });
    const after = await pub.readContract({
      address: vault,
      abi: vaultAbi,
      functionName: 'pendingDepositOf',
      args: [HOLDER],
    });
    expect(after - before).toBe(amount); // credited to the beneficiary, not the router
  }, 60_000);

  it('buildDepositCalls batch works when sent by the user', async () => {
    const s = await wallet().getDepositState({ vault });
    const [approve, deposit] = buildDepositCalls({
      chainId: 1,
      vault,
      distributorId: id,
      assets: amount,
      asset: s.asset,
      beneficiary: HOLDER,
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

  it('an executor contract deposits for a user: the user, not the executor, owns the deposit', async () => {
    const test = createTestClient({ mode: 'anvil', chain: mainnet, transport: http(RPC) });
    await test.setCode({ address: EXECUTOR, bytecode: EXECUTOR_CODE });
    const { asset } = await wallet().getDepositState({ vault });
    const w = createWalletClient({ account: HOLDER, chain: mainnet, transport: http(RPC) });
    const pending = (who: Address) =>
      pub.readContract({
        address: vault,
        abi: vaultAbi,
        functionName: 'pendingDepositOf',
        args: [who],
      });
    const usdc = (who: Address) =>
      pub.readContract({ address: asset, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
    const send = async (hash: Promise<`0x${string}`>) =>
      pub.waitForTransactionReceipt({ hash: await hash });

    // The user approves the executor (not the router). The executor then pays and calls the router.
    await send(
      w.writeContract({
        address: asset,
        abi: erc20Abi,
        functionName: 'approve',
        args: [EXECUTOR, amount],
      }),
    );
    const userPending0 = await pending(HOLDER);
    const userBal0 = await usdc(HOLDER);
    const router = getRouterAddress(1);
    const receipt = await send(
      w.writeContract({
        address: EXECUTOR,
        abi: executorAbi,
        functionName: 'depositFor',
        args: [router, vault, id, asset, amount, HOLDER],
      }),
    );
    expect(receipt.status).toBe('success');

    // Event: payer is the executor, beneficiary is the user.
    expect(decodeDistributionDepositLogs(receipt.logs, { router })).toEqual([
      { distributorId: id, vault, beneficiary: HOLDER, payer: EXECUTOR, assets: amount },
    ]);
    // The user owns the queued deposit; the executor owns nothing and holds no funds.
    expect((await pending(HOLDER)) - userPending0).toBe(amount);
    expect(await pending(EXECUTOR)).toBe(0n);
    expect(await usdc(EXECUTOR)).toBe(0n);
    expect(userBal0 - (await usdc(HOLDER))).toBe(amount);

    // Only the beneficiary can cancel; the refund goes to the user.
    await expect(
      pub.simulateContract({
        account: EXECUTOR,
        address: vault,
        abi: vaultAbi,
        functionName: 'cancelDepositRequest',
        args: [amount],
      }),
    ).rejects.toThrow();
    await send(
      w.writeContract({
        address: vault,
        abi: vaultAbi,
        functionName: 'cancelDepositRequest',
        args: [amount],
      }),
    );
    expect(await usdc(HOLDER)).toBe(userBal0);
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
