import { describe, expect, it } from 'vitest';
import {
  type Address,
  type Chain,
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  toFunctionSelector,
} from 'viem';
import { mainnet } from 'viem/chains';
import { distributorIdFromString, orionDistributionActions, routerAbi } from '../src/viem.js';

const router: Address = '0x3333333333333333333333333333333333333333';
const config: Address = '0x4444444444444444444444444444444444444444';
const vault: Address = '0x1111111111111111111111111111111111111111';
const usdc: Address = '0x2222222222222222222222222222222222222222';
const user: Address = '0x5555555555555555555555555555555555555555';
const id = distributorIdFromString('acme');

interface World {
  isVault?: boolean;
  idle?: boolean;
  min?: bigint;
  balance?: bigint;
  allowance?: bigint;
  revertDeposit?: boolean;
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
    [`${vault}${sel('pendingDepositOf(address)')}`]: () => enc('uint256', 0n),
    [`${usdc}${sel('balanceOf(address)')}`]: () => enc('uint256', s.balance),
    [`${usdc}${sel('allowance(address,address)')}`]: () => enc('uint256', s.allowance),
    [`${router}${sel('requestDepositWithDistribution(address,bytes32,uint256)')}`]: () => {
      if (s.revertDeposit) throw new Error('execution reverted');
      return '0x';
    },
  };
  const calls: { to: string; data: string }[] = [];
  const client = createPublicClient({
    chain,
    transport: custom({
      async request({ method, params }) {
        if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
        const { to, data } = (params as [{ to: string; data: string }])[0];
        calls.push({ to, data });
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
      .simulateDeposit({ vault, user, assets, distributorId: id })
      .then((r) => ({ r, calls }));
  };
  it('ok path sends the exact router calldata in the eth_call', async () => {
    const { r, calls } = await run({});
    expect(r).toMatchObject({ ok: true, issues: [] });
    const last = calls.at(-1)!;
    expect(last.to).toBe(router);
    expect(decodeFunctionData({ abi: routerAbi, data: last.data as `0x${string}` }).args).toEqual([
      vault,
      id,
      100n,
    ]);
  });
  it('reports each failure up front without an opaque revert', async () => {
    expect((await run({ isVault: false })).r.issues).toContain('VAULT_NOT_REGISTERED');
    expect((await run({ idle: false })).r.issues).toContain('SYSTEM_NOT_IDLE');
    expect((await run({}, 5n)).r.issues).toContain('BELOW_MIN_DEPOSIT');
    expect((await run({ balance: 1n })).r.issues).toContain('INSUFFICIENT_BALANCE');
    expect((await run({ allowance: 0n })).r.issues).toContain('INSUFFICIENT_ALLOWANCE');
  });
  it('surfaces a reverting simulation', async () => {
    const { r } = await run({ revertDeposit: true });
    expect(r.ok).toBe(false);
    expect(r.issues).toEqual(['SIMULATION_REVERTED']);
  });
  it('throws a clear error with no router configured', async () => {
    const { client } = makeClient({}, { ...mainnet, id: 999_999_999 });
    const a = client.extend(orionDistributionActions());
    await expect(a.simulateDeposit({ vault, user, assets: 1n, distributorId: id })).rejects.toThrow(
      /No OrionDistributionRouter/,
    );
  });
});
