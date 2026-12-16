/**
 * Core of @orionfinanceai/distribution-sdk. Zero runtime dependencies.
 *
 * Builds calldata for OrionDistributionRouter. The router pulls assets from `msg.sender` (the
 * payer) and queues the deposit for an explicit `beneficiary`, so an intermediary contract can
 * call it on behalf of a user.
 */

export type Address = `0x${string}`;
export type Hex = `0x${string}`;

export interface Call {
  to: Address;
  data: Hex;
  value: bigint;
}

export const routerAbi = [
  {
    type: 'constructor',
    inputs: [{ name: 'config_', type: 'address' }],
    stateMutability: 'nonpayable',
  },
  {
    type: 'function',
    name: 'config',
    inputs: [],
    outputs: [{ name: '', type: 'address' }],
    stateMutability: 'view',
  },
  {
    type: 'function',
    name: 'requestDepositWithDistribution',
    inputs: [
      { name: 'vault', type: 'address' },
      { name: 'distributorId', type: 'bytes32' },
      { name: 'assets', type: 'uint256' },
      { name: 'beneficiary', type: 'address' },
    ],
    outputs: [],
    stateMutability: 'nonpayable',
  },
  {
    type: 'event',
    name: 'DistributionDeposit',
    inputs: [
      { name: 'distributorId', type: 'bytes32', indexed: true },
      { name: 'vault', type: 'address', indexed: true },
      { name: 'beneficiary', type: 'address', indexed: true },
      { name: 'payer', type: 'address', indexed: false },
      { name: 'assets', type: 'uint256', indexed: false },
    ],
    anonymous: false,
  },
  { type: 'error', name: 'ZeroAddress', inputs: [] },
  { type: 'error', name: 'ZeroAmount', inputs: [] },
  { type: 'error', name: 'VaultNotAllowed', inputs: [{ name: 'vault', type: 'address' }] },
  { type: 'error', name: 'ReentrancyGuardReentrantCall', inputs: [] },
  {
    type: 'error',
    name: 'SafeERC20FailedOperation',
    inputs: [{ name: 'token', type: 'address' }],
  },
] as const;

/**
 * Hardcoded router address per chain id (EIP-55 checksummed). Ethereum mainnet deployment,
 * verified source: https://etherscan.io/address/0x29332aD874e1C2495f333F0869a678a6983b9F07#code
 */
export const ROUTER_ADDRESSES: Partial<Record<number, Address>> = {
  1: '0x29332aD874e1C2495f333F0869a678a6983b9F07',
};

/** 4-byte selector of `requestDepositWithDistribution(address,bytes32,uint256,address)`. */
export const REQUEST_DEPOSIT_WITH_DISTRIBUTION_SELECTOR: Hex = '0x37f4e445';
/** topic0 of `DistributionDeposit(bytes32,address,address,address,uint256)`. */
export const DISTRIBUTION_DEPOSIT_TOPIC: Hex =
  '0x9eee9ed16f91e74c531d2cd74228334a81b87114509095a185f90b4af5713677';
/** 4-byte selector of ERC-20 `approve(address,uint256)`. */
export const ERC20_APPROVE_SELECTOR: Hex = '0x095ea7b3';

const MAX_UINT256 = (1n << 256n) - 1n;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export type ErrorCode =
  | 'ROUTER_NOT_CONFIGURED'
  | 'INVALID_ADDRESS'
  | 'ZERO_ADDRESS'
  | 'INVALID_AMOUNT'
  | 'INVALID_DISTRIBUTOR_ID'
  | 'INVALID_LOG';

export class OrionDistributionError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'OrionDistributionError';
    this.code = code;
  }
}

/**
 * Shape check only (`0x` + 40 hex). Core cannot verify EIP-55 checksums without keccak; the
 * `./viem` layer uses viem's strict `isAddress` for that.
 */
export function isAddressShape(value: unknown): value is Address {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);
}

export function isBytes32(value: unknown): value is Hex {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);
}

function assertAddress(name: string, value: unknown): asserts value is Address {
  if (!isAddressShape(value)) {
    throw new OrionDistributionError('INVALID_ADDRESS', `${name} is not a valid address`);
  }
  if (value.toLowerCase() === ZERO_ADDRESS) {
    throw new OrionDistributionError('ZERO_ADDRESS', `${name} must not be the zero address`);
  }
}

function assertAmount(name: string, value: unknown): asserts value is bigint {
  if (typeof value !== 'bigint' || value <= 0n || value > MAX_UINT256) {
    throw new OrionDistributionError(
      'INVALID_AMOUNT',
      `${name} must be a bigint in the range 1..2^256-1`,
    );
  }
}

function assertBytes32(name: string, value: unknown): asserts value is Hex {
  if (!isBytes32(value)) {
    throw new OrionDistributionError('INVALID_DISTRIBUTOR_ID', `${name} must be a 32-byte hex`);
  }
}

const word = (hex: string) => hex.toLowerCase().padStart(64, '0');

/** Returns the router address for `chainId`, or throws if none is configured. */
export function getRouterAddress(chainId: number): Address {
  const address = ROUTER_ADDRESSES[chainId];
  if (!address) {
    throw new OrionDistributionError(
      'ROUTER_NOT_CONFIGURED',
      `No OrionDistributionRouter address is configured for chain ${chainId}`,
    );
  }
  return address;
}

