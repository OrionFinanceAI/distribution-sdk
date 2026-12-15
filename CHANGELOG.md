# Changelog

## 1.0.1 - 2026-12-15

- Docs: README links to the npm package page.

## 1.0.0 - 2026-12-15

- Core encoders (`encodeRequestDepositWithDistribution`, `encodeErc20Approve`, `buildDepositCalls`).
- `./viem` layer: `orionDistributionActions` (`getDepositState`, `simulateDeposit`,
  `requestDepositWithDistribution`) and `distributorIdFromString`.
- Mainnet router address configured; other chains throw until configured.
- Requires Node.js >=22 (`engines.node`), matching what CI tests.
