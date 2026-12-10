// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface IFlashToken {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address recipient, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
}

interface IFlashMorpho {
    function flashLoan(address token, uint256 assets, bytes calldata data) external;
}

/// @dev The captured Uni V3 and Slipstream direct swap and callback ABIs match.
/// Their factory keys differ and must be checked by the deploying harness.
interface IFlashSwapPool {
    function token0() external view returns (address);
    function token1() external view returns (address);

    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1);
}

contract FlashArb {
    error Unauthorized();
    error InvalidRoute();
    error InvalidAmount();
    error InvalidCallback();
    error InvalidSettlement();
    error TokenOperationFailed();
    error MinimumOutput(uint8 leg, uint256 actual, uint256 minimum);

    uint160 private constant MIN_PRICE_LIMIT = 4_295_128_740;
    uint160 private constant MAX_PRICE_LIMIT = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341;

    enum Phase {
        Idle,
        Loan,
        FirstSwap,
        SecondSwap,
        CallbackPaid,
        Repayment
    }

    address public immutable caller;
    address public immutable morpho;
    address public immutable weth;
    address public immutable intermediate;
    address public immutable firstPool;
    address public immutable secondPool;
    bool private immutable firstZeroForOne;
    bool private immutable secondZeroForOne;

    Phase private phase;
    uint256 private loanAmount;
    uint256 private minFirstOut;
    uint256 private minFinalOut;
    uint256 private secondInput;
    uint256 private callbackOutput;

    constructor(address morpho_, address weth_, address intermediate_, address firstPool_, address secondPool_) {
        if (
            morpho_.code.length == 0 || weth_.code.length == 0 || intermediate_.code.length == 0
                || weth_ == intermediate_ || firstPool_ == secondPool_
        ) revert InvalidRoute();

        caller = msg.sender;
        morpho = morpho_;
        weth = weth_;
        intermediate = intermediate_;
        firstPool = firstPool_;
        secondPool = secondPool_;
        firstZeroForOne = _direction(firstPool_, weth_, intermediate_);
        secondZeroForOne = _direction(secondPool_, intermediate_, weth_);
    }

    function execute(uint256 amountIn, address first, address second, uint256 minFirst, uint256 minFinal)
        external
        returns (uint256 afterRepayWeth)
    {
        if (msg.sender != caller) revert Unauthorized();
        if (first != firstPool || second != secondPool) revert InvalidRoute();
        if (phase != Phase.Idle) revert InvalidCallback();
        if (amountIn == 0 || amountIn > uint256(type(int256).max) || minFirst == 0 || minFinal < amountIn) {
            revert InvalidAmount();
        }

        IFlashToken token = IFlashToken(weth);
        uint256 beforeLoan = token.balanceOf(address(this));
        loanAmount = amountIn;
        minFirstOut = minFirst;
        minFinalOut = minFinal;
        phase = Phase.Loan;

        IFlashMorpho(morpho).flashLoan(weth, amountIn, "");
        if (phase != Phase.Repayment) revert InvalidSettlement();
        afterRepayWeth = token.balanceOf(address(this));
        if (afterRepayWeth != beforeLoan + (callbackOutput - amountIn)) revert InvalidSettlement();

        phase = Phase.Idle;
        delete loanAmount;
        delete minFirstOut;
        delete minFinalOut;
        delete secondInput;
        delete callbackOutput;
    }

    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external {
        if (msg.sender != morpho || phase != Phase.Loan || assets != loanAmount || data.length != 0) {
            revert InvalidCallback();
        }

        phase = Phase.FirstSwap;
        secondInput = _swap(firstPool, intermediate, firstZeroForOne, assets, minFirstOut, 1);
        phase = Phase.SecondSwap;
        _swap(secondPool, weth, secondZeroForOne, secondInput, minFinalOut, 2);

        phase = Phase.Repayment;
        if (!IFlashToken(weth).approve(morpho, assets)) revert TokenOperationFailed();
    }

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        Phase current = phase;
        if ((current != Phase.FirstSwap && current != Phase.SecondSwap) || data.length != 0) {
            revert InvalidCallback();
        }

        bool first = current == Phase.FirstSwap;
        if (msg.sender != (first ? firstPool : secondPool)) revert InvalidCallback();
        bool zeroForOne = first ? firstZeroForOne : secondZeroForOne;
        (int256 owed, int256 received) = zeroForOne ? (amount0Delta, amount1Delta) : (amount1Delta, amount0Delta);
        uint256 exactInput = first ? loanAmount : secondInput;
        if (owed <= 0 || uint256(owed) != exactInput || received >= 0 || received == type(int256).min) {
            revert InvalidCallback();
        }

        callbackOutput = uint256(-received);
        phase = Phase.CallbackPaid;
        if (!IFlashToken(first ? weth : intermediate).transfer(msg.sender, exactInput)) {
            revert TokenOperationFailed();
        }
    }

    function _swap(address pool, address output, bool zeroForOne, uint256 input, uint256 minimum, uint8 leg)
        private
        returns (uint256 amountOut)
    {
        uint256 beforeSwap = IFlashToken(output).balanceOf(address(this));
        (int256 delta0, int256 delta1) = IFlashSwapPool(pool)
            .swap(address(this), zeroForOne, int256(input), zeroForOne ? MIN_PRICE_LIMIT : MAX_PRICE_LIMIT, "");
        (int256 paid, int256 received) = zeroForOne ? (delta0, delta1) : (delta1, delta0);

        amountOut = callbackOutput;
        if (
            phase != Phase.CallbackPaid || paid != int256(input) || received != -int256(amountOut)
                || IFlashToken(output).balanceOf(address(this)) != beforeSwap + amountOut
        ) revert InvalidSettlement();
        if (amountOut < minimum) revert MinimumOutput(leg, amountOut, minimum);
    }

    function _direction(address pool, address input, address output) private view returns (bool) {
        if (pool.code.length == 0) revert InvalidRoute();
        address token0 = IFlashSwapPool(pool).token0();
        address token1 = IFlashSwapPool(pool).token1();
        if (token0 == input && token1 == output) return true;
        if (token1 == input && token0 == output) return false;
        revert InvalidRoute();
    }
}
