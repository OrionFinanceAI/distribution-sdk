import {
  type Address,
  type Hex,
  buildDepositCalldata,
  getRouterAddress,
} from '@orionfinanceai/distribution-sdk/viem';

/**
 * The destination posthook fields from the Trustware guide "Deposit into vault destinations"
 * (docs.trustware.io). This is a local copy of the documented shape so the example does not pull in
 * the whole `@trustware/sdk` (React, wagmi, ...). Check it against the `PostHook` type exported by
 * your installed `@trustware/sdk` before relying on it.
 */
export interface PostHook {
  target: Address;
  callData: Hex;
  value?: string;
  fundToken?: Address;
  fundAmount?: string;
  estimatedGas?: string;
  toApprovalAddress?: Address;
  fullAmount?: boolean;
  amountInputPos?: number;
  toFallbackAddress?: Address;
  description?: string;
}

export interface OrionPostHookInput {
  /** Orion vault to deposit into. */
  vault: Address;
  /** Your distributor id (bytes32). Use your own; it identifies who is attributed. */
  distributorId: Hex;
  /** The vault's underlying token on the destination chain (`vault.asset()`). */
  asset: Address;
  /** The user who owns the queued deposit (can cancel it and is refunded). Never the zero address. */
  beneficiary: Address;
  /** Destination chain. The router is deployed on Ethereum mainnet (1) only. */
  chainId?: number;
  /** Gas hint for the destination call. Some providers require one. */
  estimatedGas?: string;
}

/** Index of the `assets` argument in `requestDepositWithDistribution(vault, id, assets, beneficiary)`. */
export const ASSETS_ARG_POS = 2;

/**
 * Posthook with a fixed amount: you decide `assets` (destination token base units) up front and
 * make sure the route delivers at least that much. The encoded `assets` and `fundAmount` agree.
 */
export function orionPostHookFixed(input: OrionPostHookInput & { assets: bigint }): PostHook {
  const { router, deposit } = buildDepositCalldata({
    chainId: input.chainId ?? 1,
    vault: input.vault,
    distributorId: input.distributorId,
    asset: input.asset,
    assets: input.assets,
    beneficiary: input.beneficiary,
  });
  return {
    target: router,
    callData: deposit.data,
    fundToken: input.asset,
    fundAmount: input.assets.toString(),
    toApprovalAddress: router,
    estimatedGas: input.estimatedGas ?? '400000',
  };
}

/**
 * Posthook with amount patching: the provider writes the amount that actually arrived into the
 * `assets` argument. The `assets` value encoded here is only a placeholder (1). Whether patching
 * works for this call depends on the provider that resolves the route.
 */
export function orionPostHookPatched(input: OrionPostHookInput): PostHook {
  const { router, deposit } = buildDepositCalldata({
    chainId: input.chainId ?? 1,
    vault: input.vault,
    distributorId: input.distributorId,
    asset: input.asset,
    assets: 1n, // placeholder, replaced by the provider
    beneficiary: input.beneficiary,
  });
  return {
    target: router,
    callData: deposit.data,
    fundToken: input.asset,
    fullAmount: true,
    amountInputPos: ASSETS_ARG_POS,
    toApprovalAddress: router,
    estimatedGas: input.estimatedGas ?? '400000',
  };
}

/**
 * Overwrites one static 32-byte argument in ABI-encoded calldata. This models what a provider does
 * for `fullAmount`; it is here to test the layout, not to replace the provider's patching.
 */
export function patchUint256Arg(callData: Hex, argPos: number, value: bigint): Hex {
  const start = 2 + 8 + argPos * 64; // "0x" + selector + preceding 32-byte words
  if (callData.length < start + 64) throw new Error('callData too short for that argument');
  const word = value.toString(16).padStart(64, '0');
  return `${callData.slice(0, start)}${word}${callData.slice(start + 64)}` as Hex;
}

export { getRouterAddress };
