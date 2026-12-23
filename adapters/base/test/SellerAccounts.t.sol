// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AgenticCommerce} from "../src/reference/AgenticCommerce.sol";
import {CommerceProxy} from "../src/CommerceProxy.sol";
import {
    Destination,
    ICommerceProvider,
    ITokenMessengerV2,
    SellerAccount,
    SellerAccounts
} from "../src/SellerAccounts.sol";
import {TestUSDC} from "../src/TestUSDC.sol";

interface Vm {
    function prank(address msgSender) external;
    function expectRevert(bytes calldata revertData) external;
    function expectRevert() external;
}

/// @dev Takes the tokens like the real messenger does and remembers the call.
contract MockTokenMessenger is ITokenMessengerV2 {
    bytes32 public lastCall;

    function depositForBurnWithHook(
        uint256 amount,
        uint32 domain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinality,
        bytes calldata hookData
    ) external {
        IERC20(burnToken).transferFrom(msg.sender, address(this), amount);
        lastCall = keccak256(
            abi.encode(amount, domain, mintRecipient, burnToken, destinationCaller, maxFee, minFinality, hookData)
        );
    }
}

contract SellerAccountsTest {
    Vm constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);
    address constant OPERATOR = address(0x0FE8);
    address constant EVALUATOR = address(0xE7A1);
    address constant STRANGER = address(0xBAD);
    uint256 constant BUDGET = 2_000_000;
    uint256 constant MAX_FEE = 100_000;

    TestUSDC internal usdc;
    AgenticCommerce internal commerce;
    MockTokenMessenger internal messenger;
    SellerAccounts internal accounts;
    SellerAccount internal account;

    function setUp() public {
        usdc = new TestUSDC();
        AgenticCommerce implementation = new AgenticCommerce();
        commerce = AgenticCommerce(
            address(
                new CommerceProxy(
                    address(implementation), abi.encodeCall(AgenticCommerce.initialize, (address(usdc), address(this)))
                )
            )
        );
        messenger = new MockTokenMessenger();
        accounts = new SellerAccounts(ICommerceProvider(address(commerce)), messenger);
        account = SellerAccount(accounts.create(OPERATOR, _destination()));
    }

    function _destination() internal pure returns (Destination memory) {
        return Destination({
            domain: 5,
            mintRecipient: bytes32(uint256(0xA7A)),
            destinationCaller: bytes32(0),
            maxFee: MAX_FEE,
            hookData: hex"636374702d666f7277617264"
        });
    }

    /// @dev A funded and submitted job whose provider is the seller account.
    function _submittedJob() internal returns (uint256 jobId) {
        jobId = commerce.createJob(address(account), EVALUATOR, block.timestamp + 1 days, "job", address(0));
        vm.prank(OPERATOR);
        account.setBudget(jobId, BUDGET);
        usdc.mint(address(this), BUDGET);
        usdc.approve(address(commerce), BUDGET);
        commerce.fund(jobId, "");
        vm.prank(OPERATOR);
        account.submit(jobId, bytes32(uint256(1)));
    }

    function _burnCall(uint256 maxFee) internal view returns (bytes32) {
        Destination memory d = _destination();
        return keccak256(
            abi.encode(
                BUDGET, d.domain, d.mintRecipient, address(usdc), d.destinationCaller, maxFee, uint32(1000), d.hookData
            )
        );
    }

    function test_paidJobIsForwardedByAnyoneToTheSellersDestination() public {
        uint256 jobId = _submittedJob();
        vm.prank(EVALUATOR);
        commerce.complete(jobId, bytes32(0), "");
        require(usdc.balanceOf(address(account)) == BUDGET, "the escrow pays the account");

        vm.prank(STRANGER);
        account.forward();
        require(messenger.lastCall() == _burnCall(MAX_FEE), "burned for the seller's destination");
        require(usdc.balanceOf(address(account)) == 0, "nothing stays behind");
        require(usdc.allowance(address(account), address(messenger)) == 0, "no allowance stays behind");
    }

    function test_rejectedJobRefundsTheClientAndForwardsNothing() public {
        uint256 jobId = _submittedJob();
        vm.prank(EVALUATOR);
        commerce.reject(jobId, bytes32(0), "");
        require(usdc.balanceOf(address(this)) == BUDGET, "client refunded");
        vm.expectRevert(abi.encodeWithSelector(SellerAccount.NothingToForward.selector, 0, MAX_FEE));
        account.forward();
    }

    function test_onlyTheOperatorTakesAndDeliversJobs() public {
        vm.expectRevert(abi.encodeWithSelector(SellerAccount.NotOperator.selector));
        account.setBudget(1, BUDGET);
        vm.expectRevert(abi.encodeWithSelector(SellerAccount.NotOperator.selector));
        account.submit(1, bytes32(uint256(1)));
    }

    function test_onlyTheOperatorMayRaiseTheFee() public {
        usdc.mint(address(account), BUDGET);
        vm.prank(STRANGER);
        vm.expectRevert(abi.encodeWithSelector(SellerAccount.NotOperator.selector));
        account.forwardWithMaxFee(BUDGET - 1);

        vm.prank(OPERATOR);
        account.forwardWithMaxFee(MAX_FEE * 2);
        require(messenger.lastCall() == _burnCall(MAX_FEE * 2), "the operator's limit is used");
    }

    function test_aPayoutTheFeeCouldEatUpStaysPut() public {
        usdc.mint(address(account), MAX_FEE);
        vm.expectRevert(abi.encodeWithSelector(SellerAccount.NothingToForward.selector, MAX_FEE, MAX_FEE));
        account.forward();
    }

    function test_addressFollowsFromOperatorAndDestination() public {
        Destination memory d = _destination();
        require(accounts.accountOf(OPERATOR, d) == address(account), "predicted address");
        require(accounts.create(OPERATOR, d) == address(account), "creating it again returns it");
        require(accounts.isAccount(address(account)) && !accounts.isAccount(STRANGER), "knows its own accounts");
        require(account.operator() == OPERATOR, "operator");
        require(keccak256(abi.encode(account.destination())) == keccak256(abi.encode(d)), "destination");

        d.mintRecipient = bytes32(uint256(0xBAD));
        require(accounts.create(OPERATOR, d) != address(account), "another destination is another account");
    }
}
