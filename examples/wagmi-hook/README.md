# Example: `useOrionDeposit` (wagmi)

A wagmi hook that deposits into an Orion vault through `OrionDistributionRouter`, plus a minimal
Vite React page that uses it.

- `src/useOrionDeposit.ts`: the hook (the part you would copy).
- `src/App.tsx`, `src/main.tsx`, `src/wagmi.ts`: a minimal page (connect, vault, amount, deposit).
- `test/`: hook tests against a local mainnet fork.

## What it does

1. Preflights with the SDK's viem layer (`orionDistributionActions().simulateDeposit`). A failed
   check throws `OrionPreflightError` **before anything is sent**, and each issue says who owns
   it (`payer`, `vault`, `system`). A missing allowance is not an error: the hook grants it.
2. Builds the calls with `buildDepositCalls` (exact-amount `approve`, then
   `requestDepositWithDistribution`).
3. Sends them as one EIP-5792 batch with `useSendCalls`.
4. If the wallet does not implement `wallet_sendCalls` (error codes 4200, -32601, -32004), it falls
   back to two transactions: approve (skipped if the allowance already covers it), then deposit.
   A user rejection does **not** trigger the fallback, so the user is never prompted twice.

The connected account is the payer. `beneficiary` defaults to it and can be set to another address,
which then owns the queued deposit.

```tsx
const { depositAsync, status, result, error } = useOrionDeposit({ distributorId });
await depositAsync({ vault, assets, beneficiary }); // beneficiary optional
```

> **Use your own `distributorId`.** The example uses the obviously fake id string `example-app`.
> The distributor id is unauthenticated and not a secret, but it identifies who gets the offchain
> revenue share. Do not ship this one.

## Run

Requirements: Node >= 22, [pnpm](https://pnpm.io), and [Foundry](https://getfoundry.sh) (`anvil`)
for the tests.

```sh
pnpm install
pnpm dev          # the demo page; connect an injected wallet on Ethereum mainnet
export MAINNET_RPC_URL=<your mainnet RPC endpoint>   # only needed for the tests
pnpm test         # forks mainnet with anvil, no real transactions
pnpm typecheck && pnpm lint && pnpm build
```

The page talks to **real mainnet** through your wallet: a deposit sends real transactions. The tests
run against a local fork only. `MAINNET_RPC_URL` is read from the environment and never written to a
file. If it is unset, the tests fail with a clear error; they never skip.

## What the tests show

On an anvil fork of mainnet, with the live router and a live Orion vault (found through the
router's config, not hardcoded):

- the batch path sends approve + deposit, the queued deposit appears for the account, the allowance
  ends at 0 (exact approval consumed) and `DistributionDeposit` carries the expected fields;
- the fallback path produces the same on-chain result with two transactions;
- a different `beneficiary` owns the queued deposit while the connected account stays the payer;
- a failed preflight throws before any transaction (the account nonce does not move);
- `isSendCallsUnsupported` does not treat a user rejection as "unsupported".

## What it does not prove

- **No real wallet was used.** The batch path runs against wagmi's `mock` connector, which executes
  the calls one after another (`atomic: false`). Atomic batching, wallet UIs, capability negotiation
  and paymasters were not exercised. The fallback path runs against a small test provider that
  rejects `wallet_sendCalls` with code 4200; real wallets may report "unsupported" differently, so
  check yours.
- Only Ethereum mainnet and a single vault at a time. No error UI beyond a message.
- Deposits are asynchronous: this ends when the request is queued, not when shares are minted.
- It says nothing about attribution or revenue share, which are settled offchain.
