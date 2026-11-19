// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Base} from "./Base.t.sol";
import {ProofPayEscrow} from "../src/ProofPayEscrow.sol";
import {ProofPayTypes as T} from "../src/ProofPayTypes.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";

/// @dev Drives random sequences of every external action across several invoices.
contract Handler is Test {
    ProofPayEscrow public escrow;
    MockUSD8 public usd;
    address buyer;
    address supplier;
    address reviewer;
    address provider;
    address agent;
    uint256 signerKey;
    T.InvoiceTerms baseTerms;

    uint256[] public ids;
    uint256 nonce;
    // ghost accounting
    uint256 public ghostToSupplier;
    uint256 public ghostToBuyer;
    uint256 public ghostToProvider;
    uint256 public ghostIn;
    mapping(uint256 => uint256) public settledCount;

    constructor(
        ProofPayEscrow e,
        MockUSD8 u,
        address[5] memory actors,
        uint256 key,
        T.InvoiceTerms memory t
    ) {
        escrow = e;
        usd = u;
        (buyer, supplier, reviewer, provider, agent) = (actors[0], actors[1], actors[2], actors[3], actors[4]);
        signerKey = key;
        baseTerms = t;
    }

    function _pick(uint256 s) internal view returns (uint256) {
        return ids.length == 0 ? 0 : ids[s % ids.length];
    }

    function createAndFund(uint128 budget) external {
        budget = uint128(bound(budget, 1, 1_000_000));
        vm.startPrank(buyer);
        uint256 id = escrow.createInvoice(baseTerms);
        escrow.fundPrincipal(id);
        escrow.fundEvidenceBudget(id, budget);
        escrow.grantAgent(id, agent, 7, uint64(block.timestamp + 3 days), 200_000, 600_000);
        vm.stopPrank();
        ghostIn += baseTerms.principal + budget;
        ids.push(id);
    }

    function buy(uint256 s, uint128 price) external {
        uint256 id = _pick(s);
        if (id == 0) return;
        T.Invoice memory inv = escrow.getInvoice(id);
        T.EvidenceQuote memory q = T.EvidenceQuote({
            invoiceId: id,
            shipmentId: baseTerms.shipmentId,
            evidenceType: baseTerms.evidenceType,
            provider: provider,
            signer: vm.addr(signerKey),
            agent: agent,
            grantVersion: inv.grant.version,
            price: bound(price, 1, 300_000),
            requestId: keccak256(abi.encode(nonce++)),
            expiry: uint64(block.timestamp + 1 hours)
        });
        (uint8 v, bytes32 r, bytes32 ss) = vm.sign(signerKey, escrow.quoteDigest(q));
        vm.prank(agent);
        try escrow.purchaseEvidence(id, q, abi.encodePacked(r, ss, v)) {
            ghostToProvider += q.price;
            lastRequest[id] = q.requestId;
        } catch {}
    }

    mapping(uint256 => bytes32) public lastRequest;

    function submit(uint256 s, int32 lo, int32 hi) external {
        uint256 id = _pick(s);
        if (id == 0 || lastRequest[id] == 0) return;
        if (lo > hi) (lo, hi) = (hi, lo);
        T.TemperatureReport memory rep = T.TemperatureReport({
            invoiceId: id,
            shipmentId: baseTerms.shipmentId,
            evidenceType: baseTerms.evidenceType,
            provider: provider,
            requestId: lastRequest[id],
            observedMinTenthsC: int32(bound(lo, -100, 150)),
            observedMaxTenthsC: int32(bound(hi, 150, 200)) - 100,
            coverageStart: baseTerms.coverageStart,
            coverageEnd: baseTerms.coverageEnd,
            issuedAt: uint64(block.timestamp),
            rawDataHash: bytes32(uint256(1)),
            nonce: keccak256(abi.encode("n", lastRequest[id]))
        });
        if (rep.observedMinTenthsC > rep.observedMaxTenthsC) return;
        (uint8 v, bytes32 r, bytes32 ss) = vm.sign(signerKey, escrow.reportDigest(rep));
        uint256 before = usd.balanceOf(supplier);
        vm.prank(agent);
        try escrow.submitEvidence(id, rep, abi.encodePacked(r, ss, v)) {
            uint256 got = usd.balanceOf(supplier) - before;
            if (got > 0) {
                ghostToSupplier += got;
                settledCount[id]++;
            }
        } catch {}
    }

    function review(uint256 s, bool release) external {
        uint256 id = _pick(s);
        if (id == 0) return;
        uint256 bs = usd.balanceOf(supplier);
        uint256 bb = usd.balanceOf(buyer);
        vm.prank(reviewer);
        try escrow.resolveReview(id, release) {
            ghostToSupplier += usd.balanceOf(supplier) - bs;
            ghostToBuyer += usd.balanceOf(buyer) - bb;
            settledCount[id]++;
        } catch {}
    }

    function revoke(uint256 s) external {
        uint256 id = _pick(s);
        if (id == 0) return;
        vm.prank(buyer);
        escrow.revokeAgent(id);
    }

    function warp(uint32 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 3 days));
    }

    function refund(uint256 s) external {
        uint256 id = _pick(s);
        if (id == 0) return;
        uint256 bb = usd.balanceOf(buyer);
        vm.prank(buyer);
        try escrow.claimDeadlineRefund(id) {
            ghostToBuyer += usd.balanceOf(buyer) - bb;
            settledCount[id]++;
        } catch {}
        vm.prank(supplier);
        try escrow.finalizeReviewTimeout(id) {
            ghostToBuyer += usd.balanceOf(buyer) - bb;
            settledCount[id]++;
        } catch {}
    }

    function withdraw(uint256 s) external {
        uint256 id = _pick(s);
        if (id == 0) return;
        uint256 bb = usd.balanceOf(buyer);
        vm.prank(buyer);
        try escrow.withdrawUnusedBudget(id) {
            ghostToBuyer += usd.balanceOf(buyer) - bb;
        } catch {}
    }

    function idsLength() external view returns (uint256) {
        return ids.length;
    }
}

