import { type Address, type Hex, buildDepositCalls } from '@orionfinanceai/distribution-sdk/viem';

export interface UserOpDepositInput {
  chainId: number;
  /** Orion vault to deposit into. */
  vault: Address;
  /** Your distributor id (bytes32). Use your own; it identifies who is attributed. */
  distributorId: Hex;
  /** Amount in the vault's underlying token units. */
  assets: bigint;
  /** The vault's underlying token (`vault.asset()`). */
  asset: Address;
  /** Depositor of record: the smart account itself, or the user it deposits for. */
  beneficiary: Address;
}

/**
 * The calls for one UserOperation: exact-amount `approve`, then `requestDepositWithDistribution`.
 * Pass them to your smart account (`account.encodeCalls(calls)`, or `calls` in permissionless's
 * `smartAccountClient.sendUserOperation`). The smart account is `msg.sender` of both, so it is the
 * payer.
 */
export function buildUserOperationCalls(input: UserOpDepositInput) {
  return buildDepositCalls(input).map(({ to, data, value }) => ({ to, data, value }));
}
