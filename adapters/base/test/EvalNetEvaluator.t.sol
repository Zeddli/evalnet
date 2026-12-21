// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {EvalNetEvaluator} from "../src/EvalNetEvaluator.sol";
import {IERC8183} from "../src/IERC8183.sol";
import {MockCommerce, MockCommerceWithDeliverable} from "./MockCommerce.sol";

/**
 * @dev Minimal Foundry cheatcode interface (no forge-std dependency).
 *  All entries are declared view so they are callable from any context;
 *  the cheatcode contract performs the actual effects.
 */
interface Vm {
    function readFile(string calldata path) external view returns (string memory);
    function parseJsonString(string calldata json, string calldata key) external view returns (string memory);
    function parseJsonUint(string calldata json, string calldata key) external view returns (uint256);
    function parseJsonBytes32(string calldata json, string calldata key) external view returns (bytes32);
    function parseJsonBytes(string calldata json, string calldata key) external view returns (bytes memory);
    function sign(uint256 privateKey, bytes32 digest) external view returns (uint8 v, bytes32 r, bytes32 s);
    function addr(uint256 privateKey) external view returns (address keyAddr);
    function etch(address target, bytes calldata code) external view;
    function expectRevert(bytes4 revertData) external view;
    function expectRevert(bytes calldata revertData) external view;
    function expectEmit(bool checkTopic0, bool checkTopic1, bool checkTopic2, bool checkTopic3) external view;
    function prank(address msgSender) external view;
    function startPrank(address msgSender) external view;
    function stopPrank() external view;
    function deal(address to, uint256 balance) external view;
    function projectRoot() external view returns (string memory);
}

