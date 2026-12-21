// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IERC8183, IERC8183Deliverable} from "../src/IERC8183.sol";

/**
 * @title MockCommerce
 * @dev STOCK-shaped ERC-8183 commerce lifecycle for tests: create → fund →
 *  submit → complete/reject. Follows the ERC-8183 reference implementation's
 *  authorization rules (complete/reject evaluator-only once Submitted;
 *  reject also allowed for the client while Open). The budget is kept as a
 *  number only — no token is moved. Like stock ERC-8183, `submit` does NOT
 *  store the deliverable: it only emits JobSubmitted. No deliverableOf and
 *  no supportsInterface, i.e. exactly what the evaluator must tolerate.
 */
contract MockCommerce is IERC8183 {
    event JobCreated(
        uint256 indexed jobId,
        address indexed client,
        address indexed provider,
        address evaluator,
        uint256 expiredAt,
        address hook
    );
    event ProviderSet(uint256 indexed jobId, address indexed provider);
    event BudgetSet(uint256 indexed jobId, uint256 amount);
    event JobFunded(uint256 indexed jobId, address indexed client, uint256 amount);
    event JobSubmitted(uint256 indexed jobId, address indexed provider, bytes32 deliverable);
    event JobCompleted(uint256 indexed jobId, address indexed evaluator, bytes32 reason);
    event JobRejected(uint256 indexed jobId, address indexed rejector, bytes32 reason);
    event PaymentReleased(uint256 indexed jobId, address indexed provider, uint256 amount);
    event Refunded(uint256 indexed jobId, address indexed client, uint256 amount);

    error Unauthorized();
    error WrongStatus();

    uint256 private _nextJobId = 1;
    mapping(uint256 jobId => Job) private _jobs;

    function createJob(address provider, address evaluator, uint256 expiredAt, string calldata description)
        external
        returns (uint256 jobId)
    {
        jobId = _nextJobId++;
        _jobs[jobId] = Job({
            id: jobId,
            client: msg.sender,
            provider: provider,
            evaluator: evaluator,
            description: description,
            budget: 0,
            expiredAt: expiredAt,
            status: JobStatus.Open,
            hook: address(0)
        });
        emit JobCreated(jobId, msg.sender, provider, evaluator, expiredAt, address(0));
    }

    function setProvider(uint256 jobId, address provider_) external {
        if (msg.sender != _jobs[jobId].client) revert Unauthorized();
        _jobs[jobId].provider = provider_;
        emit ProviderSet(jobId, provider_);
    }

    function setBudget(uint256 jobId, uint256 amount, bytes calldata) external {
        if (msg.sender != _jobs[jobId].provider) revert Unauthorized();
        _jobs[jobId].budget = amount;
        emit BudgetSet(jobId, amount);
    }

    function fund(uint256 jobId, bytes calldata) external payable {
        Job storage job = _jobs[jobId];
        if (job.status != JobStatus.Open) revert WrongStatus();
        if (msg.value != job.budget) revert Unauthorized();
        job.status = JobStatus.Funded;
        emit JobFunded(jobId, msg.sender, msg.value);
    }

    function submit(uint256 jobId, bytes32 deliverable, bytes calldata) external virtual {
        _submitStock(jobId, deliverable);
    }

    /// @dev Stock submit state transition, shared by both mock shapes.
    function _submitStock(uint256 jobId, bytes32 deliverable) internal {
        Job storage job = _jobs[jobId];
        if (job.status != JobStatus.Funded) revert WrongStatus();
        if (msg.sender != job.provider) revert Unauthorized();
        job.status = JobStatus.Submitted;
        // Stock ERC-8183: the deliverable is NOT stored, only emitted.
        emit JobSubmitted(jobId, msg.sender, deliverable);
    }

    function complete(uint256 jobId, bytes32 reason, bytes calldata) external {
        Job storage job = _jobs[jobId];
        if (job.status != JobStatus.Submitted) revert WrongStatus();
        if (msg.sender != job.evaluator) revert Unauthorized();
        job.status = JobStatus.Completed;
        emit JobCompleted(jobId, msg.sender, reason);
        emit PaymentReleased(jobId, job.provider, job.budget);
    }

    function reject(uint256 jobId, bytes32 reason, bytes calldata) external {
        Job storage job = _jobs[jobId];
        if (job.status == JobStatus.Open) {
            if (msg.sender != job.client) revert Unauthorized();
        } else if (job.status == JobStatus.Funded || job.status == JobStatus.Submitted) {
            if (msg.sender != job.evaluator) revert Unauthorized();
        } else {
            revert WrongStatus();
        }
        job.status = JobStatus.Rejected;
        emit JobRejected(jobId, msg.sender, reason);
        emit Refunded(jobId, job.client, job.budget);
    }

    function claimRefund(uint256 jobId) external {
        Job storage job = _jobs[jobId];
        if (job.status != JobStatus.Rejected) revert WrongStatus();
        job.status = JobStatus.Open;
        job.budget = 0;
    }

    function getJob(uint256 jobId) external view returns (Job memory) {
        return _jobs[jobId];
    }
}

/**
 * @title MockCommerceWithDeliverable
 * @dev Stock MockCommerce plus the OPTIONAL IERC8183Deliverable extension:
 *  stores the deliverable at submit, exposes deliverableOf, and declares
 *  itself via ERC-165 supportsInterface. EvalNetEvaluator must enforce the
 *  attested deliverable_hash against deliverableOf for this shape.
 */
contract MockCommerceWithDeliverable is MockCommerce, IERC165, IERC8183Deliverable {
    mapping(uint256 jobId => bytes32) private _deliverables;

    function submit(uint256 jobId, bytes32 deliverable, bytes calldata) external override {
        _deliverables[jobId] = deliverable;
        _submitStock(jobId, deliverable);
    }

    function deliverableOf(uint256 jobId) external view override returns (bytes32) {
        return _deliverables[jobId];
    }

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == type(IERC8183Deliverable).interfaceId || interfaceId == type(IERC165).interfaceId;
    }
}
