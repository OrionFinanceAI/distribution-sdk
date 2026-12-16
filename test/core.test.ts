import { describe, expect, it } from 'vitest';
import {
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  toEventSelector,
  toFunctionSelector,
} from 'viem';
import {
  DISTRIBUTION_DEPOSIT_TOPIC,
  ERC20_APPROVE_SELECTOR,
  OrionDistributionError,
  REQUEST_DEPOSIT_WITH_DISTRIBUTION_SELECTOR,
  buildDepositCalldata,
  buildDepositCalls,
  decodeDistributionDepositLog,
  encodeErc20Approve,
  encodeRequestDepositWithDistribution,
  getRouterAddress,
  routerAbi,
} from '../src/index.js';

const vault = '0x1111111111111111111111111111111111111111';
const asset = '0x2222222222222222222222222222222222222222';
const router = '0x3333333333333333333333333333333333333333';
const user = '0x5555555555555555555555555555555555555555' as const;
const executor = '0x6666666666666666666666666666666666666666' as const;
const id = `0x${'ab'.repeat(32)}` as const;

describe('encoding matches viem', () => {
  it('selectors', () => {
    expect(REQUEST_DEPOSIT_WITH_DISTRIBUTION_SELECTOR).toBe(
      toFunctionSelector('requestDepositWithDistribution(address,bytes32,uint256,address)'),
    );
    expect(DISTRIBUTION_DEPOSIT_TOPIC).toBe(
      toEventSelector('DistributionDeposit(bytes32,address,address,address,uint256)'),
    );
    expect(ERC20_APPROVE_SELECTOR).toBe(toFunctionSelector('approve(address,uint256)'));
  });
  it.each([1n, 1_000_000n, (1n << 256n) - 1n])('deposit assets=%s', (assets) => {
    expect(encodeRequestDepositWithDistribution(vault, id, assets, user)).toBe(
      encodeFunctionData({
        abi: routerAbi,
        functionName: 'requestDepositWithDistribution',
        args: [vault, id, assets, user],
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
    expect(code(() => encodeRequestDepositWithDistribution(zero, id, 1n, user))).toBe(
      'ZERO_ADDRESS',
    );
    expect(code(() => encodeRequestDepositWithDistribution('0x12' as never, id, 1n, user))).toBe(
      'INVALID_ADDRESS',
    );
    expect(code(() => encodeRequestDepositWithDistribution(vault, id, 0n, user))).toBe(
      'INVALID_AMOUNT',
    );
    expect(code(() => encodeRequestDepositWithDistribution(vault, id, 1n << 256n, user))).toBe(
      'INVALID_AMOUNT',
    );
    expect(code(() => encodeRequestDepositWithDistribution(vault, id, 1 as never, user))).toBe(
      'INVALID_AMOUNT',
    );
    expect(code(() => encodeRequestDepositWithDistribution(vault, '0x12', 1n, user))).toBe(
      'INVALID_DISTRIBUTOR_ID',
    );
  });
  it('rejects a zero, malformed or missing beneficiary', () => {
    expect(code(() => encodeRequestDepositWithDistribution(vault, id, 1n, zero))).toBe(
      'ZERO_ADDRESS',
    );
    expect(code(() => encodeRequestDepositWithDistribution(vault, id, 1n, '0x12' as never))).toBe(
      'INVALID_ADDRESS',
    );
    expect(
      code(() => encodeRequestDepositWithDistribution(vault, id, 1n, undefined as never)),
    ).toBe('INVALID_ADDRESS');
    const params: Omit<Parameters<typeof buildDepositCalls>[0], 'beneficiary'> = {
      chainId: 1,
      vault,
      distributorId: id,
      assets: 1n,
      asset,
    };
    expect(code(() => buildDepositCalls({ ...params, beneficiary: zero }))).toBe('ZERO_ADDRESS');
    expect(code(() => buildDepositCalls({ ...params } as never))).toBe('INVALID_ADDRESS');
    expect(code(() => buildDepositCalldata({ ...params, beneficiary: zero }))).toBe('ZERO_ADDRESS');
  });
});

describe('router address', () => {
  it('is configured on mainnet', () => {
    expect(getRouterAddress(1)).toBe('0x29332aD874e1C2495f333F0869a678a6983b9F07');
    expect(getRouterAddress(1)).toBe(getAddress(getRouterAddress(1).toLowerCase() as never));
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
        beneficiary: user,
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
      beneficiary: user,
      unsafeRouterAddress: router,
    });
    expect(approve.to).toBe(asset);
    expect(approve.data).toBe(encodeErc20Approve(router, 42n));
    expect(deposit.to).toBe(router);
    expect(deposit.data).toBe(encodeRequestDepositWithDistribution(vault, id, 42n, user));
    expect([approve.value, deposit.value]).toEqual([0n, 0n]);
  });
});

describe('calldata-only helper', () => {
  it('has no sender assumptions and keeps payer and beneficiary independent', () => {
    const cd = buildDepositCalldata({
      chainId: 1,
      vault,
      distributorId: id,
      assets: 7n,
      asset,
      beneficiary: user,
    });
    expect(cd.router).toBe(getRouterAddress(1));
    expect(cd.deposit.to).toBe(cd.router);
    expect(cd.approval).toEqual({
      to: asset,
      data: encodeErc20Approve(cd.router, 7n),
      spender: cd.router,
      amount: 7n,
    });
    // The beneficiary is the last argument and is independent of whoever calls the router.
    expect(cd.deposit.data).toBe(encodeRequestDepositWithDistribution(vault, id, 7n, user));
    expect(cd.deposit.data).not.toBe(encodeRequestDepositWithDistribution(vault, id, 7n, executor));
  });
});

describe('DistributionDeposit decoding', () => {
  const topics = encodeEventTopics({
    abi: routerAbi,
    eventName: 'DistributionDeposit',
    args: { distributorId: id, vault, beneficiary: user },
  }) as `0x${string}`[];
  const data = encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [executor, 123n]);
  it('decodes into the normalized shape', () => {
    expect(decodeDistributionDepositLog({ topics, data })).toEqual({
      distributorId: id,
      vault,
      beneficiary: user,
      payer: executor,
      assets: 123n,
    });
  });
  it('rejects other events and malformed logs', () => {
    const bad = (l: { topics: `0x${string}`[]; data: `0x${string}` }) => () =>
      decodeDistributionDepositLog(l);
    expect(bad({ topics: [topics[0]!, topics[1]!, topics[2]!], data })).toThrowError(
      OrionDistributionError,
    );
    expect(bad({ topics: [id, ...topics.slice(1)], data })).toThrowError(OrionDistributionError);
    expect(bad({ topics, data: '0x1234' })).toThrowError(OrionDistributionError);
    expect(bad({ topics: [topics[0]!, topics[1]!, id, topics[3]!], data })).toThrowError(
      OrionDistributionError,
    );
  });
});
