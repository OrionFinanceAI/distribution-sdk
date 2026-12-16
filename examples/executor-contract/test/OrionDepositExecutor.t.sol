// SPDX-License-Identifier: BSD-3-Clause
pragma solidity 0.8.34;

import {IERC20, IOrionVault, OrionDepositExecutor} from "../src/OrionDepositExecutor.sol";

// Only the cheatcodes this test uses, so the example needs no forge-std.
interface Vm {
    struct Log {
        bytes32[] topics;
        bytes data;
        address emitter;
    }

    function createSelectFork(string calldata urlOrAlias) external returns (uint256);
    function envString(string calldata name) external view returns (string memory);
    function prank(address caller) external;
    function expectRevert() external;
    function expectRevert(bytes calldata revertData) external;
    function recordLogs() external;
    function getRecordedLogs() external returns (Log[] memory);
}

interface IVaultView is IOrionVault {
    function pendingDepositOf(address account) external view returns (uint256);
    function cancelDepositRequest(uint256 amount) external;
}

interface IConfigView {
    function getAllOrionVaults(uint8 filter) external view returns (address[] memory);
    function minDepositAmount() external view returns (uint256);
}

interface IRouterView {
    function config() external view returns (address);
}

interface IErc20Allowance {
    function allowance(address owner, address spender) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
}

/// Runs on a fork of Ethereum mainnet against the live router and a live Orion vault.
/// Run with: MAINNET_RPC_URL=<mainnet rpc> forge test
contract OrionDepositExecutorTest {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address private constant ROUTER = 0x29332aD874e1C2495f333F0869a678a6983b9F07;
    // A mainnet account holding a large balance of the vault asset, used only on the fork.
    address private constant HOLDER = 0x37305B1cD40574E4C5Ce33f8e8306Be057fD7341;
    // A fake demo id. Use your own distributor id.
    bytes32 private constant DISTRIBUTOR_ID = keccak256("example-app");
    bytes32 private constant DISTRIBUTION_DEPOSIT_TOPIC =
        keccak256("DistributionDeposit(bytes32,address,address,address,uint256)");

    address private constant USER = address(0xb0B0000000000000000000000000000000000001);
    address private constant STRANGER = address(0xCA11000000000000000000000000000000000001);

    OrionDepositExecutor private executor;
    IVaultView private vault;
    address private asset;
    uint256 private amount;

    function setUp() public {
        // Reverts loudly if MAINNET_RPC_URL is unset.
        VM.createSelectFork(VM.envString("MAINNET_RPC_URL"));

        IConfigView config = IConfigView(IRouterView(ROUTER).config());
        address[] memory vaults = config.getAllOrionVaults(0);
        require(vaults.length > 0, "no Orion vault on this fork");
        vault = IVaultView(vaults[0]); // discovered from the live config, not hardcoded
        asset = vault.asset();
        uint256 min = config.minDepositAmount();
        amount = min > 1_000_000 ? min : 1_000_000;

        executor = new OrionDepositExecutor(ROUTER);

        // Stand-in for the swap or bridge that delivers the tokens to the executor.
        VM.prank(HOLDER);
        require(IErc20Allowance(asset).transfer(address(executor), amount), "funding failed");
    }

    function testUserOwnsTheQueuedDeposit() public {
        VM.recordLogs();
        VM.prank(STRANGER); // any caller: the executor spends its own balance for `user`
        executor.depositFor(address(vault), DISTRIBUTOR_ID, amount, USER);

        // The user owns the queued deposit; the executor owns nothing and holds no funds.
        _assertEq(vault.pendingDepositOf(USER), amount, "user queue");
        _assertEq(vault.pendingDepositOf(address(executor)), 0, "executor queue");
        _assertEq(vault.pendingDepositOf(STRANGER), 0, "caller queue");
        _assertEq(IERC20(asset).balanceOf(address(executor)), 0, "executor balance");
        _assertEq(IErc20Allowance(asset).allowance(address(executor), ROUTER), 0, "allowance");

        // The router's event: payer is the executor, beneficiary is the user.
        Vm.Log[] memory logs = VM.getRecordedLogs();
        bool found;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter != ROUTER || logs[i].topics[0] != DISTRIBUTION_DEPOSIT_TOPIC) {
                continue;
            }
            found = true;
            _assertEq(uint256(logs[i].topics[1]), uint256(DISTRIBUTOR_ID), "distributorId");
            _assertEq(address(uint160(uint256(logs[i].topics[2]))), address(vault), "vault");
            _assertEq(address(uint160(uint256(logs[i].topics[3]))), USER, "beneficiary");
            (address payer, uint256 assets) = abi.decode(logs[i].data, (address, uint256));
            _assertEq(payer, address(executor), "payer");
            _assertEq(assets, amount, "assets");
        }
        require(found, "DistributionDeposit not emitted");
    }

    function testUserCanCancelAndIsRefunded() public {
        executor.depositFor(address(vault), DISTRIBUTOR_ID, amount, USER);

        VM.prank(USER);
        vault.cancelDepositRequest(amount);

        _assertEq(vault.pendingDepositOf(USER), 0, "user queue after cancel");
        _assertEq(IERC20(asset).balanceOf(USER), amount, "user refund"); // to the user
        _assertEq(IERC20(asset).balanceOf(address(executor)), 0, "executor refund");
    }

    function testExecutorCannotCancelTheUsersDeposit() public {
        executor.depositFor(address(vault), DISTRIBUTOR_ID, amount, USER);

        // Nothing is queued for the executor, so it cannot cancel (or take) the user's request.
        VM.prank(address(executor));
        VM.expectRevert();
        vault.cancelDepositRequest(amount);
        _assertEq(vault.pendingDepositOf(USER), amount, "user queue untouched");
    }

    function testZeroBeneficiaryReverts() public {
        VM.expectRevert(abi.encodeWithSignature("ZeroAddress()"));
        executor.depositFor(address(vault), DISTRIBUTOR_ID, amount, address(0));
    }

    function testRevertsWithoutFundsAndLeavesNoAllowance() public {
        OrionDepositExecutor empty = new OrionDepositExecutor(ROUTER);
        VM.expectRevert();
        empty.depositFor(address(vault), DISTRIBUTOR_ID, amount, USER);
        _assertEq(IErc20Allowance(asset).allowance(address(empty), ROUTER), 0, "allowance");
    }

    function _assertEq(uint256 a, uint256 b, string memory what) private pure {
        require(a == b, string.concat(what, ": values differ"));
    }

    function _assertEq(address a, address b, string memory what) private pure {
        require(a == b, string.concat(what, ": addresses differ"));
    }
}
