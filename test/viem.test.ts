import { describe, expect, it } from 'vitest';
import {
  type Address,
  type Chain,
  type Log,
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeEventTopics,
  encodeAbiParameters,
  toFunctionSelector,
} from 'viem';
import { mainnet } from 'viem/chains';
import {
  decodeDistributionDepositLogs,
  distributorIdFromString,
  orionDistributionActions,
  routerAbi,
} from '../src/viem.js';

const router: Address = '0x3333333333333333333333333333333333333333';
const config: Address = '0x4444444444444444444444444444444444444444';
const vault: Address = '0x1111111111111111111111111111111111111111';
const usdc: Address = '0x2222222222222222222222222222222222222222';
const user: Address = '0x5555555555555555555555555555555555555555';
const executor: Address = '0x6666666666666666666666666666666666666666';
const id = distributorIdFromString('acme');

interface World {
  isVault?: boolean;
  idle?: boolean;
  min?: bigint;
  balance?: bigint;
  allowance?: bigint;
  revertDeposit?: boolean;
  pending?: bigint;
}

// Mocked RPC (no node): answers eth_call by target + selector.
function makeClient(w: World = {}, chain: Chain = mainnet) {
  const s = { isVault: true, idle: true, min: 10n, balance: 1000n, allowance: 1000n, ...w };
  const sel = (sig: string) => toFunctionSelector(sig);
  const enc = (t: 'bool' | 'uint256' | 'address', v: boolean | bigint | string) =>
    encodeAbiParameters([{ type: t }], [v as never]);
  const table: Record<string, () => string> = {
    [`${router}${sel('config()')}`]: () => enc('address', config),
    [`${config}${sel('isOrionVault(address)')}`]: () => enc('bool', s.isVault),
    [`${config}${sel('isDecommissioningVault(address)')}`]: () => enc('bool', false),
    [`${config}${sel('isSystemIdle()')}`]: () => enc('bool', s.idle),
    [`${config}${sel('minDepositAmount()')}`]: () => enc('uint256', s.min),
    [`${vault}${sel('asset()')}`]: () => enc('address', usdc),
    [`${vault}${sel('pendingDepositOf(address)')}`]: () => enc('uint256', s.pending ?? 0n),
    [`${usdc}${sel('balanceOf(address)')}`]: () => enc('uint256', s.balance),
    [`${usdc}${sel('allowance(address,address)')}`]: () => enc('uint256', s.allowance),
    [`${router}${sel('requestDepositWithDistribution(address,bytes32,uint256,address)')}`]: () => {
      if (s.revertDeposit) throw new Error('execution reverted');
      return '0x';
    },
  };
  const calls: { to: string; data: string; from?: string }[] = [];
  const client = createPublicClient({
    chain,
    transport: custom({
      async request({ method, params }) {
        if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
        const { to, data, from } = (params as [{ to: string; data: string; from?: string }])[0];
        calls.push({ to, data, from });
        const h = table[`${to}${data.slice(0, 10)}`];
        if (!h) throw new Error(`unmocked call ${to} ${data.slice(0, 10)}`);
        return h();
      },
    }),
  });
  return { client, calls };
}

describe('distributorIdFromString', () => {
  it('is deterministic bytes32 and rejects empty', () => {
    expect(id).toMatch(/^0x[0-9a-f]{64}$/);
    expect(distributorIdFromString('acme')).toBe(id);
    expect(() => distributorIdFromString('')).toThrow();
  });
});

