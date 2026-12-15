# @orionfinanceai/distribution-sdk

Minimal TypeScript SDK for calling `OrionDistributionRouter` on Ethereum mainnet, so deposits into
Orion vaults carry a `distributorId` for offchain revenue sharing.

> [npm](https://www.npmjs.com/package/@orionfinanceai/distribution-sdk) · **Version 1.0.1.** Mainnet router:
> [`0x004f0B5f9EA57e350aFEb9CD851FF776332969e8`](https://etherscan.io/address/0x004f0B5f9EA57e350aFEb9CD851FF776332969e8#code).
> Other chains throw `OrionDistributionError` (`ROUTER_NOT_CONFIGURED`).

- Core (`@orionfinanceai/distribution-sdk`): zero runtime dependencies.
- `@orionfinanceai/distribution-sdk/viem`: optional peer dependency `viem` (^2).

## Install

```sh
npm install @orionfinanceai/distribution-sdk
npm install viem   # only if you use the /viem layer
```

Requires Node.js >=22.

## How it works

The router pulls the underlying token from the caller with `transferFrom`, then queues the deposit
in the vault for the caller. A deposit is therefore a batch of two calls:

1. `asset.approve(router, assets)` (exact amount, not unlimited)
2. `router.requestDepositWithDistribution(vault, distributorId, assets)`

```ts
import { buildDepositCalls } from '@orionfinanceai/distribution-sdk';

const calls = buildDepositCalls({
  chainId: 1,
  vault, // Orion vault address
  distributorId, // your bytes32 id, hardcoded in your app
  assets, // bigint, underlying units
  asset, // vault.asset()
});
// EIP-5792: wallet_sendCalls({ calls }), or a Safe / ERC-4337 batch
```

With viem:

```ts
import {
  distributorIdFromString,
  orionDistributionActions,
} from '@orionfinanceai/distribution-sdk/viem';

const distributorId = distributorIdFromString('my-app'); // keccak256(utf8). Not a secret.
const orion = walletClient.extend(orionDistributionActions({ distributorId }));

const check = await orion.simulateDeposit({ vault, assets }); // { ok, issues, state }
if (check.ok || check.issues.every((i) => i === 'INSUFFICIENT_ALLOWANCE')) {
  await orion.requestDepositWithDistribution({ vault, assets });
}
```

`simulateDeposit` checks vault registration, decommissioning, `isSystemIdle`, `minDepositAmount`,
balance and allowance, then runs an `eth_call` of the deposit.

## Important limitations

**The router credits `msg.sender`.** There is no beneficiary parameter. It works when the user's
own account sends the call: EOAs, Safes, ERC-4337 smart accounts. It does **not** work through
intermediary contracts (aggregator executors, bridge destination-call contracts, hook
trampolines). The intermediary would be credited for the deposit instead of the end user.
Verify the execution model of any integration before shipping it.

**Deposits are asynchronous.** The vault queues the request; shares are minted when the Liquidity
Orchestrator settles the epoch. Until then the user can cancel with `vault.cancelDepositRequest`.
Cancellations are not attributed to a distributor onchain.

**Vault reverts pass through.** The vault can still reject a deposit (system not idle,
decommissioning, below minimum, access-control gates `DepositNotAllowed` / `ShareHoldNotAllowed`,
insufficient balance). The access-control gates are not checked by preflight; the `eth_call`
simulation catches them.

## What this does and does not guarantee

- `distributorId` is **unauthenticated**: anyone can pass any value. Hardcode your own.
- The `DistributionDeposit` event is **not proof of retained capital**: a contract can deposit and
  cancel in one transaction. Attribution and revenue share are settled **offchain** from settled
  data, not from this event alone.
- Using this SDK does not by itself guarantee attribution or earnings.
- Address validation in core is shape-only. The viem layer additionally enforces EIP-55 checksums.
- The router address is hardcoded per chain. `unsafeRouterAddress` exists for forks and tests
  only; a wrong value sends the user's approval and funds to an arbitrary contract.

## Development

```sh
pnpm install
pnpm typecheck && pnpm lint && pnpm test && pnpm build
pnpm check:abi <path/to/OrionDistributionRouter.json>   # ABI drift vs protocol-plugins artifact
```

Unit tests run offline (viem layer against a mocked RPC). `test/fork.test.ts` forks mainnet with a
local `anvil` (Foundry required) from the first reachable public RPC, impersonates a USDC holder and
exercises the real router: approve, deposit, `DistributionDeposit`, partial and full
`cancelDepositRequest`. It reads live mainnet state and sends no real transactions.

## Releasing

Bump `version` in `package.json` and update `CHANGELOG.md` in a PR. When it merges to `main`, the
Release workflow publishes that version to npm (trusted publishing, with provenance) after approval
of the `npm-publish` environment. Merges that do not change the version publish nothing.

License: BSD-3-Clause. Security: see [SECURITY.md](SECURITY.md).
