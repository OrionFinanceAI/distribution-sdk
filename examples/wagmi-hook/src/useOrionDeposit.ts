import { useMutation } from '@tanstack/react-query';
import {
  buildDepositCalls,
  type Address,
  type Hex,
  type PreflightIssue,
  orionDistributionActions,
} from '@orionfinanceai/distribution-sdk/viem';
import { useAccount, useChainId, useConfig, useSendCalls, useSendTransaction } from 'wagmi';
import { getPublicClient, waitForCallsStatus, waitForTransactionReceipt } from 'wagmi/actions';

export interface DepositInput {
  /** Orion vault to deposit into. */
  vault: Address;
  /** Amount in the vault's underlying token units. */
  assets: bigint;
  /** Depositor of record. Defaults to the connected account. */
  beneficiary?: Address;
}

export interface DepositResult {
  /** `sendCalls`: one EIP-5792 batch. `sequential`: approve, then deposit, as two transactions. */
  method: 'sendCalls' | 'sequential';
  /** Transaction hashes in the order they were sent (the deposit is the last one). */
  hashes: Hex[];
}

/** Thrown before anything is sent when a preflight check fails. Each issue names who owns it. */
export class OrionPreflightError extends Error {
  readonly issues: PreflightIssue[];
  constructor(issues: PreflightIssue[]) {
    super(`Deposit preflight failed: ${issues.map((i) => `${i.code} (${i.party})`).join(', ')}`);
    this.name = 'OrionPreflightError';
    this.issues = issues;
  }
}

// Codes wallets use for "I do not implement wallet_sendCalls". A user rejection (4001) is NOT in
// this list: falling back after a rejection would prompt the user a second time.
const UNSUPPORTED_CODES = new Set([4200, -32601, -32004]);

/** True when an error means the wallet has no EIP-5792 batching, so a fallback is appropriate. */
export function isSendCallsUnsupported(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 5; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'number' && UNSUPPORTED_CODES.has(code)) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Deposits into an Orion vault through the distribution router, attributed to `distributorId`.
 *
 * 1. Preflights with the SDK's viem layer, reading the payer's balance and allowance.
 * 2. Tries one EIP-5792 batch (`useSendCalls`): exact approve + deposit.
 * 3. If the wallet does not support batching, sends the same two calls one after the other.
 *
 * The connected account is the payer. `beneficiary` owns the queued deposit.
 */
export function useOrionDeposit({ distributorId }: { distributorId: Hex }) {
  const config = useConfig();
  const chainId = useChainId();
  const { address: payer } = useAccount();
  const { sendCallsAsync } = useSendCalls();
  const { sendTransactionAsync } = useSendTransaction();

  const mutation = useMutation<DepositResult, Error, DepositInput>({
    mutationFn: async ({ vault, assets, beneficiary }) => {
      if (!payer) throw new Error('Connect a wallet first');
      const publicClient = getPublicClient(config, { chainId });
      if (!publicClient) throw new Error('No public client for the connected chain');
      const orion = publicClient.extend(orionDistributionActions({ distributorId }));
      const to = beneficiary ?? payer;

      // A missing allowance is expected: the approval is part of what we are about to send.
      const check = await orion.simulateDeposit({ vault, assets, beneficiary: to, payer });
      const blocking = check.issues.filter((i) => i.code !== 'INSUFFICIENT_ALLOWANCE');
      if (blocking.length) throw new OrionPreflightError(blocking);

      const calls = buildDepositCalls({
        chainId,
        vault,
        distributorId,
        assets,
        asset: check.state.asset,
        beneficiary: to,
      });

      try {
        const { id } = await sendCallsAsync({
          calls: calls.map(({ to, data, value }) => ({ to, data, value })),
        });
        const status = await waitForCallsStatus(config, { id });
        if (status.status !== 'success') throw new Error('The batch did not succeed');
        const hashes = (status.receipts ?? []).map((r) => r.transactionHash);
        return { method: 'sendCalls', hashes };
      } catch (error) {
        if (!isSendCallsUnsupported(error)) throw error;
      }

      // Fallback: two transactions. Skip the approval when the allowance already covers it.
      const hashes: Hex[] = [];
      const [approve, deposit] = calls;
      if (check.state.allowance < assets) {
        const approvalHash = await sendTransactionAsync({ to: approve.to, data: approve.data });
        const receipt = await waitForTransactionReceipt(config, { hash: approvalHash });
        if (receipt.status !== 'success') throw new Error('Approval reverted');
        hashes.push(approvalHash);
      }
      const hash = await sendTransactionAsync({ to: deposit.to, data: deposit.data });
      const receipt = await waitForTransactionReceipt(config, { hash });
      if (receipt.status !== 'success') throw new Error('Deposit reverted');
      hashes.push(hash);
      return { method: 'sequential', hashes };
    },
  });

  return {
    deposit: mutation.mutate,
    depositAsync: mutation.mutateAsync,
    status: mutation.status,
    result: mutation.data,
    error: mutation.error,
    reset: mutation.reset,
  };
}
