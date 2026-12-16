# @orionfinanceai/distribution-sdk

Minimal TypeScript SDK for calling `OrionDistributionRouter` on Ethereum mainnet, so deposits into
Orion vaults carry a `distributorId` for offchain revenue sharing.

> [npm](https://www.npmjs.com/package/@orionfinanceai/distribution-sdk) · **Version 2.0.0.** Mainnet router:
> [`0x29332aD874e1C2495f333F0869a678a6983b9F07`](https://etherscan.io/address/0x29332aD874e1C2495f333F0869a678a6983b9F07#code).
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

`requestDepositWithDistribution(vault, distributorId, assets, beneficiary)` pulls `assets` of the
vault's underlying token from `msg.sender` (the **payer**) and queues the deposit in the vault for
`beneficiary` (the **depositor of record**: owns the queued deposit, can cancel it, receives the
shares). The payer and the beneficiary may differ, so an intermediary contract can deposit on
behalf of a user. A deposit is a batch of two calls, both sent by the payer:

1. `asset.approve(router, assets)` (exact amount, not unlimited)
2. `router.requestDepositWithDistribution(vault, distributorId, assets, beneficiary)`

```ts
import { buildDepositCalls } from '@orionfinanceai/distribution-sdk';

const calls = buildDepositCalls({
  chainId: 1,
  vault, // Orion vault address
  distributorId, // your bytes32 id
  assets, // bigint, underlying units
  asset, // vault.asset()
  beneficiary, // required: the user who owns the deposit. Zero address is rejected.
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

// `beneficiary` defaults to the wallet account. The wallet account is always the payer.
const check = await orion.simulateDeposit({ vault, assets, beneficiary });
// { ok, issues: [{ code, party }], state }
const onlyAllowance = check.issues.every((i) => i.code === 'INSUFFICIENT_ALLOWANCE');
if (check.ok || onlyAllowance) {
  await orion.requestDepositWithDistribution({ vault, assets, beneficiary });
}
```

`simulateDeposit` checks vault registration, decommissioning, `isSystemIdle`, `minDepositAmount`,
balance and allowance, then runs an `eth_call` of the deposit from the payer. Each issue names the
party it belongs to: `payer` (balance, allowance), `vault` and `system` (registration,
decommissioning, idle, minimum), or `unknown` (a reverted simulation). The vault evaluates its
access-control gates against the **beneficiary**, and only the simulation surfaces them
(`DepositNotAllowed` / `ShareHoldNotAllowed`). `state` holds the payer's balance and allowance and
the beneficiary's existing queued deposit.

### Calldata only (intermediary integrations)

`buildDepositCalldata` makes no sender assumptions. Whichever address calls the router is the
payer, so it must hold the tokens and have approved the router.

```ts
import { buildDepositCalldata } from '@orionfinanceai/distribution-sdk';

const { router, approval, deposit } = buildDepositCalldata({
  chainId: 1,
  vault,
  distributorId,
  assets,
  asset,
  beneficiary,
});
// approval: { to: asset, data, spender: router, amount: assets }
// deposit:  { to: router, data }
```

### Reading the event

```ts
import { decodeDistributionDepositLog } from '@orionfinanceai/distribution-sdk';
import { decodeDistributionDepositLogs } from '@orionfinanceai/distribution-sdk/viem';

decodeDistributionDepositLog({ topics, data }); // zero-dependency, raw log
decodeDistributionDepositLogs(receipt.logs, { router }); // viem logs, filtered by emitter
// => { distributorId, vault, beneficiary, payer, assets }
```

`DistributionDeposit(bytes32 indexed distributorId, address indexed vault, address indexed
beneficiary, address payer, uint256 assets)`. Always check the emitting address is the router:
anyone can emit a lookalike event.

## Recipes

Only the aggregator-executor pattern is tested (a mainnet-fork test with a real executor
contract, in `test/fork.test.ts`). The others are **untested sketches**, not tested against a real
integration. In all of them the caller of the router is the payer and `beneficiary` is the user.

**EOA, Safe, ERC-4337 (untested sketch).** The account is both payer and beneficiary. Send the
two calls from `buildDepositCalls` as one batch (EIP-5792, Safe multisend, or a UserOperation
batch) with `beneficiary` set to the account address.

**Aggregator executor (covered by the fork test).** The user approves the executor for `assets`;
the executor pulls the tokens, approves the router, and calls
`requestDepositWithDistribution(vault, id, assets, user)`. The payer in the event is the
executor, the beneficiary is the user, and only the user can cancel. Use `buildDepositCalldata`
to build the router call inside your own flow.

**Bridge destination call (untested sketch).** The receiver contract on mainnet holds the bridged
tokens. In the destination call it approves the router and calls the router with the end user
(decoded from the bridge message, not from `msg.sender`) as `beneficiary`. Reject a zero or
unauthenticated beneficiary in your own contract before calling.

**CoW-style hook (untested sketch).** A post-swap hook runs from a trampoline contract that
receives the swap output. The hook approves the router and calls it with the order owner as
`beneficiary`. Take the owner from the signed order, never from caller-supplied hook data.

`distributorId` values in these docs (for example `'my-app'`) are fake demo strings. The library
hardcodes no `distributorId`; use your own.

## Important limitations

**The beneficiary is trusted input.** The router does not authenticate who `beneficiary` is. An
integration that takes it from untrusted data can queue a deposit for the wrong account (the payer
still funds it, and only the beneficiary can cancel). Derive it from something the user signed or
authenticated.

**Deposits are asynchronous.** The vault queues the request; shares are minted when the Liquidity
Orchestrator settles the epoch. Until then the beneficiary can cancel with
`vault.cancelDepositRequest`. Cancellations are not attributed to a distributor onchain.

**Vault reverts pass through.** The vault can still reject a deposit (system not idle,
decommissioning, below minimum, access-control gates `DepositNotAllowed` / `ShareHoldNotAllowed`
evaluated for the beneficiary, insufficient balance). The access-control gates are not checked by
the state reads; the `eth_call` simulation catches them.

**Mainnet only.** Only chain 1 is configured. Other chains throw `ROUTER_NOT_CONFIGURED`.

## What this does and does not guarantee

- `distributorId` is **unauthenticated**: anyone can pass any value. Use your own.
- The `DistributionDeposit` event is **not proof of retained capital**: a contract can deposit and
  cancel in one transaction. Attribution and revenue share are settled **offchain** from settled
  data, not from this event alone.
- Using this SDK does not by itself guarantee attribution or earnings.
- Address validation in core is shape-only. The viem layer additionally enforces EIP-55 checksums.
- The router address is hardcoded per chain. `unsafeRouterAddress` exists for forks and tests
  only; a wrong value sends the payer's approval and funds to an arbitrary contract.

## Development

```sh
pnpm install
pnpm typecheck && pnpm lint && pnpm test && pnpm build
pnpm check:abi <path/to/OrionDistributionRouter.json>   # ABI drift vs protocol-plugins artifact
```

Unit tests run offline (viem layer against a mocked RPC). `test/fork.test.ts` forks mainnet with a
local `anvil` (Foundry required) from the first working public RPC (set `FORK_RPC_URL` to use your
own) and runs against the real contracts, in CI and locally. It sends no real transactions. It checks:

- the deployed router bytecode contains every selector, error and event topic of the SDK ABI, so ABI
  drift fails the build;
- the router's `config()` and the live vault state the SDK reads;
- the router's custom-error reverts, decoded with the SDK ABI;
- approve and deposit through the viem action and the calldata helpers, with on-chain assertions:
  queued deposit, balances, exact-amount allowance consumed, nothing left on the router;
- the `DistributionDeposit` log layout, decoded by both decoders;
- a beneficiary different from the payer (owns, cancels, is refunded), an executor contract
  depositing for a user, and partial and full `cancelDepositRequest`.

## Releasing

Bump `version` in `package.json` and update `CHANGELOG.md` in a PR. When it merges to `main`, the
Release workflow publishes that version to npm (trusted publishing, with provenance) after approval
of the `npm-publish` environment. Merges that do not change the version publish nothing.

After publishing a major version, deprecate the previous line:

```sh
npm deprecate "@orionfinanceai/distribution-sdk@1.x" "Abandoned router. Upgrade to 2.x (new router, required beneficiary)."
```

License: BSD-3-Clause. Security: see [SECURITY.md](SECURITY.md).
