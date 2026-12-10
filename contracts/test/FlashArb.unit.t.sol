// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {FlashArb} from "../src/FlashArb.sol";

// Offline unit fixtures. Their fixed outputs, minting and results are synthetic.
contract UnitToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract UnitMorpho {
    bool private wrongAmount;
    bool private skipPull;

    function configure(bool wrongAmount_, bool skipPull_) external {
        wrongAmount = wrongAmount_;
        skipPull = skipPull_;
    }

    function flashLoan(address token, uint256 amount, bytes calldata data) external {
        UnitToken(token).transfer(msg.sender, amount);
        FlashArb(msg.sender).onMorphoFlashLoan(wrongAmount ? amount + 1 : amount, data);
        if (!skipPull) UnitToken(token).transferFrom(msg.sender, address(this), amount);
    }
}

contract UnitPool {
    address public immutable token0;
    address public immutable token1;
    uint256 public lastInput;
    uint256 private immutable output;
    uint256 private fault;

    constructor(address token0_, address token1_, uint256 output_) {
        token0 = token0_;
        token1 = token1_;
        output = output_;
    }

    function setFault(uint256 fault_) external {
        fault = fault_;
    }

    function swap(address recipient, bool zeroForOne, int256 input, uint160 limit, bytes calldata data)
        external
        returns (int256 delta0, int256 delta1)
    {
        require(zeroForOne ? limit == 4295128740 : limit == 1461446703485210103287273052203988822378723970341);
        lastInput = uint256(input);
        address out = zeroForOne ? token1 : token0;
        UnitToken(out).transfer(recipient, fault == 3 ? output - 1 : output);
        int256 owed = fault == 1 ? input - 1 : input;
        int256 received = -int256(output);
        (delta0, delta1) = zeroForOne ? (owed, received) : (received, owed);

        if (fault == 4) FlashArb(msg.sender).uniswapV3SwapCallback(delta1, delta0, data);
        if (fault == 5) FlashArb(msg.sender).uniswapV3SwapCallback(delta0, delta1, hex"01");
        FlashArb(msg.sender).uniswapV3SwapCallback(delta0, delta1, data);
        if (fault == 2) FlashArb(msg.sender).uniswapV3SwapCallback(delta0, delta1, data);
    }
}

