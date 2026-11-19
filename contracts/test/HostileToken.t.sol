// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ProofPayEscrow} from "../src/ProofPayEscrow.sol";
import {ProofPayTypes as T} from "../src/ProofPayTypes.sol";
import {FeeOnTransferToken, ReentrantToken} from "./mocks/HostileTokens.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract HostileTokenTest is Test {
    address buyer = makeAddr("buyer");
    address supplier = makeAddr("supplier");
    address reviewer = makeAddr("reviewer");
    address provider = makeAddr("provider");
    address signer = makeAddr("signer");

    function _terms() internal view returns (T.InvoiceTerms memory) {
        return T.InvoiceTerms({
            supplier: supplier,
            reviewer: reviewer,
            provider: provider,
            providerSigner: signer,
            principal: 1_000_000,
            shipmentId: keccak256("s"),
            evidenceType: keccak256("t"),
            minTempTenthsC: 20,
            maxTempTenthsC: 80,
            coverageStart: uint64(block.timestamp),
            coverageEnd: uint64(block.timestamp + 1 days),
            settlementDeadline: uint64(block.timestamp + 2 days),
            maxReportAge: 1 days,
            reviewWindow: 1 days,
            reviewPolicy: 3,
            reviewTimeoutOutcome: T.TimeoutOutcome.RefundBuyer
        });
    }

    function test_feeOnTransfer_rejectedAtDeposit() public {
        FeeOnTransferToken fee = new FeeOnTransferToken();
        ProofPayEscrow e = new ProofPayEscrow(IERC20(address(fee)), address(this));
        fee.mint(buyer, 10_000_000);
        vm.startPrank(buyer);
        fee.approve(address(e), type(uint256).max);
        uint256 id = e.createInvoice(_terms());
        vm.expectRevert(ProofPayEscrow.UnsupportedTokenBehavior.selector);
        e.fundPrincipal(id);
        vm.stopPrank();
    }

    function test_reentrancy_onRefundIsBlocked() public {
        ReentrantToken tok = new ReentrantToken();
        ProofPayEscrow e = new ProofPayEscrow(IERC20(address(tok)), address(this));
        tok.mint(buyer, 10_000_000);
        vm.startPrank(buyer);
        tok.approve(address(e), type(uint256).max);
        uint256 id = e.createInvoice(_terms());
        e.fundPrincipal(id);
        e.fundEvidenceBudget(id, 500_000);
        vm.stopPrank();
        vm.warp(block.timestamp + 2 days + 1);

        // During the outgoing refund transfer the token calls back into withdrawUnusedBudget.
        tok.arm(address(e), abi.encodeCall(ProofPayEscrow.withdrawUnusedBudget, (id)));
        vm.prank(buyer);
        e.claimDeadlineRefund(id);
        assertTrue(tok.attempted());
        assertFalse(tok.reentrySucceeded(), "reentrant call must fail");
        assertEq(e.totalLiabilities(), 500_000);
        assertEq(tok.balanceOf(address(e)), 500_000);
    }
}
