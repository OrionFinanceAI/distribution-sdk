// SPDX-License-Identifier: BSD-3-Clause
pragma solidity 0.8.34;

interface IERC20 {
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IOrionVault {
    function asset() external view returns (address);
}

interface IOrionDistributionRouter {
    function requestDepositWithDistribution(
        address vault,
        bytes32 distributorId,
        uint256 assets,
        address beneficiary
    ) external;
}

/// @title OrionDepositExecutor
/// @notice A minimal TEMPLATE for an intermediary (aggregator executor, bridge receiver, hook
/// trampoline) that holds an Orion vault's asset and deposits it for a user through
/// `OrionDistributionRouter`.
/// @dev The router pulls assets from `msg.sender` (this contract, the payer) and queues the deposit
/// for `beneficiary` (the user). So the user, not this contract, owns the queued deposit, can cancel
/// it and receives the shares. Not audited and not production code: it shows the call pattern only.
///
/// Things a real integration must decide itself:
/// - Who may call `depositFor`. Here anyone can, and it only ever spends this contract's own balance,
///   so a caller can spend funds left lying in the executor on behalf of any `user`. A real executor
///   should only hold a user's funds inside the same transaction that deposits them, and should
///   restrict the caller to its own flow.
/// - Where `user` comes from. It must come from something the end user authenticated (a signed
///   order, a verified bridge message), never from unauthenticated caller input.
/// - Use your own `distributorId`. It is unauthenticated and not a secret.
contract OrionDepositExecutor {
    IOrionDistributionRouter public immutable ROUTER;

    error ApproveFailed();

    constructor(address router_) {
        ROUTER = IOrionDistributionRouter(router_);
    }

    /// @notice Deposits `assets` held by this contract into `vault`, queued for `user`.
    function depositFor(address vault, bytes32 distributorId, uint256 assets, address user)
        external
    {
        address asset = IOrionVault(vault).asset();

        // Exact-amount approval, never unlimited. The router spends all of it in this call.
        _approve(asset, address(ROUTER), assets);
        ROUTER.requestDepositWithDistribution(vault, distributorId, assets, user);
        // Defensive: leave no allowance behind if a token did not consume it fully.
        _approve(asset, address(ROUTER), 0);
    }

    /// @dev Tolerates tokens whose `approve` returns nothing (for example USDT).
    function _approve(address token, address spender, uint256 amount) private {
        (bool ok, bytes memory ret) =
            token.call(abi.encodeWithSelector(IERC20.approve.selector, spender, amount));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert ApproveFailed();
    }
}