contract FlashArbOfflineUnitTest is Test {
    UnitToken private weth;
    UnitToken private intermediate;
    UnitMorpho private morpho;
    UnitPool private first;
    UnitPool private second;
    FlashArb private arb;
    uint256 private constant PRINCIPAL = 100;
    uint256 private constant FIRST_OUT = 75;
    uint256 private constant FINAL_OUT = 101;

    function setUp() external {
        weth = new UnitToken();
        intermediate = new UnitToken();
        morpho = new UnitMorpho();
        first = new UnitPool(address(weth), address(intermediate), FIRST_OUT);
        second = new UnitPool(address(weth), address(intermediate), FINAL_OUT);

        weth.mint(address(morpho), 1000);
        intermediate.mint(address(first), 300);
        weth.mint(address(second), 300);
        arb = new FlashArb(address(morpho), address(weth), address(intermediate), address(first), address(second));
    }

    function testExactProceedsAndPrincipalPullAcrossRepeatedLoans() external {
        // The intermediate inventory tests that only this swap's proceeds are spent.
        intermediate.mint(address(arb), 7);
        assertEq(_execute(FIRST_OUT, FINAL_OUT), 1);
        assertEq(_execute(FIRST_OUT, FINAL_OUT), 2);
        assertEq(first.lastInput(), PRINCIPAL);
        assertEq(second.lastInput(), FIRST_OUT);
        assertEq(weth.balanceOf(address(morpho)), 1000);
        assertEq(weth.allowance(address(arb), address(morpho)), 0);
        assertEq(intermediate.balanceOf(address(arb)), 7);
    }

    function testFirstMinimumReturnsActualOutput() external {
        vm.expectRevert(abi.encodeWithSelector(FlashArb.MinimumOutput.selector, uint8(1), FIRST_OUT, FIRST_OUT + 1));
        _execute(FIRST_OUT + 1, PRINCIPAL);
    }

    function testLosingRoundTripRevertsAndRollsBackBalances() external {
        UnitPool losing = new UnitPool(address(weth), address(intermediate), PRINCIPAL - 1);
        weth.mint(address(losing), 300);
        FlashArb borrower =
            new FlashArb(address(morpho), address(weth), address(intermediate), address(first), address(losing));

        vm.expectRevert(abi.encodeWithSelector(FlashArb.MinimumOutput.selector, uint8(2), PRINCIPAL - 1, PRINCIPAL));
        borrower.execute(PRINCIPAL, address(first), address(losing), FIRST_OUT, PRINCIPAL);

        assertEq(weth.balanceOf(address(borrower)), 0);
        assertEq(weth.balanceOf(address(morpho)), 1000);
        assertEq(weth.balanceOf(address(losing)), 300);
        assertEq(intermediate.balanceOf(address(first)), 300);
    }

    function testOnlyCreatorCanExecute() external {
        vm.expectRevert(FlashArb.Unauthorized.selector);
        vm.prank(address(first));
        _execute(FIRST_OUT, PRINCIPAL);
    }

    function testRouteIsOrderedAndBound() external {
        vm.expectRevert(FlashArb.InvalidRoute.selector);
        arb.execute(PRINCIPAL, address(second), address(first), FIRST_OUT, PRINCIPAL);
    }

    function testRejectsSamePoolAtConstruction() external {
        vm.expectRevert(FlashArb.InvalidRoute.selector);
        new FlashArb(address(morpho), address(weth), address(intermediate), address(first), address(first));
    }

    function testRejectsCallbackOutsideLoan() external {
        vm.expectRevert(FlashArb.InvalidCallback.selector);
        vm.prank(address(morpho));
        arb.onMorphoFlashLoan(PRINCIPAL, "");
        vm.expectRevert(FlashArb.InvalidCallback.selector);
        vm.prank(address(first));
        arb.uniswapV3SwapCallback(int256(PRINCIPAL), -int256(FIRST_OUT), "");
    }

    function testRejectsWrongLoanAmount() external {
        morpho.configure(true, false);
        vm.expectRevert(FlashArb.InvalidCallback.selector);
        _execute(FIRST_OUT, PRINCIPAL);
    }

    function testRejectsMissingPrincipalPull() external {
        morpho.configure(false, true);
        vm.expectRevert(FlashArb.InvalidSettlement.selector);
        _execute(FIRST_OUT, PRINCIPAL);
    }

    function testRejectsPartialInput() external {
        first.setFault(1);
        vm.expectRevert(FlashArb.InvalidCallback.selector);
        _execute(FIRST_OUT, PRINCIPAL);
    }

    function testRejectsRepeatedSwapCallback() external {
        first.setFault(2);
        vm.expectRevert(FlashArb.InvalidCallback.selector);
        _execute(FIRST_OUT, PRINCIPAL);
    }

    function testRejectsOutputBalanceMismatch() external {
        second.setFault(3);
        vm.expectRevert(FlashArb.InvalidSettlement.selector);
        _execute(FIRST_OUT, PRINCIPAL);
    }

    function testRejectsWrongOwedDirection() external {
        second.setFault(4);
        vm.expectRevert(FlashArb.InvalidCallback.selector);
        _execute(FIRST_OUT, PRINCIPAL);
    }

    function testRejectsCallbackWithUnexpectedData() external {
        first.setFault(5);
        vm.expectRevert(FlashArb.InvalidCallback.selector);
        _execute(FIRST_OUT, PRINCIPAL);
    }

    function _execute(uint256 minFirst, uint256 minFinal) private returns (uint256) {
        return arb.execute(PRINCIPAL, address(first), address(second), minFirst, minFinal);
    }
}