describe('simulateDeposit (mocked RPC)', () => {
  const run = (w: World, assets = 100n) => {
    const { client, calls } = makeClient(w);
    const a = client.extend(orionDistributionActions({ unsafeRouterAddress: router }));
    return a
      .simulateDeposit({ vault, payer: executor, beneficiary: user, assets, distributorId: id })
      .then((r) => ({ r, calls }));
  };
  const codes = (r: { issues: { code: string }[] }) => r.issues.map((i) => i.code);
  it('ok path sends the exact router calldata in the eth_call', async () => {
    const { r, calls } = await run({});
    expect(r).toMatchObject({ ok: true, issues: [] });
    const last = calls.at(-1)!;
    expect(last.to).toBe(router);
    expect(decodeFunctionData({ abi: routerAbi, data: last.data as `0x${string}` }).args).toEqual([
      vault,
      id,
      100n,
      user,
    ]);
    // The simulation runs as the payer, not the beneficiary.
    expect(last.from?.toLowerCase()).toBe(executor.toLowerCase());
  });
  it('reports each failure up front without an opaque revert', async () => {
    expect(codes((await run({ isVault: false })).r)).toContain('VAULT_NOT_REGISTERED');
    expect(codes((await run({ idle: false })).r)).toContain('SYSTEM_NOT_IDLE');
    expect(codes((await run({}, 5n)).r)).toContain('BELOW_MIN_DEPOSIT');
    expect(codes((await run({ balance: 1n })).r)).toContain('INSUFFICIENT_BALANCE');
    expect(codes((await run({ allowance: 0n })).r)).toContain('INSUFFICIENT_ALLOWANCE');
  });
  it('attributes each issue to the right party', async () => {
    const party = async (w: World, code: string, assets = 100n) =>
      (await run(w, assets)).r.issues.find((i) => i.code === code)?.party;
    expect(await party({ balance: 1n }, 'INSUFFICIENT_BALANCE')).toBe('payer');
    expect(await party({ allowance: 0n }, 'INSUFFICIENT_ALLOWANCE')).toBe('payer');
    expect(await party({ isVault: false }, 'VAULT_NOT_REGISTERED')).toBe('vault');
    expect(await party({ idle: false }, 'SYSTEM_NOT_IDLE')).toBe('system');
    expect(await party({}, 'BELOW_MIN_DEPOSIT', 5n)).toBe('system');
  });
  it('reads balance and allowance of the payer, pending deposit of the beneficiary', async () => {
    const { r, calls } = await run({ pending: 9n });
    expect(r.state).toMatchObject({ payer: executor, beneficiary: user, pendingDeposit: 9n });
    const arg = (to: string, sig: string) =>
      calls.find((c) => c.to === to && c.data.startsWith(toFunctionSelector(sig)))!.data;
    expect(arg(usdc, 'balanceOf(address)').toLowerCase()).toContain(
      executor.slice(2).toLowerCase(),
    );
    expect(arg(usdc, 'allowance(address,address)').toLowerCase()).toContain(
      executor.slice(2).toLowerCase(),
    );
    expect(arg(vault, 'pendingDepositOf(address)').toLowerCase()).toContain(
      user.slice(2).toLowerCase(),
    );
  });
  it('defaults beneficiary to the wallet account and rejects bad addresses', async () => {
    const { client } = makeClient();
    const a = client.extend(orionDistributionActions({ unsafeRouterAddress: router }));
    await expect(a.simulateDeposit({ vault, assets: 1n, distributorId: id })).rejects.toThrow(
      /no beneficiary account/,
    );
    const zero = '0x0000000000000000000000000000000000000000';
    await expect(
      a.simulateDeposit({
        vault,
        payer: executor,
        beneficiary: zero,
        assets: 1n,
        distributorId: id,
      }),
    ).rejects.toMatchObject({ code: 'ZERO_ADDRESS' });
    await expect(
      a.simulateDeposit({
        vault,
        payer: executor,
        beneficiary: '0x12' as never,
        assets: 1n,
        distributorId: id,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ADDRESS' });
  });
  it('surfaces a reverting simulation', async () => {
    const { r } = await run({ revertDeposit: true });
    expect(r.ok).toBe(false);
    expect(r.issues).toEqual([{ code: 'SIMULATION_REVERTED', party: 'unknown' }]);
  });
  it('throws a clear error with no router configured', async () => {
    const { client } = makeClient({}, { ...mainnet, id: 999_999_999 });
    const a = client.extend(orionDistributionActions());
    await expect(
      a.simulateDeposit({ vault, payer: user, beneficiary: user, assets: 1n, distributorId: id }),
    ).rejects.toThrow(/No OrionDistributionRouter/);
  });
});

describe('decodeDistributionDepositLogs', () => {
  const mk = (address: Address): Log => ({
    address,
    topics: encodeEventTopics({
      abi: routerAbi,
      eventName: 'DistributionDeposit',
      args: { distributorId: id, vault, beneficiary: user },
    }) as [`0x${string}`, ...`0x${string}`[]],
    data: encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [executor, 5n]),
    blockNumber: 1n,
    blockHash: `0x${'00'.repeat(32)}` as const,
    transactionHash: `0x${'00'.repeat(32)}` as const,
    transactionIndex: 0,
    logIndex: 0,
    removed: false,
  });
  it('decodes and can filter by router address', () => {
    const logs = [mk(router), mk(vault)];
    const expected = { distributorId: id, vault, beneficiary: user, payer: executor, assets: 5n };
    expect(decodeDistributionDepositLogs(logs)).toEqual([expected, expected]);
    expect(decodeDistributionDepositLogs(logs, { router })).toEqual([expected]);
  });
});
