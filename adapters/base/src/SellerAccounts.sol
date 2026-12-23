// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @dev The part of Circle's CCTP TokenMessengerV2 used here.
interface ITokenMessengerV2 {
    function depositForBurnWithHook(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes calldata hookData
    ) external;
}

/// @dev The provider's side of an ERC-8183 commerce contract.
interface ICommerceProvider {
    function paymentToken() external view returns (IERC20);
    function setBudget(uint256 jobId, uint256 amount, bytes calldata optParams) external;
    function submit(uint256 jobId, bytes32 deliverable, bytes calldata optParams) external;
}

/// @dev Where a seller is paid, in CCTP's terms. Fixed when the account is created.
struct Destination {
    uint32 domain;
    bytes32 mintRecipient;
    bytes32 destinationCaller;
    uint256 maxFee; // the most that may be taken from one payout, in USDC base units
    bytes hookData;
}

/**
 * @title SellerAccount
 * @dev The provider of ERC-8183 jobs for a seller who is paid on another chain.
 *  The escrow pays this contract, and all it can do with the money is burn it
 *  through CCTP for the seller's destination. The operator is the seller's key
 *  on this chain: it takes and delivers jobs, but can never redirect a payout.
 */
contract SellerAccount {
    using SafeERC20 for IERC20;

    uint32 private constant FAST_TRANSFER = 1000;

    address public immutable operator;
    ICommerceProvider public immutable commerce;
    ITokenMessengerV2 public immutable messenger;
    Destination private _destination;

    event Forwarded(uint256 amount, uint256 maxFee);

    error NotOperator();
    error NothingToForward(uint256 balance, uint256 maxFee);

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotOperator();
        _;
    }

    constructor(
        address operator_,
        ICommerceProvider commerce_,
        ITokenMessengerV2 messenger_,
        Destination memory destination_
    ) {
        operator = operator_;
        commerce = commerce_;
        messenger = messenger_;
        _destination = destination_;
    }

    function destination() external view returns (Destination memory) {
        return _destination;
    }

    function setBudget(uint256 jobId, uint256 amount) external onlyOperator {
        commerce.setBudget(jobId, amount, "");
    }

    function submit(uint256 jobId, bytes32 deliverable) external onlyOperator {
        commerce.submit(jobId, deliverable, "");
    }

    /// @notice Send everything this account holds to the seller. Anyone may call it.
    function forward() external {
        _forward(_destination.maxFee);
    }

    /// @notice The same with another fee limit, for when CCTP's fee rises above the
    ///  usual one. Only the operator: the fee comes out of the seller's payout.
    function forwardWithMaxFee(uint256 maxFee) external onlyOperator {
        _forward(maxFee);
    }

    function _forward(uint256 maxFee) private {
        IERC20 token = commerce.paymentToken();
        uint256 amount = token.balanceOf(address(this));
        if (amount <= maxFee) revert NothingToForward(amount, maxFee);
        Destination memory d = _destination;
        token.forceApprove(address(messenger), amount);
        messenger.depositForBurnWithHook(
            amount, d.domain, d.mintRecipient, address(token), d.destinationCaller, maxFee, FAST_TRANSFER, d.hookData
        );
        emit Forwarded(amount, maxFee);
    }
}

/**
 * @title SellerAccounts
 * @dev Creates seller accounts. An account's address follows from its operator
 *  and destination, and `isAccount` tells ours from any other contract.
 */
contract SellerAccounts {
    ICommerceProvider public immutable commerce;
    ITokenMessengerV2 public immutable messenger;
    mapping(address account => bool) public isAccount;

    event AccountCreated(address indexed account, address indexed operator, uint32 domain, bytes32 mintRecipient);

    constructor(ICommerceProvider commerce_, ITokenMessengerV2 messenger_) {
        commerce = commerce_;
        messenger = messenger_;
    }

    /// @notice Creates the account, or returns it when it exists.
    function create(address operator, Destination calldata d) external returns (address account) {
        account = accountOf(operator, d);
        if (isAccount[account]) return account;
        new SellerAccount{salt: 0}(operator, commerce, messenger, d);
        isAccount[account] = true;
        emit AccountCreated(account, operator, d.domain, d.mintRecipient);
    }

    function accountOf(address operator, Destination calldata d) public view returns (address) {
        bytes32 codeHash =
            keccak256(abi.encodePacked(type(SellerAccount).creationCode, abi.encode(operator, commerce, messenger, d)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), bytes32(0), codeHash)))));
    }
}