contract InvariantTest is Base {
    Handler handler;

    function setUp() public override {
        super.setUp();
        T.InvoiceTerms memory t = terms();
        t.settlementDeadline = t0 + 365 days;
        handler = new Handler(escrow, usd, [buyer, supplier, reviewer, provider, agent], signerKey, t);
        usd.mint(buyer, 10 ** 15);
        vm.prank(buyer);
        usd.approve(address(escrow), type(uint256).max);
        targetContract(address(handler));
    }

    /// Escrow balance always covers every liability (principal held + unused budgets).
    function invariant_solvent() public view {
        assertTrue(escrow.isSolvent());
        assertEq(usd.balanceOf(address(escrow)), escrow.totalLiabilities());
    }

    /// Money conservation: everything that came in is either still held or went to an allowed party.
    function invariant_conservation() public view {
        assertEq(
            handler.ghostIn(),
            escrow.totalLiabilities() + handler.ghostToSupplier() + handler.ghostToBuyer()
                + handler.ghostToProvider()
        );
    }

    /// Each invoice settles at most once, and per-invoice budget accounting never goes negative.
    function invariant_singleSettlementAndBudgetBounds() public view {
        uint256 n = handler.idsLength();
        for (uint256 i = 0; i < n; i++) {
            uint256 id = handler.ids(i);
            assertLe(handler.settledCount(id), 1);
            T.Invoice memory inv = escrow.getInvoice(id);
            assertLe(uint256(inv.budgetSpent) + inv.budgetWithdrawn, inv.budgetDeposited);
            assertLe(inv.grant.spent, inv.grant.totalCap);
        }
    }

    /// Only buyer, supplier and provider ever receive tokens from the escrow.
    function invariant_noStrangerReceivesFunds() public view {
        assertEq(usd.balanceOf(stranger), 0);
        assertEq(usd.balanceOf(agent), 0);
        assertEq(usd.balanceOf(reviewer), 0);
    }
}
