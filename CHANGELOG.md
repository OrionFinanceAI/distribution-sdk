# Changelog

All notable changes to `@orionfinanceai/distribution-sdk` are listed here.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Commit subjects follow [Conventional Commits](https://www.conventionalcommits.org/).

## [3.0.0](https://github.com/OrionFinanceAI/distribution-sdk/compare/v2.0.0...v3.0.0) (2026-12-17)


### ⚠ BREAKING CHANGES

* route deposits to an explicit beneficiary via the new router (2.0.0)

### Features

* initial distribution SDK for OrionDistributionRouter ([74d9c83](https://github.com/OrionFinanceAI/distribution-sdk/commit/74d9c83244a7ac2a2e1ce2f92a77ecb7f169ca4c))
* route deposits to an explicit beneficiary via the new router (2.0.0) ([8bca48a](https://github.com/OrionFinanceAI/distribution-sdk/commit/8bca48abd5dffeedf4b32035de73463a5bc688c4))
* router with beneficiary ([0e3c2da](https://github.com/OrionFinanceAI/distribution-sdk/commit/0e3c2dac27d467e48e5762c52ca42e1fc199ca38))
* router with beneficiary ([bb6d068](https://github.com/OrionFinanceAI/distribution-sdk/commit/bb6d06868921c4cc4b1c68781ee7a3cba5b1b067))


### Bug Fixes

* **ci:** require Node &gt;=22 ([aae1745](https://github.com/OrionFinanceAI/distribution-sdk/commit/aae1745f048b49fa7a6c83dcbfc320f0a60f0bb9))
* **ci:** require Node &gt;=22 (pnpm 11 needs 22.13+) ([25b1e7e](https://github.com/OrionFinanceAI/distribution-sdk/commit/25b1e7eeaa4ce1f0c536d9a95ce972446471cd9e))

## [2.0.0] - 2026-12-16

### Breaking

- `buildDepositCalls` and `encodeRequestDepositWithDistribution` require a
  `beneficiary` (the depositor of record). The viem actions take an optional `beneficiary`
  (default: the wallet account) instead of `user`, and preflight issues are now
  `{ code, party }`.
- New mainnet router `0x29332aD874e1C2495f333F0869a678a6983b9F07`, with
  `requestDepositWithDistribution(vault, distributorId, assets, beneficiary)`.
- `DistributionDeposit` is now `(distributorId, vault, beneficiary, payer, assets)`.

### Added

- `buildDepositCalldata` (no sender assumptions), `decodeDistributionDepositLog` and
  `decodeDistributionDepositLogs`.

## [1.0.1] - 2026-12-15

### Changed

- Docs: README links to the npm package page.

## [1.0.0] - 2026-12-15

### Added

- Core encoders (`encodeRequestDepositWithDistribution`, `encodeErc20Approve`, `buildDepositCalls`).
- `./viem` layer: `orionDistributionActions` (`getDepositState`, `simulateDeposit`,
  `requestDepositWithDistribution`) and `distributorIdFromString`.
- Mainnet router address configured; other chains throw until configured.
- Requires Node.js >=22 (`engines.node`), matching what CI tests.