export function encodeRequestDepositWithDistribution(
  vault: Address,
  distributorId: Hex,
  assets: bigint,
  beneficiary: Address,
): Hex {
  assertAddress('vault', vault);
  assertBytes32('distributorId', distributorId);
  assertAmount('assets', assets);
  assertAddress('beneficiary', beneficiary);
  return `${REQUEST_DEPOSIT_WITH_DISTRIBUTION_SELECTOR}${word(vault.slice(2))}${word(
    distributorId.slice(2),
  )}${word(assets.toString(16))}${word(beneficiary.slice(2))}` as Hex;
}

export function encodeErc20Approve(spender: Address, amount: bigint): Hex {
  assertAddress('spender', spender);
  assertAmount('amount', amount);
  return `${ERC20_APPROVE_SELECTOR}${word(spender.slice(2))}${word(amount.toString(16))}` as Hex;
}

export interface BuildDepositCallsParams {
  chainId: number;
  /** Orion vault to deposit into. */
  vault: Address;
  /** Your distributor id (bytes32). Hardcode it; it is unauthenticated. */
  distributorId: Hex;
  /** Amount of underlying, in its smallest unit. */
  assets: bigint;
  /** The vault's underlying token (read `vault.asset()`); the approve target. */
  asset: Address;
  /**
   * Depositor of record: owns the queued deposit, can cancel it and receives the shares. Typically
   * the user's account, or the user on whose behalf an executor acts. Must not be the zero address.
   */
  beneficiary: Address;
  /**
   * UNSAFE: replaces the hardcoded router. A wrong address sends the payer's approval and funds
   * to an arbitrary contract. Only use for local forks/testing.
   */
  unsafeRouterAddress?: Address;
}

/**
 * Returns `[approve(router, assets), requestDepositWithDistribution(...)]` for one atomic batch
 * (EIP-5792 `wallet_sendCalls`, Safe, ERC-4337). The approval is for the exact amount. The sender
 * of the batch is the payer (assets are pulled from it); `beneficiary` owns the queued deposit.
 */
export function buildDepositCalls(params: BuildDepositCallsParams): [Call, Call] {
  const { approval, deposit } = buildDepositCalldata(params);
  return [
    { to: approval.to, data: approval.data, value: 0n },
    { to: deposit.to, data: deposit.data, value: 0n },
  ];
}

export interface DepositCalldata {
  /** The router the deposit call targets (and the ERC-20 spender). */
  router: Address;
  /** `asset.approve(router, assets)`. Whoever calls the router must be the one who approved it. */
  approval: { to: Address; data: Hex; spender: Address; amount: bigint };
  /** `router.requestDepositWithDistribution(vault, distributorId, assets, beneficiary)`. */
  deposit: { to: Address; data: Hex };
}

/**
 * Calldata only, with no sender assumptions, for aggregator, bridge and hook integrators who embed
 * the router call in their own contract flow. The router pulls `assets` from whichever address
 * calls it (`msg.sender`), so that address must hold the tokens and have approved `approval.spender`
 * for at least `approval.amount`. The deposit is queued for `beneficiary`.
 */
export function buildDepositCalldata(params: BuildDepositCallsParams): DepositCalldata {
  const router = params.unsafeRouterAddress ?? getRouterAddress(params.chainId);
  assertAddress('router', router);
  assertAddress('asset', params.asset);
  return {
    router,
    approval: {
      to: params.asset,
      data: encodeErc20Approve(router, params.assets),
      spender: router,
      amount: params.assets,
    },
    deposit: {
      to: router,
      data: encodeRequestDepositWithDistribution(
        params.vault,
        params.distributorId,
        params.assets,
        params.beneficiary,
      ),
    },
  };
}

/** Normalized `DistributionDeposit` shape for indexers. */
export interface DistributionDepositEvent {
  distributorId: Hex;
  vault: Address;
  /** Depositor of record (owns the queued deposit). */
  beneficiary: Address;
  /** Account that funded the deposit (`msg.sender` of the router call). */
  payer: Address;
  assets: bigint;
}

const topicToAddress = (topic: string): Address => `0x${topic.slice(-40)}` as Address;

/**
 * Decodes a raw `DistributionDeposit` log without any dependency. Throws `INVALID_LOG` if the log
 * is not that event. Addresses are returned lowercase; check `log.address` against
 * `getRouterAddress(chainId)` yourself, since anyone can emit a lookalike event.
 */
export function decodeDistributionDepositLog(log: {
  topics: readonly Hex[];
  data: Hex;
}): DistributionDepositEvent {
  const { topics, data } = log;
  if (
    topics.length !== 4 ||
    topics[0]?.toLowerCase() !== DISTRIBUTION_DEPOSIT_TOPIC ||
    !/^0x[0-9a-fA-F]{128}$/.test(data) ||
    !topics.every(isBytes32) ||
    !/^0x0{24}/.test(topics[2]!) ||
    !/^0x0{24}/.test(topics[3]!)
  ) {
    throw new OrionDistributionError('INVALID_LOG', 'not a DistributionDeposit log');
  }
  return {
    distributorId: topics[1]!.toLowerCase() as Hex,
    vault: topicToAddress(topics[2]!.toLowerCase()),
    beneficiary: topicToAddress(topics[3]!.toLowerCase()),
    payer: `0x${data.slice(26, 66).toLowerCase()}` as Address,
    assets: BigInt(`0x${data.slice(66)}`),
  };
}
