# Example: Trustware destination posthook into an Orion vault

Shows how to describe an Orion deposit as a [Trustware](https://docs.trustware.io/guides/vault-destinations)
**destination posthook**, so a user holding any supported asset on any supported chain can end up
with a queued deposit in an Orion vault on Ethereum mainnet. It builds the posthook with
`@orionfinanceai/distribution-sdk` and tests the destination call on a local mainnet fork.

- `src/posthook.ts`: `orionPostHookFixed` (you fix the amount), `orionPostHookPatched` (the provider
  writes in the amount that arrived), and `patchUint256Arg` (models that patching for tests).
- `test/posthook.test.ts`: shape tests plus fork tests of the destination call.

```ts
import { Trustware } from '@trustware/sdk';
import { orionPostHookFixed } from './src/posthook';

const route = await Trustware.buildRoute({
  fromChain: '42161', // user holds USDC on Arbitrum
  toChain: '1', // the router is on Ethereum mainnet
  fromToken: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
  toToken: asset, // vault.asset() on mainnet
  fromAmount: '25000000',
  fromAddress: await Trustware.getAddress(),
  toAddress: user,
  hooks: {
    postHook: orionPostHookFixed({
      vault,
      distributorId, // use your own
      asset,
      assets: 20_000_000n, // must be covered by the route's guaranteed minimum output
      beneficiary: user, // owns the queued deposit, can cancel it, gets the refund
    }),
  },
});
```

## How it maps

| Orion                                                                       | Trustware posthook                                           |
| --------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `OrionDistributionRouter`                                                   | `target`                                                     |
| `requestDepositWithDistribution(vault, distributorId, assets, beneficiary)` | `callData`                                                   |
| router pulls the asset with `transferFrom`                                  | `toApprovalAddress` = router, `fundToken` = the vault asset  |
| `assets`                                                                    | `fundAmount`, or `fullAmount: true` with `amountInputPos: 2` |

The caller of the router is the **payer** and the `beneficiary` argument owns the deposit, so set
`beneficiary` to the end user. The deposit is a queued request, not an immediate share mint.

> **Use your own `distributorId`.** The tests use the obviously fake id string `example-app`. The
> id is unauthenticated and not a secret, but it identifies who gets the offchain revenue share.

## What is tested, and what is not

Tested on a mainnet fork (the destination call only):

- A simulated executor with the allowance granted calls the router with the posthook calldata. The
  beneficiary's pending deposit rises by exactly the amount, the executor pays, and the
  `DistributionDeposit` event carries the executor as payer and the user as beneficiary.
- Patching argument index 2 produces the same calldata as encoding the amount up front, and the
  patched amount is what is deposited. An unpatched placeholder deposits 1 unit.
- A short allowance and an unregistered vault revert and move nothing.

**Not tested, and not claimed:**

- The Trustware API, provider routing, bridging, or `buildRoute` itself. That needs their backend.
- Which contract is `msg.sender` at the router on a real route. It depends on the provider. The
  tests use a stand-in executor, and any caller that holds the asset and approves the router works
  the same way.
- That every provider grants the allowance or supports `fullAmount` for this call. The Trustware
  guide says both are provider dependent.
- The `PostHook` type here is a local copy of the documented fields. Compare it with the type in
  your installed `@trustware/sdk`.

The router exists on Ethereum mainnet only, so routes must end on chain `1`.

## Run

Needs [Foundry](https://getfoundry.sh) (`anvil`) and a mainnet RPC URL in the environment. The URL
is only used for read-only fork requests and is never written to disk.

```sh
pnpm install
MAINNET_RPC_URL=<your mainnet RPC URL> pnpm test
```
