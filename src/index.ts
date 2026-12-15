/**
 * Core of @orionfinanceai/distribution-sdk. Zero runtime dependencies.
 *
 * Builds calldata for OrionDistributionRouter. The router credits `msg.sender`, so these calls
 * must be sent by the end user's own account (EOA, Safe, ERC-4337 account), never via an
 * intermediary contract.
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
      { name: 'user', type: 'address', indexed: true },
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
 * Hardcoded router address per chain id. Mainnet deployment: tx
 * 0x8da6cac4c03abb433b4bb4195811e62b4fd04c448750ebfd36bfacdad5290725, verified on Etherscan.
 * Its `config()` is OrionConfig 0xAba49f4eb48659fCb1f891b55D7a7b835C05af5E.
 */
export const ROUTER_ADDRESSES: Partial<Record<number, Address>> = {
  1: '0x004f0B5f9EA57e350aFEb9CD851FF776332969e8',
};

/** 4-byte selector of `requestDepositWithDistribution(address,bytes32,uint256)`. */
export const REQUEST_DEPOSIT_WITH_DISTRIBUTION_SELECTOR: Hex = '0x8ce9a1eb';
/** 4-byte selector of ERC-20 `approve(address,uint256)`. */
export const ERC20_APPROVE_SELECTOR: Hex = '0x095ea7b3';

const MAX_UINT256 = (1n << 256n) - 1n;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export type ErrorCode =
  | 'ROUTER_NOT_CONFIGURED'
  | 'INVALID_ADDRESS'
  | 'ZERO_ADDRESS'
  | 'INVALID_AMOUNT'
  | 'INVALID_DISTRIBUTOR_ID';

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
): Hex {
  assertAddress('vault', vault);
  assertBytes32('distributorId', distributorId);
  assertAmount('assets', assets);
  return `${REQUEST_DEPOSIT_WITH_DISTRIBUTION_SELECTOR}${word(vault.slice(2))}${word(
    distributorId.slice(2),
  )}${word(assets.toString(16))}` as Hex;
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
   * UNSAFE: replaces the hardcoded router. A wrong address sends the user's approval and funds
   * to an arbitrary contract. Only use for local forks/testing.
   */
  unsafeRouterAddress?: Address;
}

/**
 * Returns `[approve(router, assets), requestDepositWithDistribution(...)]` for one atomic batch
 * (EIP-5792 `wallet_sendCalls`, Safe, ERC-4337). The approval is for the exact amount.
 * Both calls MUST be sent by the depositing user's own account.
 */
export function buildDepositCalls(params: BuildDepositCallsParams): [Call, Call] {
  const router = params.unsafeRouterAddress ?? getRouterAddress(params.chainId);
  assertAddress('router', router);
  assertAddress('asset', params.asset);
  return [
    { to: params.asset, data: encodeErc20Approve(router, params.assets), value: 0n },
    {
      to: router,
      data: encodeRequestDepositWithDistribution(params.vault, params.distributorId, params.assets),
      value: 0n,
    },
  ];
}
