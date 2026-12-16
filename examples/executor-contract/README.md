# Example: executor contract that deposits for a user

A minimal Solidity **template** for an intermediary that holds an Orion vault's asset and deposits
it **for a user** through `OrionDistributionRouter`. It is the pattern behind aggregator executors,
bridge destination-call receivers and hook trampolines.

- `src/OrionDepositExecutor.sol`: the template (`depositFor(vault, distributorId, assets, user)`).
- `test/OrionDepositExecutor.t.sol`: Foundry tests on a mainnet fork against the live router.

## The idea

The router pulls assets from `msg.sender` and queues the deposit for a `beneficiary`:

```
requestDepositWithDistribution(vault, distributorId, assets, beneficiary)
```

The executor is `msg.sender`, so it is the **payer**. It passes the end user as `beneficiary`, so
the **user, not the executor**, owns the queued deposit, can cancel it and receives the shares. The
executor approves the router for the exact amount, makes the call, and leaves no allowance behind.

> **Use your own `distributorId`.** The tests use the obviously fake `keccak256("example-app")`. The
> distributor id is unauthenticated and not a secret, but it identifies who gets the offchain
> revenue share.

## Run

Requirements: [Foundry](https://getfoundry.sh) (`forge`). No other dependencies (no forge-std, no
git submodules).

```sh
export MAINNET_RPC_URL=<your mainnet RPC endpoint>
forge build
forge test -vv        # forks mainnet; no real transactions
forge fmt --check
```

`MAINNET_RPC_URL` is read from the environment and never written to a file. If it is unset,
`setUp` fails with a clear error; the tests never skip.

## What the tests show

On a fork of Ethereum mainnet, with the live router and a live Orion vault (found through the
router's config, not hardcoded). The executor is funded with the vault asset first, standing in for
the swap or bridge that would deliver it:

- **The user owns the deposit:** the queue entry is the user's; the executor's and the caller's are
  empty; the executor holds no tokens and no allowance; `DistributionDeposit` has
  `payer = executor` and `beneficiary = user`.
- **The user can cancel and is refunded:** the refund goes to the user, not the executor.
- **The executor cannot cancel the user's deposit.**
- **A zero beneficiary reverts** with the router's `ZeroAddress`.
- **Without funds the call reverts** and no allowance is left behind.

I also checked the tests can fail: making the executor credit itself instead of the user is caught
by 4 of the 5 tests.

## What it does not prove

- **Not tested inside any host.** This is a template. It says nothing about whether LI.FI, Rango,
  CoW Protocol, Enso, or any bridge or aggregator can call it from their execution model (arbitrary
  contract calls, the user's address being available at call time, who may trigger the call). Each
  host needs its own test before anything is claimed for it.
- **Not audited, not production code.** In this template anyone can call `depositFor` and it spends
  the executor's own balance for any `user`. A real executor should hold a user's funds only within
  the same transaction that deposits them, restrict who can call, and take `user` from something the
  end user authenticated (a signed order, a verified bridge message), never from unauthenticated
  input.
- Only one vault, and only a standard ERC-20 asset was exercised (the approve helper also tolerates
  tokens that return nothing, which is not tested).
- Deposits are asynchronous: this ends when the request is queued, not when shares are minted.
- It says nothing about attribution or revenue share, which are settled offchain.
