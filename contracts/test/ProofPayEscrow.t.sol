// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Base} from "./Base.t.sol";
import {ProofPayEscrow} from "../src/ProofPayEscrow.sol";
import {ProofPayTypes as T} from "../src/ProofPayTypes.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

contract ProofPayEscrowTest is Base {
    bytes32 constant RID = keccak256("req-1");

    // ------------------------------------------------------------ creation & funding

    function test_typehashesMatchCanonicalStrings() public view {
        assertEq(escrow.quoteTypehash(), keccak256(bytes(T.QUOTE_TYPE)));
        assertEq(escrow.reportTypehash(), keccak256(bytes(T.REPORT_TYPE)));
    }

    function test_create_validTerms() public {
        uint256 id = create();
        assertEq(id, 1);
        assertEq(uint8(state(id)), uint8(T.State.Created));
        assertEq(escrow.getInvoice(id).buyer, buyer);
    }

    function test_create_rejectsBadTerms() public {
        T.InvoiceTerms memory t;
        uint8[10] memory expected = [1, 2, 2, 3, 4, 5, 6, 7, 8, 9];
        for (uint256 i = 0; i < 10; i++) {
            t = terms();
            if (i == 0) t.supplier = address(0);
            if (i == 1) t.supplier = buyer;
            if (i == 2) t.reviewer = supplier;
            if (i == 3) t.principal = 0;
            if (i == 4) t.shipmentId = 0;
            if (i == 5) t.minTempTenthsC = t.maxTempTenthsC;
            if (i == 6) t.coverageEnd = t.coverageStart;
            if (i == 7) t.settlementDeadline = uint64(block.timestamp);
            if (i == 8) t.reviewWindow = 0;
            if (i == 9) t.reviewPolicy = 0;
            if (i == 7) t.coverageEnd = t.settlementDeadline; // keep rule 6 satisfied
            vm.prank(buyer);
            vm.expectRevert(abi.encodeWithSelector(ProofPayEscrow.InvalidTerms.selector, expected[i]));
            escrow.createInvoice(t);
        }
    }

    function test_fund_onlyBuyer_once() public {
        uint256 id = create();
        vm.prank(stranger);
        vm.expectRevert(ProofPayEscrow.Unauthorized.selector);
        escrow.fundPrincipal(id);

        vm.prank(buyer);
        escrow.fundPrincipal(id);
        assertEq(usd.balanceOf(address(escrow)), PRINCIPAL);
        assertEq(escrow.totalLiabilities(), PRINCIPAL);

        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(ProofPayEscrow.InvalidState.selector, T.State.Funded));
        escrow.fundPrincipal(id);
    }

    // ------------------------------------------------------------ grants

    function test_grant_rejectsPrivilegedAgentAddresses() public {
        uint256 id = create();
        address[5] memory bad = [buyer, supplier, reviewer, provider, signer];
        for (uint256 i = 0; i < bad.length; i++) {
            vm.prank(buyer);
            vm.expectRevert(abi.encodeWithSelector(ProofPayEscrow.GrantInvalid.selector, 1));
            escrow.grantAgent(id, bad[i], 1, t0 + 1 days, 1, 1);
        }
    }

    function test_grant_onlyBuyer_agentCannotGrantItself() public {
        uint256 id = createFundedGranted();
        vm.prank(agent);
        vm.expectRevert(ProofPayEscrow.Unauthorized.selector);
        escrow.grantAgent(id, agent, 7, t0 + 30 days, BUDGET, BUDGET);
    }

    // ------------------------------------------------------------ happy path

    function test_happyPath_purchaseSubmitRelease() public {
        uint256 id = createFundedGranted();
        purchase(id, RID);
        assertEq(usd.balanceOf(provider), PRICE);
        assertEq(uint8(state(id)), uint8(T.State.EvidenceRequested));
        assertEq(escrow.unusedBudget(id), BUDGET - PRICE);

        T.TemperatureReport memory r = goodReport(id, RID);
        bytes memory sig = signReport(r, signerKey);
        vm.prank(agent);
        escrow.submitEvidence(id, r, sig);

        assertEq(uint8(state(id)), uint8(T.State.Released));
        assertEq(usd.balanceOf(supplier), PRINCIPAL);
        assertEq(escrow.totalLiabilities(), BUDGET - PRICE);

        uint256 before = usd.balanceOf(buyer);
        vm.prank(buyer);
        escrow.withdrawUnusedBudget(id);
        assertEq(usd.balanceOf(buyer) - before, BUDGET - PRICE);
        assertEq(escrow.totalLiabilities(), 0);
        assertTrue(escrow.isSolvent());

        vm.prank(buyer);
        vm.expectRevert(ProofPayEscrow.NothingToWithdraw.selector);
        escrow.withdrawUnusedBudget(id);
    }

    // ------------------------------------------------------------ quotes

    function test_quote_rejections() public {
        uint256 id = createFundedGranted();
        T.EvidenceQuote memory q;

        // wrong invoice binding
        q = quote(id, RID);
        q.invoiceId = id + 1;
        _expectQuoteRevert(id, q, signerKey, abi.encodeWithSelector(ProofPayEscrow.QuoteInvalid.selector, 1));
        // arbitrary recipient
        q = quote(id, RID);
        q.provider = stranger;
        _expectQuoteRevert(id, q, signerKey, abi.encodeWithSelector(ProofPayEscrow.QuoteInvalid.selector, 2));
        // agent mismatch / stale grant version
        q = quote(id, RID);
        q.grantVersion = 99;
        _expectQuoteRevert(id, q, signerKey, abi.encodeWithSelector(ProofPayEscrow.QuoteInvalid.selector, 3));
        // expired
        q = quote(id, RID);
        q.expiry = uint64(block.timestamp - 1);
        _expectQuoteRevert(id, q, signerKey, abi.encodeWithSelector(ProofPayEscrow.QuoteInvalid.selector, 4));
        // zero request id
        q = quote(id, bytes32(0));
        _expectQuoteRevert(id, q, signerKey, abi.encodeWithSelector(ProofPayEscrow.QuoteInvalid.selector, 5));
        // over per-purchase cap
        q = quote(id, RID);
        q.price = 200_001;
        _expectQuoteRevert(id, q, signerKey, abi.encodeWithSelector(ProofPayEscrow.QuoteInvalid.selector, 6));
        // wrong signer
        (, uint256 evilKey) = makeAddrAndKey("evil");
        q = quote(id, RID);
        _expectQuoteRevert(id, q, evilKey, abi.encodeWithSelector(ProofPayEscrow.InvalidSignature.selector));
        // signature over a different price (agent edits price after signing)
        q = quote(id, RID);
        bytes memory sig = signQuote(q, signerKey);
        q.price = PRICE - 1;
        vm.prank(agent);
        vm.expectRevert(ProofPayEscrow.InvalidSignature.selector);
        escrow.purchaseEvidence(id, q, sig);

        assertEq(usd.balanceOf(provider), 0, "no funds moved by any rejected quote");
    }

    function test_quote_requestIdReplayRejected_sameAndOtherInvoice() public {
        uint256 id = createFundedGranted();
        purchase(id, RID);
        T.EvidenceQuote memory q = quote(id, RID);
        _expectQuoteRevert(id, q, signerKey, abi.encodeWithSelector(ProofPayEscrow.QuoteInvalid.selector, 5));

        uint256 id2 = createFundedGranted();
        q = quote(id2, RID);
        _expectQuoteRevert(id2, q, signerKey, abi.encodeWithSelector(ProofPayEscrow.QuoteInvalid.selector, 5));
    }

    function test_quote_otherContractDomainRejected() public {
        uint256 id = createFundedGranted();
        ProofPayEscrow other = new ProofPayEscrow(usd, pauser);
        T.EvidenceQuote memory q = quote(id, RID);
        bytes32 d = other.quoteDigest(q); // signed for a different verifying contract
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, d);
        vm.prank(agent);
        vm.expectRevert(ProofPayEscrow.InvalidSignature.selector);
        escrow.purchaseEvidence(id, q, abi.encodePacked(r, s, v));
    }

    function test_quote_otherChainRejected() public {
        uint256 id = createFundedGranted();
        T.EvidenceQuote memory q = quote(id, RID);
        // Build the digest explicitly for chain 1 (same contract address) instead of relying on vm.chainId.
        bytes32 ds1 = keccak256(
            abi.encode(
                keccak256(
                    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
                ),
                keccak256("ProofPayEscrow"),
                keccak256("1"),
                uint256(1),
                address(escrow)
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                T.QUOTE_TYPEHASH,
                q.invoiceId,
                q.shipmentId,
                q.evidenceType,
                q.provider,
                q.signer,
                q.agent,
                q.grantVersion,
                q.price,
                q.requestId,
                q.expiry
            )
        );
        // sanity: the same construction with the real chain id reproduces the contract's digest
        bytes32 dsReal = keccak256(
            abi.encode(
                keccak256(
                    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
                ),
                keccak256("ProofPayEscrow"),
                keccak256("1"),
                block.chainid,
                address(escrow)
            )
        );
        assertEq(keccak256(abi.encodePacked("\x19\x01", dsReal, structHash)), escrow.quoteDigest(q));
        (uint8 v, bytes32 rr, bytes32 ss) =
            vm.sign(signerKey, keccak256(abi.encodePacked("\x19\x01", ds1, structHash)));
        bytes memory sig = abi.encodePacked(rr, ss, v);
        vm.prank(agent);
        vm.expectRevert(ProofPayEscrow.InvalidSignature.selector);
        escrow.purchaseEvidence(id, q, sig);
    }

    function test_caps_totalAndBudget() public {
        uint256 id = create();
        vm.startPrank(buyer);
        escrow.fundPrincipal(id);
        escrow.fundEvidenceBudget(id, BUDGET);
        escrow.grantAgent(id, agent, 7, t0 + 3 days, PRICE, 2 * PRICE); // total cap = 2 purchases
        vm.stopPrank();
        purchase(id, keccak256("a"));
        purchase(id, keccak256("b"));
        T.EvidenceQuote memory q = quote(id, keccak256("c"));
        _expectQuoteRevert(id, q, signerKey, abi.encodeWithSelector(ProofPayEscrow.QuoteInvalid.selector, 7));
        assertEq(usd.balanceOf(provider), 2 * PRICE);
    }

    function test_budget_cannotTouchPrincipal() public {
        uint256 id = create();
        vm.startPrank(buyer);
        escrow.fundPrincipal(id);
        escrow.fundEvidenceBudget(id, PRICE - 1); // budget smaller than price
        escrow.grantAgent(id, agent, 7, t0 + 3 days, PRICE, PRICE);
        vm.stopPrank();
        T.EvidenceQuote memory q = quote(id, RID);
        _expectQuoteRevert(id, q, signerKey, abi.encodeWithSelector(ProofPayEscrow.QuoteInvalid.selector, 8));
        assertEq(usd.balanceOf(address(escrow)), PRINCIPAL + PRICE - 1);
    }

    function test_budget_isolatedPerInvoice() public {
        uint256 a = createFundedGranted();
        uint256 b = create();
        vm.startPrank(buyer);
        escrow.fundPrincipal(b);
        escrow.grantAgent(b, agent, 7, t0 + 3 days, PRICE, PRICE); // no budget on b
        vm.stopPrank();
        T.EvidenceQuote memory q = quote(b, RID);
        q.shipmentId = SHIPMENT;
        _expectQuoteRevert(b, q, signerKey, abi.encodeWithSelector(ProofPayEscrow.QuoteInvalid.selector, 8));
        assertEq(escrow.unusedBudget(a), BUDGET);
    }

    // ------------------------------------------------------------ revocation / expiry / regrant

    function test_revoke_blocksSubsequentPurchaseAndSubmit() public {
        uint256 id = createFundedGranted();
        purchase(id, RID);
        vm.prank(buyer);
        escrow.revokeAgent(id);

        T.EvidenceQuote memory q = quote(id, keccak256("x"));
        bytes memory qs = signQuote(q, signerKey);
        vm.prank(agent);
        vm.expectRevert(ProofPayEscrow.Unauthorized.selector);
        escrow.purchaseEvidence(id, q, qs);

        T.TemperatureReport memory r = goodReport(id, RID);
        bytes memory rs = signReport(r, signerKey);
        vm.prank(agent);
        vm.expectRevert(ProofPayEscrow.Unauthorized.selector);
        escrow.submitEvidence(id, r, rs);
    }

    function test_regrant_doesNotReviveOldQuoteOrPurchase() public {
        uint256 id = createFundedGranted();
        T.EvidenceQuote memory oldQ = quote(id, keccak256("old")); // bound to version 1
        bytes memory oldSig = signQuote(oldQ, signerKey);
        purchase(id, RID); // bought under version 1

        vm.startPrank(buyer);
        escrow.revokeAgent(id); // v2
        escrow.grantAgent(id, agent, 7, t0 + 3 days, 200_000, BUDGET); // v3, same agent
        vm.stopPrank();

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(ProofPayEscrow.QuoteInvalid.selector, 3));
        escrow.purchaseEvidence(id, oldQ, oldSig);

        // report for a v1 purchase cannot be submitted by the v3 agent...
        T.TemperatureReport memory r = goodReport(id, RID);
        bytes memory rs = signReport(r, signerKey);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(ProofPayEscrow.ReportInvalid.selector, 5));
        escrow.submitEvidence(id, r, rs);
        // ...but the human reviewer may still submit it (paid evidence is not wasted)
        vm.prank(reviewer);
        escrow.submitEvidence(id, r, rs);
        assertEq(uint8(state(id)), uint8(T.State.Released));
    }

    function test_expiredGrant_rejected() public {
        uint256 id = createFundedGranted();
        vm.warp(t0 + 3 days + 1);
        T.EvidenceQuote memory q = quote(id, RID);
        bytes memory s = signQuote(q, signerKey);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(ProofPayEscrow.GrantInvalid.selector, 10));
        escrow.purchaseEvidence(id, q, s);
    }

    function test_actionBits_enforced() public {
        uint256 id = create();
        vm.startPrank(buyer);
        escrow.fundPrincipal(id);
        escrow.fundEvidenceBudget(id, BUDGET);
        escrow.grantAgent(id, agent, T.ACTION_SUBMIT, t0 + 3 days, 0, 0); // submit only
        vm.stopPrank();
        T.EvidenceQuote memory q = quote(id, RID);
        bytes memory s = signQuote(q, signerKey);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(ProofPayEscrow.GrantInvalid.selector, 11));
        escrow.purchaseEvidence(id, q, s);
    }

    // ------------------------------------------------------------ reports

    function test_report_adverse_excursion_entersReview() public {
        uint256 id = createFundedGranted();
        purchase(id, RID);
        T.TemperatureReport memory r = goodReport(id, RID);
        r.observedMaxTenthsC = 95; // 9.5 °C > 8.0 °C
        _submitAsAgent(id, r);
        T.Invoice memory inv = escrow.getInvoice(id);
        assertEq(uint8(inv.state), uint8(T.State.ReviewRequired));
        assertEq(inv.reviewReasons, T.REASON_EXCURSION);
        assertEq(usd.balanceOf(supplier), 0);
    }

    function test_report_adverse_coverageGapAndStale() public {
        uint256 id = createFundedGranted();
        purchase(id, RID);
        T.TemperatureReport memory r = goodReport(id, RID);
        r.coverageStart = t0 - 1 days; // starts late
        r.issuedAt = uint64(block.timestamp);
        vm.warp(block.timestamp + 1 days + 1); // and is now stale
        _submitAsAgent(id, r);
        assertEq(escrow.getInvoice(id).reviewReasons, T.REASON_COVERAGE_GAP | T.REASON_STALE);
    }

    function test_report_malformedOrUnrelated_rejectsWithoutConsuming() public {
        uint256 id = createFundedGranted();
        purchase(id, RID);
        T.TemperatureReport memory r;

        r = goodReport(id, RID);
        r.shipmentId = keccak256("other");
        _expectReportRevert(
            id, r, signerKey, abi.encodeWithSelector(ProofPayEscrow.ReportInvalid.selector, 1)
        );
        r = goodReport(id, keccak256("never-paid"));
        _expectReportRevert(
            id, r, signerKey, abi.encodeWithSelector(ProofPayEscrow.ReportInvalid.selector, 3)
        );
        r = goodReport(id, RID);
        r.observedMinTenthsC = 70;
        r.observedMaxTenthsC = 60;
        _expectReportRevert(
            id, r, signerKey, abi.encodeWithSelector(ProofPayEscrow.ReportInvalid.selector, 7)
        );
        r = goodReport(id, RID);
        r.coverageEnd = r.coverageStart;
        _expectReportRevert(
            id, r, signerKey, abi.encodeWithSelector(ProofPayEscrow.ReportInvalid.selector, 8)
        );
        r = goodReport(id, RID);
        r.issuedAt = uint64(block.timestamp + 1);
        r.coverageEnd = t0 - 1 hours;
        _expectReportRevert(
            id, r, signerKey, abi.encodeWithSelector(ProofPayEscrow.ReportInvalid.selector, 9)
        );

        // garbage signature with the *real* nonce/request must not consume them
        (, uint256 evilKey) = makeAddrAndKey("evil");
        r = goodReport(id, RID);
        _expectReportRevert(id, r, evilKey, abi.encodeWithSelector(ProofPayEscrow.InvalidSignature.selector));
        vm.prank(agent);
        vm.expectRevert(ProofPayEscrow.InvalidSignature.selector);
        escrow.submitEvidence(id, r, hex"deadbeef");

        assertFalse(escrow.reportNonceUsed(id, r.nonce));
        assertFalse(escrow.getPurchase(RID).reportSubmitted);
        assertEq(uint8(state(id)), uint8(T.State.EvidenceRequested));

        // the genuine report still works afterwards
        _submitAsAgent(id, r);
        assertEq(uint8(state(id)), uint8(T.State.Released));
    }

    function test_report_replay_rejected() public {
        uint256 id = createFundedGranted();
        purchase(id, RID);
        T.TemperatureReport memory r = goodReport(id, RID);
        r.observedMaxTenthsC = 95; // adverse so invoice stays open
        bytes memory sig = signReport(r, signerKey);
        vm.prank(agent);
        escrow.submitEvidence(id, r, sig);
        vm.prank(reviewer);
        escrow.reviewerRequestEvidence(id);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(ProofPayEscrow.ReportInvalid.selector, 4));
        escrow.submitEvidence(id, r, sig);
    }

    function test_report_unauthorizedCaller() public {
        uint256 id = createFundedGranted();
        purchase(id, RID);
        T.TemperatureReport memory r = goodReport(id, RID);
        bytes memory sig = signReport(r, signerKey);
        address[3] memory callers = [stranger, supplier, provider];
        for (uint256 i = 0; i < 3; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(ProofPayEscrow.Unauthorized.selector);
            escrow.submitEvidence(id, r, sig);
        }
    }

    // ------------------------------------------------------------ review

    function test_review_reviewerRefund_and_policy() public {
        uint256 id = _toReview();
        vm.prank(agent);
        vm.expectRevert(ProofPayEscrow.Unauthorized.selector);
        escrow.resolveReview(id, true); // agent cannot approve its own exception
        uint256 before = usd.balanceOf(buyer);
        vm.prank(reviewer);
        escrow.resolveReview(id, false);
        assertEq(uint8(state(id)), uint8(T.State.Refunded));
        assertEq(usd.balanceOf(buyer) - before, PRINCIPAL);
    }

    function test_review_policyForbidsRelease() public {
        T.InvoiceTerms memory t = terms();
        t.reviewPolicy = T.POLICY_REVIEWER_MAY_REFUND;
        vm.startPrank(buyer);
        uint256 id = escrow.createInvoice(t);
        escrow.fundPrincipal(id);
        escrow.fundEvidenceBudget(id, BUDGET);
        escrow.grantAgent(id, agent, 7, t0 + 3 days, PRICE, BUDGET);
        vm.stopPrank();
        purchase(id, RID);
        vm.prank(buyer);
        escrow.requestReview(id, T.REASON_BUYER_ESCALATION);
        vm.prank(reviewer);
        vm.expectRevert(ProofPayEscrow.PolicyForbids.selector);
        escrow.resolveReview(id, true);
        // agent may not use the buyer-only escalation code
        assertEq(uint8(state(id)), uint8(T.State.ReviewRequired));
    }

    function test_review_timeoutOutcome() public {
        uint256 id = _toReview();
        vm.prank(buyer);
        vm.expectRevert(ProofPayEscrow.DeadlineNotReached.selector);
        escrow.finalizeReviewTimeout(id);
        vm.warp(block.timestamp + 2 days + 1);
        vm.prank(stranger);
        vm.expectRevert(ProofPayEscrow.Unauthorized.selector);
        escrow.finalizeReviewTimeout(id);
        vm.prank(supplier);
        escrow.finalizeReviewTimeout(id);
        assertEq(uint8(state(id)), uint8(T.State.Refunded)); // outcome fixed at creation: RefundBuyer
    }

    function test_requestReview_nonDelivery() public {
        uint256 id = createFundedGranted();
        purchase(id, RID);
        vm.prank(agent);
        escrow.requestReview(id, T.REASON_PROVIDER_NON_DELIVERY);
        assertEq(escrow.getInvoice(id).reviewReasons, T.REASON_PROVIDER_NON_DELIVERY);
        // the paid report can still be submitted later by the reviewer
        T.TemperatureReport memory r = goodReport(id, RID);
        bytes memory sig = signReport(r, signerKey);
        vm.prank(reviewer);
        escrow.submitEvidence(id, r, sig);
        assertEq(uint8(state(id)), uint8(T.State.Released));
    }

    // ------------------------------------------------------------ deadlines & terminal states

    function test_deadlineRefund() public {
        uint256 id = createFundedGranted();
        purchase(id, RID);
        vm.prank(buyer);
        vm.expectRevert(ProofPayEscrow.DeadlineNotReached.selector);
        escrow.claimDeadlineRefund(id);
        vm.warp(t0 + 7 days + 1);
        T.EvidenceQuote memory q = quote(id, keccak256("late"));
        bytes memory s = signQuote(q, signerKey);
        vm.prank(agent);
        vm.expectRevert(ProofPayEscrow.DeadlinePassed.selector);
        escrow.purchaseEvidence(id, q, s);
        vm.prank(buyer);
        escrow.claimDeadlineRefund(id);
        assertEq(uint8(state(id)), uint8(T.State.Refunded));
        vm.prank(buyer);
        escrow.withdrawUnusedBudget(id);
        assertEq(escrow.totalLiabilities(), 0);
    }

    function test_noDoubleSettlement() public {
        uint256 id = createFundedGranted();
        purchase(id, RID);
        _submitAsAgent(id, goodReport(id, RID));
        vm.warp(t0 + 8 days);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(ProofPayEscrow.InvalidState.selector, T.State.Released));
        escrow.claimDeadlineRefund(id);
        vm.prank(reviewer);
        vm.expectRevert(abi.encodeWithSelector(ProofPayEscrow.InvalidState.selector, T.State.Released));
        escrow.resolveReview(id, false);
        T.EvidenceQuote memory q = quote(id, keccak256("after"));
        bytes memory s = signQuote(q, signerKey);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(ProofPayEscrow.InvalidState.selector, T.State.Released));
        escrow.purchaseEvidence(id, q, s);
    }

    function test_cancelUnfunded_thenWithdrawBudget() public {
        uint256 id = create();
        vm.startPrank(buyer);
        escrow.fundEvidenceBudget(id, BUDGET);
        escrow.cancelUnfunded(id);
        escrow.withdrawUnusedBudget(id);
        vm.stopPrank();
        assertEq(escrow.totalLiabilities(), 0);
    }

    // ------------------------------------------------------------ pause

    function test_pause_blocksNewActivity_keepsExits() public {
        uint256 id = createFundedGranted();
        purchase(id, RID);
        vm.prank(stranger);
        vm.expectRevert();
        escrow.pause();
        vm.prank(pauser);
        escrow.pause();

        T.EvidenceQuote memory q = quote(id, keccak256("p"));
        bytes memory s = signQuote(q, signerKey);
        vm.prank(agent);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        escrow.purchaseEvidence(id, q, s);

        vm.startPrank(buyer);
        escrow.revokeAgent(id); // still possible
        vm.warp(t0 + 7 days + 1);
        escrow.claimDeadlineRefund(id); // still possible
        escrow.withdrawUnusedBudget(id); // still possible
        vm.stopPrank();
        assertEq(escrow.totalLiabilities(), 0);
    }

    // ------------------------------------------------------------ fuzz

    function testFuzz_classification(int32 lo, int32 hi) public {
        vm.assume(lo <= hi);
        uint256 id = createFundedGranted();
        purchase(id, RID);
        T.TemperatureReport memory r = goodReport(id, RID);
        r.observedMinTenthsC = lo;
        r.observedMaxTenthsC = hi;
        _submitAsAgent(id, r);
        bool pass = lo >= 20 && hi <= 80;
        assertEq(uint8(state(id)), uint8(pass ? T.State.Released : T.State.ReviewRequired));
    }

    function testFuzz_purchasePriceWithinCaps(uint128 price) public {
        uint256 id = createFundedGranted();
        T.EvidenceQuote memory q = quote(id, RID);
        q.price = price;
        bytes memory s = signQuote(q, signerKey);
        vm.prank(agent);
        if (price == 0 || price > 200_000) {
            vm.expectRevert(abi.encodeWithSelector(ProofPayEscrow.QuoteInvalid.selector, 6));
            escrow.purchaseEvidence(id, q, s);
        } else {
            escrow.purchaseEvidence(id, q, s);
            assertEq(usd.balanceOf(provider), price);
        }
        assertTrue(escrow.isSolvent());
    }

    // ------------------------------------------------------------ helpers

    function _toReview() internal returns (uint256 id) {
        id = createFundedGranted();
        purchase(id, RID);
        T.TemperatureReport memory r = goodReport(id, RID);
        r.observedMaxTenthsC = 95;
        _submitAsAgent(id, r);
    }

    function _submitAsAgent(uint256 id, T.TemperatureReport memory r) internal {
        bytes memory sig = signReport(r, signerKey);
        vm.prank(agent);
        escrow.submitEvidence(id, r, sig);
    }

    function _expectQuoteRevert(uint256 id, T.EvidenceQuote memory q, uint256 key, bytes memory err)
        internal
    {
        bytes memory sig = signQuote(q, key);
        vm.prank(agent);
        vm.expectRevert(err);
        escrow.purchaseEvidence(id, q, sig);
    }

    function _expectReportRevert(uint256 id, T.TemperatureReport memory r, uint256 key, bytes memory err)
        internal
    {
        bytes memory sig = signReport(r, key);
        vm.prank(agent);
        vm.expectRevert(err);
        escrow.submitEvidence(id, r, sig);
    }
}
