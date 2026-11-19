// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ProofPayEscrow} from "../src/ProofPayEscrow.sol";
import {ProofPayTypes as T} from "../src/ProofPayTypes.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";

/// @dev Shared fixture. All amounts in 6-decimal token units. Temperatures in tenths of °C.
abstract contract Base is Test {
    ProofPayEscrow internal escrow;
    MockUSD8 internal usd;

    address internal pauser = makeAddr("pauser");
    address internal buyer = makeAddr("buyer");
    address internal supplier = makeAddr("supplier");
    address internal reviewer = makeAddr("reviewer");
    address internal provider = makeAddr("provider");
    address internal agent;
    uint256 internal agentKey;
    address internal signer;
    uint256 internal signerKey;
    address internal stranger = makeAddr("stranger");

    uint128 internal constant PRINCIPAL = 20_000_000; // 20 tUSD8 (illustrative)
    uint128 internal constant BUDGET = 500_000; // 0.50 tUSD8
    uint128 internal constant PRICE = 100_000; // 0.10 tUSD8
    bytes32 internal constant SHIPMENT = keccak256("DEMO-SHIPMENT-001");
    bytes32 internal constant EVIDENCE_TYPE = keccak256("TEMPERATURE_LOG_V1");

    uint64 internal t0;

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        t0 = uint64(block.timestamp);
        (agent, agentKey) = makeAddrAndKey("agent");
        (signer, signerKey) = makeAddrAndKey("providerSigner");
        usd = new MockUSD8();
        escrow = new ProofPayEscrow(usd, pauser);
        usd.mint(buyer, 1_000_000_000);
        vm.prank(buyer);
        usd.approve(address(escrow), type(uint256).max);
    }

    function terms() internal view returns (T.InvoiceTerms memory t) {
        t = T.InvoiceTerms({
            supplier: supplier,
            reviewer: reviewer,
            provider: provider,
            providerSigner: signer,
            principal: PRINCIPAL,
            shipmentId: SHIPMENT,
            evidenceType: EVIDENCE_TYPE,
            minTempTenthsC: 20, // 2.0 °C
            maxTempTenthsC: 80, // 8.0 °C
            coverageStart: t0 - 2 days,
            coverageEnd: t0 - 1 hours,
            settlementDeadline: t0 + 7 days,
            maxReportAge: 1 days,
            reviewWindow: 2 days,
            reviewPolicy: T.POLICY_REVIEWER_MAY_RELEASE | T.POLICY_REVIEWER_MAY_REFUND,
            reviewTimeoutOutcome: T.TimeoutOutcome.RefundBuyer
        });
    }

    function create() internal returns (uint256 id) {
        vm.prank(buyer);
        id = escrow.createInvoice(terms());
    }

    function createFundedGranted() internal returns (uint256 id) {
        id = create();
        vm.startPrank(buyer);
        escrow.fundPrincipal(id);
        escrow.fundEvidenceBudget(id, BUDGET);
        escrow.grantAgent(id, agent, T.ACTION_MASK, t0 + 3 days, 200_000, BUDGET);
        vm.stopPrank();
    }

    function grantVersion(uint256 id) internal view returns (uint32) {
        return escrow.getInvoice(id).grant.version;
    }

    function quote(uint256 id, bytes32 rid) internal view returns (T.EvidenceQuote memory q) {
        q = T.EvidenceQuote({
            invoiceId: id,
            shipmentId: SHIPMENT,
            evidenceType: EVIDENCE_TYPE,
            provider: provider,
            signer: signer,
            agent: agent,
            grantVersion: grantVersion(id),
            price: PRICE,
            requestId: rid,
            expiry: uint64(block.timestamp + 10 minutes)
        });
    }

    function signQuote(T.EvidenceQuote memory q, uint256 key) internal view returns (bytes memory) {
        bytes32 d = escrow.quoteDigest(q);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, d);
        return abi.encodePacked(r, s, v);
    }

    function goodReport(uint256 id, bytes32 rid) internal view returns (T.TemperatureReport memory r) {
        r = T.TemperatureReport({
            invoiceId: id,
            shipmentId: SHIPMENT,
            evidenceType: EVIDENCE_TYPE,
            provider: provider,
            requestId: rid,
            observedMinTenthsC: 31,
            observedMaxTenthsC: 62,
            coverageStart: t0 - 2 days,
            coverageEnd: t0 - 1 hours,
            issuedAt: uint64(block.timestamp),
            rawDataHash: keccak256("DEMO raw log good"),
            nonce: keccak256(abi.encode("nonce", rid))
        });
    }

    function signReport(T.TemperatureReport memory r, uint256 key) internal view returns (bytes memory) {
        bytes32 d = escrow.reportDigest(r);
        (uint8 v, bytes32 rr, bytes32 s) = vm.sign(key, d);
        return abi.encodePacked(rr, s, v);
    }

    function purchase(uint256 id, bytes32 rid) internal {
        T.EvidenceQuote memory q = quote(id, rid);
        bytes memory sig = signQuote(q, signerKey);
        vm.prank(agent);
        escrow.purchaseEvidence(id, q, sig);
    }

    function state(uint256 id) internal view returns (T.State) {
        return escrow.getInvoice(id).state;
    }
}
