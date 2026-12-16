# Changelog

All notable changes to `@orionfinanceai/distribution-sdk` are listed here.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Commit subjects follow [Conventional Commits](https://www.conventionalcommits.org/).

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
