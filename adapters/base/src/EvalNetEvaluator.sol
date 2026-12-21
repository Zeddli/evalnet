// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IERC8183, IERC8183Deliverable} from "./IERC8183.sol";

/**
 * @title EvalNetEvaluator
 * @dev ERC-8183 evaluator (docs/interfaces.md IF-1, docs/architecture.md §8.1):
 *  settles an ERC-8183 job on a signed EvalNet verdict attestation. The
 *  trusted secp256k1 signer is the EvalNet relayer; anyone may relay a valid
 *  attestation, only the owner may rotate the signer. INCONCLUSIVE settles as
 *  a reject (full refund, per §8.1).
 *  Stock ERC-8183 commerce (no deliverable storage) is supported: the
 *  attestation's deliverable_hash is accepted as attested — the relayer reads
 *  it from the JobSubmitted log — and re-emitted in Settled so anyone can
 *  compare it against that log. If `commerce` additionally implements
 *  IERC8183Deliverable (detected via ERC-165 supportsInterface, try/catch),
 *  the attested hash is enforced against deliverableOf.
 */
contract EvalNetEvaluator is Ownable2Step {
    // ---------------------------------------------------------------------
    // Attestation (IF-1). Field order matters only inside `_structHash`;
    // the struct is a plain calldata carrier.
    // ---------------------------------------------------------------------
    struct Attestation {
        uint8 v; // attestation version, must be 1
        uint64 caseId; // case_id, decimal string in JSON
        uint8 chain; // Chain enum: base-sepolia = 2
        string jobContract; // job_ref.contract, lowercase 0x address of `commerce`
        string jobId; // job_ref.job_id, decimal string of the ERC-8183 job id
        bytes32 specHash;
        bytes32 deliverableHash;
        uint8 tier; // Tier enum: low=1, medium=2, high=3
        uint8 outcome; // Outcome enum: PASS=1, FAIL=2, INCONCLUSIVE=3
        uint16 approve;
        uint16 reject;
        uint16 abstain;
        uint32 ledger; // stellar.ledger
        bytes32 stellarTxHash; // stellar.tx_hash, 32 bytes
        uint64 issuedAt;
    }

    uint8 public constant CHAIN_BASE_SEPOLIA = 2;
    uint8 public constant OUTCOME_PASS = 1;
    uint8 public constant OUTCOME_INCONCLUSIVE = 3;

    address public trustedSigner;

    /// @dev Replay protection: each (commerce, jobId) settles once.
    mapping(address commerce => mapping(uint256 jobId => bool settled)) private _settled;

    event SignerRotated(address indexed previousSigner, address indexed newSigner);
    event Settled(
        address indexed commerce, uint256 indexed jobId, uint64 indexed caseId, uint8 outcome, bytes32 deliverableHash
    );

    error UnsupportedChain(uint8 chain);
    error UnsupportedAttestationVersion(uint8 v);
    error InvalidOutcome(uint8 outcome);
    error InvalidJobId();
    error JobContractMismatch();
    error NotJobEvaluator(address evaluator);
    error JobNotSubmitted(uint8 status);
    error JobExpired(uint256 expiredAt);
    error DeliverableHashMismatch();
    error AlreadySettled();
    error InvalidSignatureLength(uint256 length);
    error WrongSigner(address recovered, address expected);

    constructor(address initialOwner, address initialSigner) Ownable(initialOwner) {
        trustedSigner = initialSigner;
    }

    /// @notice Rotate the trusted attestation signer (owner only, two-step).
    function rotateSigner(address newSigner) external onlyOwner {
        address previous = trustedSigner;
        trustedSigner = newSigner;
        emit SignerRotated(previous, newSigner);
    }

    /**
     * @notice Settle `commerce`'s job on a relayer-signed IF-1 attestation.
     *  PASS completes the job (reason = case_id); FAIL/INCONCLUSIVE reject it.
     */
    function settle(address commerce, Attestation calldata a, bytes calldata sig) external {
        if (a.chain != CHAIN_BASE_SEPOLIA) revert UnsupportedChain(a.chain);
        if (a.v != 1) revert UnsupportedAttestationVersion(a.v);
        if (a.outcome == 0 || a.outcome > OUTCOME_INCONCLUSIVE) revert InvalidOutcome(a.outcome);

        // job_ref.job_id must be the canonical decimal string of the job id.
        uint256 jobId = _parseDecimal(a.jobId);
        if (_settled[commerce][jobId]) revert AlreadySettled();

        // job_ref.contract must be the lowercase 0x-hex string of `commerce`.
        if (keccak256(bytes(a.jobContract)) != keccak256(bytes(_lowercaseHexAddress(commerce)))) {
            revert JobContractMismatch();
        }

        // The job must be ours, still open for settlement, and unexpired
        // (once expired the client can claimRefund instead).
        IERC8183.Job memory job = IERC8183(commerce).getJob(jobId);
        if (job.evaluator != address(this)) revert NotJobEvaluator(job.evaluator);
        if (job.status != IERC8183.JobStatus.Submitted) revert JobNotSubmitted(uint8(job.status));
        if (block.timestamp >= job.expiredAt) revert JobExpired(job.expiredAt);

        // Deliverable enforcement is opt-in: only when `commerce` declares
        // IERC8183Deliverable via ERC-165 (a contract without supportsInterface
        // reverts the probe, which we catch). Otherwise a.deliverableHash is
        // accepted as attested and re-emitted in Settled below.
        if (
            _commerceStoresDeliverable(commerce)
                && IERC8183Deliverable(commerce).deliverableOf(jobId) != a.deliverableHash
        ) {
            revert DeliverableHashMismatch();
        }

        // IF-1 signature: EIP-191 personal message over the struct hash.
        if (sig.length != 65) revert InvalidSignatureLength(sig.length);
        bytes32 digest = MessageHashUtils.toEthSignedMessageHash(_structHash(a));
        bytes32 r = bytes32(sig[:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 sv = uint8(sig[64]); // ECDSA.recover enforces v ∈ {27,28} and low-s
        address recovered = ECDSA.recover(digest, sv, r, s);
        if (recovered != trustedSigner) revert WrongSigner(recovered, trustedSigner);

        _settled[commerce][jobId] = true;

        bytes32 reason = bytes32(uint256(a.caseId));
        if (a.outcome == OUTCOME_PASS) {
            IERC8183(commerce).complete(jobId, reason, "");
        } else {
            IERC8183(commerce).reject(jobId, reason, "");
        }

        emit Settled(commerce, jobId, a.caseId, a.outcome, a.deliverableHash);
    }

    /// @notice The exact IF-1 struct hash (exposed for cross-language tests).
    function structHash(Attestation memory a) external pure returns (bytes32) {
        return _structHash(a);
    }

    /// @notice Has a (commerce, jobId) pair already been settled?
    function isSettled(address commerce, uint256 jobId) external view returns (bool) {
        return _settled[commerce][jobId];
    }

    /// @dev ERC-165 probe for the optional IERC8183Deliverable extension.
    ///  Stock ERC-8183 commerce has no supportsInterface — the staticcall
    ///  reverts and is caught, so no deliverable enforcement applies.
    function _commerceStoresDeliverable(address commerce) internal view returns (bool) {
        try IERC165(commerce).supportsInterface(type(IERC8183Deliverable).interfaceId) returns (bool supported) {
            return supported;
        } catch {
            return false;
        }
    }

    /// @dev keccak256(abi.encode(...)) in EXACT IF-1 order (docs/interfaces.md).
    ///  All types are static, so encoding in two chunks and concatenating the
    ///  raw words is byte-identical to a single abi.encode of all 16 values
    ///  (and avoids a stack-too-deep compiler error).
    function _structHash(Attestation memory a) internal pure returns (bytes32) {
        bytes memory part1 = abi.encode(
            keccak256("EvalNet/attestation/v1"),
            a.v, // uint8
            a.caseId, // uint64
            a.chain, // uint8 (Chain enum)
            keccak256(bytes(a.jobContract)), // keccak256(bytes(job_ref.contract))
            keccak256(bytes(a.jobId)), // keccak256(bytes(job_ref.job_id))
            a.specHash, // bytes32
            a.deliverableHash, // bytes32
            a.tier, // uint8 (Tier enum)
            a.outcome, // uint8 (Outcome enum)
            a.approve, // uint16
            a.reject, // uint16
            a.abstain // uint16
        );
        bytes memory part2 = abi.encode(
            a.ledger, // uint32 (stellar.ledger)
            a.stellarTxHash, // bytes32
            a.issuedAt // uint64
        );
        return keccak256(abi.encodePacked(part1, part2));
    }

    /// @dev Strict decimal parse: digits only, no leading zeros. Overflow
    ///  (job ids beyond uint256) reverts via checked arithmetic.
    function _parseDecimal(string calldata s) internal pure returns (uint256 value) {
        bytes calldata b = bytes(s);
        if (b.length == 0 || (b.length > 1 && b[0] == 0x30)) revert InvalidJobId();
        for (uint256 i = 0; i < b.length; ++i) {
            uint8 c = uint8(b[i]);
            if (c < 48 || c > 57) revert InvalidJobId();
            value = value * 10 + (c - 48);
        }
    }

    /// @dev The lowercase "0x…" 40-hex-char string of `addr` (IF-1 EVM job_ref).
    function _lowercaseHexAddress(address addr) internal pure returns (string memory) {
        bytes memory out = new bytes(42);
        out[0] = "0";
        out[1] = "x";
        uint160 x = uint160(addr);
        for (uint256 i = 0; i < 20; ++i) {
            uint8 b = uint8(x >> (8 * (19 - i)));
            out[2 + 2 * i] = _nibble(b >> 4);
            out[3 + 2 * i] = _nibble(b & 0x0f);
        }
        return string(out);
    }

    function _nibble(uint8 n) private pure returns (bytes1) {
        if (n < 10) {
            return bytes1(n + 48); // '0'..'9'
        }
        return bytes1(n + 87); // 'a'..'f'
    }
}
