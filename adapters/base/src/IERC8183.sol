// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/**
 * @title Minimal ERC-8183 interface used by EvalNetEvaluator
 * @dev Subset of ERC-8183 (https://eips.ethereum.org/EIPS/eip-8183) with the
 *  reference signatures exactly: the 9-field Job struct in the reference
 *  field order, and complete/reject taking (bytes32 reason, bytes optParams).
 *  NOTE: stock ERC-8183 does NOT store the deliverable — `submit` only
 *  emits `JobSubmitted(jobId, provider, deliverable)`.
 */
interface IERC8183 {
    enum JobStatus {
        Open,
        Funded,
        Submitted,
        Completed,
        Rejected,
        Expired
    }

    struct Job {
        uint256 id;
        address client;
        address provider;
        address evaluator;
        string description;
        uint256 budget;
        uint256 expiredAt;
        JobStatus status;
        address hook;
    }

    /// @notice Read the current state of a job (9-field struct, reference order).
    function getJob(uint256 jobId) external view returns (Job memory job);

    /// @notice Provider submits the deliverable hash; the stock ERC only emits.
    function submit(uint256 jobId, bytes32 deliverable, bytes calldata optParams) external;

    /// @notice Settle a Submitted job in favour of the provider (evaluator only).
    function complete(uint256 jobId, bytes32 reason, bytes calldata optParams) external;

    /// @notice Settle a job as rejected (evaluator for Funded/Submitted jobs).
    function reject(uint256 jobId, bytes32 reason, bytes calldata optParams) external;
}

/**
 * @dev OPTIONAL extension on top of stock ERC-8183: the deliverable hash
 *  recorded at `submit`, which the stock ERC does not store. Commerce
 *  deployments MAY expose it; EvalNetEvaluator detects support via ERC-165
 *  (supportsInterface, try/catch) and only then enforces the attested
 *  deliverable_hash against it. Stock commerce is fully supported: the
 *  attested value is accepted as attested (the relayer reads it from the
 *  JobSubmitted log) and re-emitted in the Settled event for comparison.
 */
interface IERC8183Deliverable {
    function deliverableOf(uint256 jobId) external view returns (bytes32 deliverableHash);
}