contract EvalNetEvaluatorTest {
    address constant VM_ADDRESS = 0x7109709ECfa91a80626fF3989D68f67F5b1DD12D; // forge >=1.0 cheatcode address
    Vm constant vm = Vm(VM_ADDRESS);

    // Local mirrors of events emitted by MockCommerce / EvalNetEvaluator,
    // for vm.expectEmit (matched by signature, not declaration site).
    event JobCompleted(uint256 indexed jobId, address indexed evaluator, bytes32 reason);
    event PaymentReleased(uint256 indexed jobId, address indexed provider, uint256 amount);
    event Settled(
        address indexed commerce, uint256 indexed jobId, uint64 indexed caseId, uint8 outcome, bytes32 deliverableHash
    );
    event SignerRotated(address indexed previousSigner, address indexed newSigner);

    // fixtures/TEST_KEYS.md — throwaway test keys, same values as packages/attestation.
    uint256 constant TEST_SK = uint256(0x1111111111111111111111111111111111111111111111111111111111111111);
    address constant TEST_SIGNER = 0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A;

    // Address the vector fixture (fixtures/attestation-base-vector.json) names
    // in job_ref.contract; MockCommerce is etched there for the settle flow.
    address constant VECTOR_COMMERCE = 0xA11cE0000000000000000000000000000000c0de;

    // Golden vectors asserted in packages/attestation/test/attestation.test.ts.
    bytes32 constant GOLDEN_STRUCT_HASH = 0x4e102fd47abf18aa225754a9bda89f98798b380ece56ce6464eebf08d46f1cef;
    bytes32 constant GOLDEN_EVM_DIGEST = 0x9009df2ccf666324bc06cd700274d537a7e94094f937d7a80546da9563c5824e;

    // secp256k1 group order, for the high-s rejection test.
    uint256 constant SECP256K1_ORDER = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    EvalNetEvaluator internal evaluator;
    MockCommerce internal commerce;

    address internal ownerAddr;
    address internal client;
    address internal provider;
    address internal otherEvaluator;

    string internal root; // project root (adapters/base)

    constructor() {
        root = vm.projectRoot();
        ownerAddr = vm.addr(0xA11CE);
        client = vm.addr(0xB0B);
        provider = vm.addr(0xC0F);
        otherEvaluator = vm.addr(0xD00D);
        evaluator = new EvalNetEvaluator(ownerAddr, TEST_SIGNER);
        commerce = new MockCommerce();
    }

    // ------------------------------------------------------------------
    // GOLDEN: TS and Solidity agree byte for byte on the IF-1 struct hash
    // ------------------------------------------------------------------

    function test_golden_structHash_matches_typescript() public view {
        EvalNetEvaluator.Attestation memory a =
            _attestationFromJson(vm.readFile(string.concat(root, "/../../fixtures/attestation-pass.json")));
        assertEq(evaluator.structHash(a), GOLDEN_STRUCT_HASH, "struct hash");
        assertEq(MessageHashUtils.toEthSignedMessageHash(evaluator.structHash(a)), GOLDEN_EVM_DIGEST, "EIP-191 digest");
    }

    function test_golden_fixture_signature_recovers_test_signer() public view {
        string memory json = vm.readFile(string.concat(root, "/../../fixtures/attestation-pass.json"));
        EvalNetEvaluator.Attestation memory a = _attestationFromJson(json);
        bytes memory sig = vm.parseJsonBytes(json, ".sig.secp256k1");
        address recovered = ECDSA.recover(MessageHashUtils.toEthSignedMessageHash(evaluator.structHash(a)), sig);
        assertEq(recovered, TEST_SIGNER, "recovered signer");
    }

    // ------------------------------------------------------------------
    // Cross-language vector: TS-signed base-sepolia attestation settles
    // ------------------------------------------------------------------

    function test_vector_fixture_settles_pass_end_to_end() public {
        string memory json = vm.readFile(string.concat(root, "/../../fixtures/attestation-base-vector.json"));
        EvalNetEvaluator.Attestation memory a = _attestationFromJson(json);

        // The TS side computed the same struct hash and digest.
        assertEq(evaluator.structHash(a), vm.parseJsonBytes32(json, ".evm_struct_hash"), "vector struct hash");
        assertEq(
            MessageHashUtils.toEthSignedMessageHash(evaluator.structHash(a)),
            vm.parseJsonBytes32(json, ".evm_digest"),
            "vector digest"
        );

        // Stand the mock up at the address the TS vector names in job_ref.contract.
        MockCommerce vectorCommerce = _etchMockAt(VECTOR_COMMERCE);
        // The vector attests job_id "7"; create filler jobs until the counter
        // reaches 7 (an etched mock's storage starts empty, so its first id
        // may be 0).
        vm.startPrank(client);
        for (uint256 i = 0; i < 8; ++i) {
            uint256 id = vectorCommerce.createJob(provider, address(evaluator), block.timestamp + 1 days, "filler");
            if (id == 6) break;
        }
        vm.stopPrank();
        (uint256 jobId,) = _createFundedSubmittedJob(vectorCommerce, a.deliverableHash);
        assertEq(jobId, 7, "vector job id");

        bytes memory sig = vm.parseJsonBytes(json, ".sig.secp256k1");
        evaluator.settle(address(vectorCommerce), a, sig);

        IERC8183.Job memory job = vectorCommerce.getJob(jobId);
        assertEq(uint8(job.status), uint8(IERC8183.JobStatus.Completed), "vector job completed");
        assertTrue(evaluator.isSettled(address(vectorCommerce), jobId), "vector settled flag");
    }

    // ------------------------------------------------------------------
    // Settle flow, signatures produced in-test with vm.sign
    // ------------------------------------------------------------------

    function test_settle_pass_completes_with_case_id_reason() public {
        (EvalNetEvaluator.Attestation memory a, uint256 jobId, uint256 budget) = _signedCase(1); // PASS

        vm.expectEmit(true, true, true, true);
        emit JobCompleted(jobId, address(evaluator), bytes32(uint256(a.caseId)));
        vm.expectEmit(true, true, false, false);
        emit PaymentReleased(jobId, provider, budget);
        vm.expectEmit(true, true, true, true);
        emit Settled(address(commerce), jobId, a.caseId, a.outcome, a.deliverableHash);
        evaluator.settle(address(commerce), a, _sign(a));

        IERC8183.Job memory job = commerce.getJob(jobId);
        assertEq(uint8(job.status), uint8(IERC8183.JobStatus.Completed), "status");
        assertTrue(evaluator.isSettled(address(commerce), jobId), "settled flag");
    }

    function test_settle_fail_rejects() public {
        (EvalNetEvaluator.Attestation memory a, uint256 jobId,) = _signedCase(2); // FAIL
        evaluator.settle(address(commerce), a, _sign(a));
        IERC8183.Job memory job = commerce.getJob(jobId);
        assertEq(uint8(job.status), uint8(IERC8183.JobStatus.Rejected), "status");
    }

    function test_settle_inconclusive_rejects() public {
        (EvalNetEvaluator.Attestation memory a, uint256 jobId,) = _signedCase(3); // INCONCLUSIVE
        evaluator.settle(address(commerce), a, _sign(a));
        IERC8183.Job memory job = commerce.getJob(jobId);
        assertEq(uint8(job.status), uint8(IERC8183.JobStatus.Rejected), "status");
    }

    function test_settle_tampered_field_reverts() public {
        (EvalNetEvaluator.Attestation memory a,,) = _signedCase(1);
        bytes memory sig = _sign(a); // signature of the honest body
        a.specHash = keccak256("tampered");
        // Recovering the unchanged sig over the tampered digest yields a
        // garbage address; expect the exact WrongSigner revert data.
        (uint8 v, bytes32 r, bytes32 s) = _sigVrs(sig);
        address bogus = ECDSA.recover(MessageHashUtils.toEthSignedMessageHash(evaluator.structHash(a)), v, r, s);
        vm.expectRevert(abi.encodeWithSelector(EvalNetEvaluator.WrongSigner.selector, bogus, TEST_SIGNER));
        evaluator.settle(address(commerce), a, sig);
    }

    function test_settle_wrong_signer_reverts() public {
        (EvalNetEvaluator.Attestation memory a,,) = _signedCase(1);
        bytes32 digest = MessageHashUtils.toEthSignedMessageHash(evaluator.structHash(a));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(0xBAD, digest); // not the trusted key
        vm.expectRevert(abi.encodeWithSelector(EvalNetEvaluator.WrongSigner.selector, vm.addr(0xBAD), TEST_SIGNER));
        evaluator.settle(address(commerce), a, abi.encodePacked(r, s, v));
    }

    function test_settle_high_s_reverts() public {
        (EvalNetEvaluator.Attestation memory a,,) = _signedCase(1);
        bytes32 digest = MessageHashUtils.toEthSignedMessageHash(evaluator.structHash(a));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(TEST_SK, digest);
        // The equivalent but non-canonical (high-s) form.
        bytes32 sHigh = bytes32(SECP256K1_ORDER - uint256(s));
        uint8 vHigh = v == 27 ? 28 : 27;
        vm.expectRevert(abi.encodeWithSelector(ECDSA.ECDSAInvalidSignatureS.selector, sHigh));
        evaluator.settle(address(commerce), a, abi.encodePacked(r, sHigh, vHigh));
    }

    function test_settle_replay_reverts() public {
        (EvalNetEvaluator.Attestation memory a,,) = _signedCase(1);
        evaluator.settle(address(commerce), a, _sign(a));
        bytes memory sig = _sign(a);
        vm.expectRevert(EvalNetEvaluator.AlreadySettled.selector);
        evaluator.settle(address(commerce), a, sig);
    }

    function test_settle_wrong_job_reverts() public {
        (EvalNetEvaluator.Attestation memory a,,) = _signedCase(1);
        a.jobId = "99"; // no such job
        bytes memory sig = _sign(a);
        vm.expectRevert(abi.encodeWithSelector(EvalNetEvaluator.NotJobEvaluator.selector, address(0)));
        evaluator.settle(address(commerce), a, sig);
    }

    function test_settle_wrong_evaluator_reverts() public {
        (EvalNetEvaluator.Attestation memory a,,) = _signedCase(1);
        // The job's evaluator is someone else.
        MockCommerce second = new MockCommerce();
        vm.prank(client);
        uint256 jid = second.createJob(provider, otherEvaluator, block.timestamp + 1 days, "wrong evaluator");
        a.jobContract = _lowercaseHexAddress(address(second));
        a.jobId = _decimal(jid);
        bytes memory sig = _sign(a);
        vm.expectRevert(abi.encodeWithSelector(EvalNetEvaluator.NotJobEvaluator.selector, otherEvaluator));
        evaluator.settle(address(second), a, sig);
    }

    // ------------------------------------------------------------------
    // Deliverable compatibility: stock ERC-8183 vs IERC8183Deliverable
    // ------------------------------------------------------------------

    function test_settle_stock_commerce_accepts_attested_deliverable() public {
        // Stock ERC-8183 does not store the deliverable and has no
        // deliverableOf: the attested deliverable_hash is accepted as-is
        // (the relayer reads it from the JobSubmitted log) even though it
        // matches nothing stored.
        (EvalNetEvaluator.Attestation memory a, uint256 jobId,) = _signedCase(1);
        a.deliverableHash = keccak256("attested-not-stored");
        evaluator.settle(address(commerce), a, _sign(a));
        IERC8183.Job memory job = commerce.getJob(jobId);
        assertEq(uint8(job.status), uint8(IERC8183.JobStatus.Completed), "stock commerce settled");
    }

    function test_settle_deliverable_mismatch_reverts_when_extension_supported() public {
        // A commerce declaring IERC8183Deliverable via ERC-165 must have the
        // attested hash enforced against deliverableOf.
        (EvalNetEvaluator.Attestation memory a,,) = _signedCase(1);
        MockCommerceWithDeliverable extended = new MockCommerceWithDeliverable();
        vm.prank(client);
        uint256 jid = extended.createJob(provider, address(evaluator), block.timestamp + 1 days, "extended mock");
        vm.prank(provider);
        extended.setBudget(jid, 0, "");
        vm.prank(client);
        extended.fund(jid, "");
        vm.prank(provider);
        extended.submit(jid, keccak256("stored-deliverable"), "");
        a.jobContract = _lowercaseHexAddress(address(extended));
        a.jobId = _decimal(jid);
        // a.deliverableHash (keccak256("deliverable")) != stored hash.
        bytes memory sig = _sign(a); // sign before expectRevert: _sign's external structHash call would consume the window
        vm.expectRevert(EvalNetEvaluator.DeliverableHashMismatch.selector);
        evaluator.settle(address(extended), a, sig);
    }

    function test_settle_deliverable_match_with_extension_support_settles() public {
        (EvalNetEvaluator.Attestation memory a,, uint256 budget) = _signedCase(1);
        // Same flow on the extended mock, with the attested hash matching
        // the stored deliverable: settles normally.
        MockCommerceWithDeliverable extended = new MockCommerceWithDeliverable();
        vm.prank(client);
        uint256 jid = extended.createJob(provider, address(evaluator), block.timestamp + 1 days, "extended mock");
        vm.prank(provider);
        extended.setBudget(jid, 1 ether, "");
        vm.deal(client, 1 ether);
        vm.prank(client);
        extended.fund{value: 1 ether}(jid, "");
        vm.prank(provider);
        extended.submit(jid, a.deliverableHash, "");
        a.jobContract = _lowercaseHexAddress(address(extended));
        a.jobId = _decimal(jid);
        vm.expectEmit(true, true, true, true);
        emit Settled(address(extended), jid, a.caseId, a.outcome, a.deliverableHash);
        evaluator.settle(address(extended), a, _sign(a));
        IERC8183.Job memory job = extended.getJob(jid);
        assertEq(uint8(job.status), uint8(IERC8183.JobStatus.Completed), "extended match completed");
        assertEq(budget, 1 ether, "budget unchanged");
    }

    function test_settle_expired_job_reverts() public {
        (EvalNetEvaluator.Attestation memory a,,) = _signedCase(1);
        // The job was created already past its expiry; the client can
        // claimRefund on the commerce side instead.
        vm.prank(client);
        uint256 jid = commerce.createJob(provider, address(evaluator), block.timestamp - 1, "expired");
        vm.prank(provider);
        commerce.setBudget(jid, 0, "");
        vm.prank(client);
        commerce.fund(jid, "");
        vm.prank(provider);
        commerce.submit(jid, keccak256("deliverable"), "");
        a.jobContract = _lowercaseHexAddress(address(commerce));
        a.jobId = _decimal(jid);
        bytes memory sig = _sign(a); // sign before expectRevert (see above)
        vm.expectRevert(abi.encodeWithSelector(EvalNetEvaluator.JobExpired.selector, uint256(block.timestamp - 1)));
        evaluator.settle(address(commerce), a, sig);
    }

    function test_settle_job_not_submitted_reverts() public {
        (EvalNetEvaluator.Attestation memory a,,) = _signedCase(1);
        // Funded but never submitted: not settleable.
        vm.prank(client);
        uint256 jid = commerce.createJob(provider, address(evaluator), block.timestamp + 1 days, "funded only");
        vm.prank(provider);
        commerce.setBudget(jid, 0, "");
        vm.prank(client);
        commerce.fund(jid, "");
        a.jobContract = _lowercaseHexAddress(address(commerce));
        a.jobId = _decimal(jid);
        bytes memory sig = _sign(a); // sign before expectRevert (see above)
        vm.expectRevert(
            abi.encodeWithSelector(EvalNetEvaluator.JobNotSubmitted.selector, uint8(IERC8183.JobStatus.Funded))
        );
        evaluator.settle(address(commerce), a, sig);
    }

    function test_settle_wrong_chain_reverts() public {
        (EvalNetEvaluator.Attestation memory a,,) = _signedCase(1);
        a.chain = 1; // stellar-testnet
        bytes memory sig = _sign(a);
        vm.expectRevert(abi.encodeWithSelector(EvalNetEvaluator.UnsupportedChain.selector, uint8(1)));
        evaluator.settle(address(commerce), a, sig);
    }

    function test_settle_unsupported_attestation_version_reverts() public {
        (EvalNetEvaluator.Attestation memory a,,) = _signedCase(1);
        a.v = 2;
        bytes memory sig = _sign(a);
        vm.expectRevert(abi.encodeWithSelector(EvalNetEvaluator.UnsupportedAttestationVersion.selector, uint8(2)));
        evaluator.settle(address(commerce), a, sig);
    }

    function test_settle_invalid_outcome_reverts() public {
        (EvalNetEvaluator.Attestation memory a,,) = _signedCase(1);
        a.outcome = 0;
        bytes memory sig = _sign(a);
        vm.expectRevert(abi.encodeWithSelector(EvalNetEvaluator.InvalidOutcome.selector, uint8(0)));
        evaluator.settle(address(commerce), a, sig);
    }

    function test_settle_job_contract_uppercase_reverts() public {
        (EvalNetEvaluator.Attestation memory a,,) = _signedCase(1);
        // IF-1 requires the lowercase 0x string; uppercase must not match.
        a.jobContract = _toUpper(a.jobContract);
        bytes memory sig = _sign(a);
        vm.expectRevert(EvalNetEvaluator.JobContractMismatch.selector);
        evaluator.settle(address(commerce), a, sig);
    }

    function test_settle_non_decimal_job_id_reverts() public {
        (EvalNetEvaluator.Attestation memory a,,) = _signedCase(1);
        bytes memory sig = _sign(a);
        a.jobId = "07"; // leading zero: not the canonical decimal
        vm.expectRevert(EvalNetEvaluator.InvalidJobId.selector);
        evaluator.settle(address(commerce), a, sig);
        a.jobId = "7x";
        vm.expectRevert(EvalNetEvaluator.InvalidJobId.selector);
        evaluator.settle(address(commerce), a, sig);
    }

    function test_settle_bad_v_byte_reverts() public {
        (EvalNetEvaluator.Attestation memory a,,) = _signedCase(1);
        bytes32 digest = MessageHashUtils.toEthSignedMessageHash(evaluator.structHash(a));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(TEST_SK, digest);
        vm.expectRevert(ECDSA.ECDSAInvalidSignature.selector);
        evaluator.settle(address(commerce), a, abi.encodePacked(r, s, uint8(v == 27 ? 1 : 2)));
    }

    function test_settle_short_signature_reverts() public {
        (EvalNetEvaluator.Attestation memory a,,) = _signedCase(1);
        vm.expectRevert(abi.encodeWithSelector(EvalNetEvaluator.InvalidSignatureLength.selector, uint256(64)));
        evaluator.settle(address(commerce), a, new bytes(64));
    }

    // ------------------------------------------------------------------
    // Signer rotation (owner-only, two-step)
    // ------------------------------------------------------------------

    function test_rotate_signer_owner_only() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        evaluator.rotateSigner(vm.addr(0xE11CE));

        address newOwner = vm.addr(0x3333);
        address newSigner = vm.addr(0x2222);
        vm.prank(ownerAddr);
        evaluator.transferOwnership(newOwner);
        vm.prank(newOwner);
        evaluator.acceptOwnership();
        vm.prank(newOwner);
        vm.expectEmit(true, true, true, false);
        emit SignerRotated(TEST_SIGNER, newSigner);
        evaluator.rotateSigner(newSigner);

        assertEq(evaluator.trustedSigner(), newSigner, "signer rotated");
        // A signature from the old signer no longer settles.
        (EvalNetEvaluator.Attestation memory a,,) = _signedCase(1);
        bytes memory sig = _sign(a);
        vm.expectRevert(abi.encodeWithSelector(EvalNetEvaluator.WrongSigner.selector, TEST_SIGNER, newSigner));
        evaluator.settle(address(commerce), a, sig);
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    function _sign(EvalNetEvaluator.Attestation memory a) internal view returns (bytes memory) {
        bytes32 digest = MessageHashUtils.toEthSignedMessageHash(evaluator.structHash(a));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(TEST_SK, digest);
        return abi.encodePacked(r, s, v);
    }

    /// Splits a 65-byte r||s||v signature for ECDSA.recover.
    function _sigVrs(bytes memory sig) internal pure returns (uint8 v, bytes32 r, bytes32 s) {
        assembly ("memory-safe") {
            r := mload(add(sig, 32))
            s := mload(add(sig, 64))
            v := byte(0, mload(add(sig, 96)))
        }
    }

    /// Creates a funded, submitted job on `target` with `deliverableHash`
    /// and returns a signed attestation for it with the given outcome.
    function _signedCase(uint8 outcome)
        internal
        returns (EvalNetEvaluator.Attestation memory a, uint256 jobId, uint256 budget)
    {
        bytes32 deliverableHash = keccak256("deliverable");
        (jobId, budget) = _createFundedSubmittedJob(commerce, deliverableHash);

        a = EvalNetEvaluator.Attestation({
            v: 1,
            caseId: 42,
            chain: 2, // base-sepolia
            jobContract: _lowercaseHexAddress(address(commerce)),
            jobId: _decimal(jobId),
            specHash: keccak256("spec"),
            deliverableHash: deliverableHash,
            tier: 2, // medium
            outcome: outcome,
            approve: 5,
            reject: 1,
            abstain: 1,
            ledger: 123456,
            stellarTxHash: bytes32(uint256(0xabababab)),
            issuedAt: 1766300000
        });
    }

    function _createFundedSubmittedJob(MockCommerce target, bytes32 deliverableHash)
        internal
        returns (uint256 jobId, uint256 budget)
    {
        vm.prank(client);
        jobId = target.createJob(provider, address(evaluator), block.timestamp + 1 days, "evalnet test job");
        vm.prank(provider);
        target.setBudget(jobId, 1 ether, "");
        vm.deal(client, 1 ether);
        vm.prank(client);
        target.fund{value: 1 ether}(jobId, "");
        vm.prank(provider);
        target.submit(jobId, deliverableHash, "");
        budget = 1 ether;
    }

    function _etchMockAt(address target) internal returns (MockCommerce mock) {
        MockCommerce deployed = new MockCommerce();
        vm.etch(target, address(deployed).code);
        mock = MockCommerce(payable(target));
    }

    function _attestationFromJson(string memory json) internal view returns (EvalNetEvaluator.Attestation memory a) {
        a.v = uint8(vm.parseJsonUint(json, ".v"));
        a.caseId = uint64(_parseDec(vm.parseJsonString(json, ".case_id")));
        a.chain = uint8(_chainCode(vm.parseJsonString(json, ".job_ref.chain")));
        a.jobContract = vm.parseJsonString(json, ".job_ref.contract");
        a.jobId = vm.parseJsonString(json, ".job_ref.job_id");
        a.specHash = vm.parseJsonBytes32(json, ".spec_hash");
        a.deliverableHash = vm.parseJsonBytes32(json, ".deliverable_hash");
        a.tier = uint8(_tierCode(vm.parseJsonString(json, ".tier")));
        a.outcome = uint8(_outcomeCode(vm.parseJsonString(json, ".outcome")));
        a.approve = uint16(vm.parseJsonUint(json, ".counts.approve"));
        a.reject = uint16(vm.parseJsonUint(json, ".counts.reject"));
        a.abstain = uint16(vm.parseJsonUint(json, ".counts.abstain"));
        a.ledger = uint32(vm.parseJsonUint(json, ".stellar.ledger"));
        a.stellarTxHash = _hexToBytes32(vm.parseJsonString(json, ".stellar.tx_hash"));
        a.issuedAt = uint64(vm.parseJsonUint(json, ".issued_at"));
    }

    function _chainCode(string memory s) internal pure returns (uint8) {
        bytes32 h = keccak256(bytes(s));
        if (h == keccak256("stellar-testnet")) return 1;
        if (h == keccak256("base-sepolia")) return 2;
        if (h == keccak256("solana-devnet")) return 3;
        if (h == keccak256("web2")) return 4;
        revert("unknown chain");
    }

    function _tierCode(string memory s) internal pure returns (uint8) {
        bytes32 h = keccak256(bytes(s));
        if (h == keccak256("low")) return 1;
        if (h == keccak256("medium")) return 2;
        if (h == keccak256("high")) return 3;
        revert("unknown tier");
    }

    function _outcomeCode(string memory s) internal pure returns (uint8) {
        bytes32 h = keccak256(bytes(s));
        if (h == keccak256("PASS")) return 1;
        if (h == keccak256("FAIL")) return 2;
        if (h == keccak256("INCONCLUSIVE")) return 3;
        revert("unknown outcome");
    }

    function _parseDec(string memory s) internal pure returns (uint256 value) {
        bytes memory b = bytes(s);
        for (uint256 i = 0; i < b.length; ++i) {
            value = value * 10 + (uint8(b[i]) - 48);
        }
    }

    function _decimal(uint256 x) internal pure returns (string memory) {
        if (x == 0) return "0";
        uint256 digits;
        uint256 t = x;
        while (t > 0) {
            digits++;
            t /= 10;
        }
        bytes memory out = new bytes(digits);
        while (x > 0) {
            out[--digits] = bytes1(uint8(48 + (x % 10)));
            x /= 10;
        }
        return string(out);
    }

    function _lowercaseHexAddress(address addr) internal pure returns (string memory) {
        bytes memory out = new bytes(42);
        out[0] = "0";
        out[1] = "x";
        uint160 x = uint160(addr);
        for (uint256 i = 0; i < 20; ++i) {
            uint8 b = uint8(x >> (8 * (19 - i)));
            out[2 + 2 * i] = bytes1(_nibble(b >> 4));
            out[3 + 2 * i] = bytes1(_nibble(b & 0x0f));
        }
        return string(out);
    }

    function _nibble(uint8 n) internal pure returns (uint8) {
        return n < 10 ? n + 48 : n + 87;
    }

    function _toUpper(string memory s) internal pure returns (string memory) {
        bytes memory b = bytes(s);
        for (uint256 i = 0; i < b.length; ++i) {
            if (b[i] >= 0x61 && b[i] <= 0x66) b[i] = bytes1(uint8(b[i]) - 32);
        }
        return string(b);
    }

    /// 64 lowercase hex chars (no 0x, Stellar tx_hash convention) → bytes32.
    function _hexToBytes32(string memory s) internal pure returns (bytes32 out) {
        bytes memory b = bytes(s);
        require(b.length == 64, "hex len");
        for (uint256 i = 0; i < 32; ++i) {
            uint256 byteValue = _hexVal(uint8(b[2 * i])) << 4 | _hexVal(uint8(b[2 * i + 1]));
            out = out << 8 | bytes32(byteValue);
        }
    }

    function _hexVal(uint8 c) internal pure returns (uint256) {
        if (c >= 48 && c <= 57) return c - 48;
        if (c >= 97 && c <= 102) return c - 87;
        revert("bad hex");
    }

    function assertEq(bytes32 a, bytes32 b, string memory what) internal pure {
        if (a != b) revert(string.concat(what, " mismatch"));
    }

    function assertEq(address a, address b, string memory what) internal pure {
        if (a != b) revert(string.concat(what, " mismatch"));
    }

    function assertEq(uint256 a, uint256 b, string memory what) internal pure {
        if (a != b) revert(string.concat(what, " mismatch"));
    }

    function assertTrue(bool cond, string memory what) internal pure {
        if (!cond) revert(what);
    }
}
