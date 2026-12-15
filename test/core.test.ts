import { describe, expect, it } from 'vitest';
import { encodeFunctionData, erc20Abi, toFunctionSelector } from 'viem';
import {
  ERC20_APPROVE_SELECTOR,
  OrionDistributionError,
  REQUEST_DEPOSIT_WITH_DISTRIBUTION_SELECTOR,
  buildDepositCalls,
  encodeErc20Approve,
  encodeRequestDepositWithDistribution,
  getRouterAddress,
  routerAbi,
} from '../src/index.js';

const vault = '0x1111111111111111111111111111111111111111';
const asset = '0x2222222222222222222222222222222222222222';
const router = '0x3333333333333333333333333333333333333333';
const id = `0x${'ab'.repeat(32)}` as const;

describe('encoding matches viem', () => {
  it('selectors', () => {
    expect(REQUEST_DEPOSIT_WITH_DISTRIBUTION_SELECTOR).toBe(
      toFunctionSelector('requestDepositWithDistribution(address,bytes32,uint256)'),
    );
    expect(ERC20_APPROVE_SELECTOR).toBe(toFunctionSelector('approve(address,uint256)'));
  });
  it.each([1n, 1_000_000n, (1n << 256n) - 1n])('deposit assets=%s', (assets) => {
    expect(encodeRequestDepositWithDistribution(vault, id, assets)).toBe(
      encodeFunctionData({
        abi: routerAbi,
        functionName: 'requestDepositWithDistribution',
        args: [vault, id, assets],
      }),
    );
  });
  it('mixed-case addresses are normalised', () => {
    const mixed = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01';
    expect(encodeErc20Approve(mixed, 5n)).toBe(
      encodeFunctionData({
        abi: erc20Abi,
        functionName: 'approve',
        args: [mixed.toLowerCase() as `0x${string}`, 5n],
      }),
    );
  });
});

describe('validation', () => {
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return e instanceof OrionDistributionError ? e.code : 'OTHER';
    }
    return 'NONE';
  };
  const zero = '0x0000000000000000000000000000000000000000';
  it('rejects bad input', () => {
    expect(code(() => encodeRequestDepositWithDistribution(zero, id, 1n))).toBe('ZERO_ADDRESS');
    expect(code(() => encodeRequestDepositWithDistribution('0x12' as never, id, 1n))).toBe(
      'INVALID_ADDRESS',
    );
    expect(code(() => encodeRequestDepositWithDistribution(vault, id, 0n))).toBe('INVALID_AMOUNT');
    expect(code(() => encodeRequestDepositWithDistribution(vault, id, 1n << 256n))).toBe(
      'INVALID_AMOUNT',
    );
    expect(code(() => encodeRequestDepositWithDistribution(vault, id, 1 as never))).toBe(
      'INVALID_AMOUNT',
    );
    expect(code(() => encodeRequestDepositWithDistribution(vault, '0x12', 1n))).toBe(
      'INVALID_DISTRIBUTOR_ID',
    );
  });
});

describe('router address', () => {
  it('is configured on mainnet', () => {
    expect(getRouterAddress(1)).toBe('0x004f0B5f9EA57e350aFEb9CD851FF776332969e8');
  });
  // Synthetic chain id: not a real network, so this never depends on any deployment.
  const UNCONFIGURED_CHAIN_ID = 999_999_999;
  it('throws on an unconfigured chain', () => {
    expect(() => getRouterAddress(UNCONFIGURED_CHAIN_ID)).toThrowError(
      /No OrionDistributionRouter/,
    );
    expect(() =>
      buildDepositCalls({
        chainId: UNCONFIGURED_CHAIN_ID,
        vault,
        distributorId: id,
        assets: 1n,
        asset,
      }),
    ).toThrowError(OrionDistributionError);
  });
  it('builds an approve + deposit batch with explicit override', () => {
    const [approve, deposit] = buildDepositCalls({
      chainId: 1,
      vault,
      distributorId: id,
      assets: 42n,
      asset,
      unsafeRouterAddress: router,
    });
    expect(approve.to).toBe(asset);
    expect(approve.data).toBe(encodeErc20Approve(router, 42n));
    expect(deposit.to).toBe(router);
    expect(deposit.data).toBe(encodeRequestDepositWithDistribution(vault, id, 42n));
    expect([approve.value, deposit.value]).toEqual([0n, 0n]);
  });
});
