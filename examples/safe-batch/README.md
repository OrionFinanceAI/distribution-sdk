# Example: deposit from a Safe (approve + deposit in one transaction)

Shows a [Safe](https://safe.global) depositing into an Orion vault through
`OrionDistributionRouter`, using [Safe Protocol Kit](https://github.com/safe-global/safe-core-sdk).
Approve and deposit run as **one Safe transaction** (a MultiSend), so the Safe is `msg.sender` of
both calls and is the **payer**. The **beneficiary** owns the queued deposit and can be the Safe
itself or any other address.

- `src/safeDeposit.ts`: `buildSafeDepositTransactions` (maps the SDK's `buildDepositCalls` to Safe
  sub-transactions) and `depositFromSafe` (create, sign, execute).
- `test/safeDeposit.test.ts`: tests on a local mainnet fork.

```ts
import { depositFromSafe } from './src/safeDeposit';

const hash = await depositFromSafe(protocolKit, {
  chainId: 1,
  vault,
  distributorId, // use your own
  assets,
  asset, // vault.asset()
  beneficiary, // the Safe's address, or the user the Safe deposits for
});
```

> **Use your own `distributorId`.** The tests use the obviously fake id string `example-app`. The
> distributor id is unauthenticated and not a secret, but it identifies who gets the offchain
> revenue share.

## Run

Requirements: Node >= 22, [pnpm](https://pnpm.io), [Foundry](https://getfoundry.sh) (`anvil`).

```sh
pnpm install
export MAINNET_RPC_URL=<your mainnet RPC endpoint>
pnpm test            # forks mainnet with anvil; no real transactions
pnpm typecheck && pnpm lint
```

`MAINNET_RPC_URL` is read from the environment and never written to a file. If it is unset, the
tests fail with a clear error; they never skip.

## What the tests show

On an anvil fork of mainnet, with the live router and a live Orion vault (found through the
router's config, not hardcoded). A 1-of-1 Safe is deployed on the fork with Protocol Kit and funded
with the vault asset:

- **Safe as payer and beneficiary:** one Safe transaction (the Safe nonce moves by exactly 1)
  queues the deposit for the Safe, the Safe's balance drops by the amount, the allowance ends at 0
  and `DistributionDeposit` has `payer = beneficiary = Safe`.
- **Safe pays, different beneficiary:** the beneficiary owns the queued deposit, the Safe's own
  queue is unchanged, and the event shows `payer = Safe`, `beneficiary = other`.
- **Preflight:** the SDK's `simulateDeposit` with `payer: safe` reads the Safe's balance and
  allowance and reports only the missing allowance (owned by the payer).
- A deposit that would revert (unregistered vault) is rejected by Protocol Kit before anything is
  sent, and no approval is left behind.

## What it does not prove

- **Threshold 1 only.** Multi-owner Safes need the other owners' signatures, or a proposal through
  the Safe Transaction Service and the Safe{Wallet} UI. That flow is not tested here.
- **No Safe{Wallet} app, no Safe Transaction Service, no hardware or contract-signature owners.**
- The "reverts, nothing left behind" case is rejected at gas estimation, so it does **not** exercise
  a revert in the middle of an executed batch.
- The owner key is generated randomly per test run and only used on the local fork.
- Only Ethereum mainnet and Safe contracts at the Protocol Kit default version.
- Deposits are asynchronous: this ends when the request is queued, not when shares are minted.
- It says nothing about attribution or revenue share, which are settled offchain.
