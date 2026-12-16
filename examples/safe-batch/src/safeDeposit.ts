import Safe from '@safe-global/protocol-kit';
import { type Address, type Hex, buildDepositCalls } from '@orionfinanceai/distribution-sdk/viem';

export interface SafeDepositInput {
  chainId: number;
  /** Orion vault to deposit into. */
  vault: Address;
  /** Your distributor id (bytes32). Use your own; it identifies who is attributed. */
  distributorId: Hex;
  /** Amount in the vault's underlying token units. */
  assets: bigint;
  /** The vault's underlying token (`vault.asset()`). */
  asset: Address;
  /** Depositor of record. Use the Safe's own address to deposit for the Safe itself. */
  beneficiary: Address;
}

/**
 * The two Safe sub-transactions: exact-amount `approve`, then `requestDepositWithDistribution`.
 * Inside a Safe MultiSend both run with the Safe as `msg.sender`, so the Safe is the payer.
 */
export function buildSafeDepositTransactions(input: SafeDepositInput) {
  return buildDepositCalls(input).map((call) => ({
    to: call.to,
    data: call.data,
    value: call.value.toString(),
  }));
}

/**
 * Executes approve + deposit as ONE Safe transaction (a MultiSend), signed and sent by the
 * connected owner. This works as-is for a Safe with threshold 1. With a higher threshold, create
 * the transaction, collect the other owners' signatures (or propose it through the Safe
 * Transaction Service) and execute once enough are present; that flow is not covered here.
 */
export async function depositFromSafe(protocolKit: Safe, input: SafeDepositInput) {
  const safeTx = await protocolKit.createTransaction({
    transactions: buildSafeDepositTransactions(input),
  });
  const signed = await protocolKit.signTransaction(safeTx);
  const result = await protocolKit.executeTransaction(signed);
  return result.hash as Hex;
}
