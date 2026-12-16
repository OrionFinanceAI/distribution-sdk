# Example: deposit from an ERC-4337 smart account (permissionless.js)

Shows an ERC-4337 smart account depositing into an Orion vault through `OrionDistributionRouter`
with **one UserOperation** that batches `approve` and `requestDepositWithDistribution`. The smart
account is `msg.sender` of both calls, so it is the **payer**. The **beneficiary** owns the queued
deposit and can be the account itself or another address.

- `src/depositCalls.ts`: `buildUserOperationCalls` maps the SDK's `buildDepositCalls` to the call
  list a smart account takes. This is the part you would copy.
- `test/localBundler.ts`: a **test-only stand-in for a bundler** (see below). Do not copy it.
- `test/userOperation.test.ts`: tests on a local mainnet fork, using a
  [permissionless.js](https://github.com/pimlicolabs/permissionless.js) `SimpleAccount`
  (EntryPoint 0.7).

```ts
import { buildUserOperationCalls } from './src/depositCalls';

const calls = buildUserOperationCalls({
  chainId: 1,
  vault,
  distributorId, // use your own
  assets,
  asset, // vault.asset()
  beneficiary, // the account itself, or the user it deposits for
});
// With a real bundler, via permissionless.js:
//   await smartAccountClient.sendUserOperation({ calls });
```

> **Use your own `distributorId`.** The tests use the obviously fake id string `example-app`. The
> distributor id is unauthenticated and not a secret, but it identifies who gets the offchain
> revenue share.

## How the tests submit UserOperations (and why this is not a bundler test)

There is no bundler in the loop. The test builds a real UserOperation with the permissionless.js
account (factory data, nonce, `executeBatch` call data), has the account **sign it**, and submits it
by calling the real **EntryPoint 0.7 `handleOps`** on the fork from a local EOA that plays the
bundler. The account, the EntryPoint and the router are the real mainnet contracts on the fork.

What this means: signing, account deployment, validation, batched execution and the router call are
exercised for real. Everything a bundler adds is **not**: no mempool, no bundler JSON-RPC
(`eth_sendUserOperation`, gas estimation), no simulation rules, no paymaster. Gas limits are fixed
and generous.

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
router's config, not hardcoded). The smart account is counterfactual (not deployed) and holds the
vault asset:

- **One UserOperation deploys the account and deposits:** the account has code afterwards, the
  EntryPoint reports the operation succeeded, the queue and balance change by the amount, the
  allowance ends at 0 and `DistributionDeposit` has `payer = beneficiary = account`.
- **Account pays, different beneficiary:** the beneficiary owns the queued deposit, the account's own
  queue is unchanged, the event shows `payer = account`.
- **Atomicity:** an unregistered vault makes the router revert inside the UserOperation. The
  EntryPoint reports the operation failed with the router's `VaultNotAllowed`, and the `approve`
  that came before it in the batch was rolled back (allowance unchanged).
- SDK preflight with `payer: account` reads the account's balance and allowance before it is
  deployed.

## What it does not prove

- **No bundler, no paymaster.** See above. A real bundler may reject or reprice the operation, and
  paymaster flows (sponsored gas, paying gas in the asset) are not covered.
- **One account implementation.** Only permissionless.js `SimpleAccount` on EntryPoint 0.7.
  Kernel (ZeroDev), Safe 4337, Biconomy, Alchemy Light Account and others are **untested**; they
  should differ only in how they encode the batch, but that is not verified here.
- The owner key is generated randomly per run and only used on the local fork.
- Only Ethereum mainnet.
- Deposits are asynchronous: this ends when the request is queued, not when shares are minted.
- It says nothing about attribution or revenue share, which are settled offchain.
