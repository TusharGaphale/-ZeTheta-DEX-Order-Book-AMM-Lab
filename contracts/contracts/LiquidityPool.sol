// SPDX-License-Identifier: UNLICENSED
// CONFIDENTIAL - Property of Zetheta Algorithms Private Limited.
pragma solidity ^0.8.20;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice Constant-product AMM (x*y=k) with LP shares as an ERC-20. Mirrors src/amm.js.
/// Fees (0.30%) stay in the reserves so LP shares appreciate.
contract LiquidityPool is ERC20, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant FEE_BPS = 30;
    uint256 public constant MINIMUM_LIQUIDITY = 1_000;

    IERC20 public immutable token0; // "X" base
    IERC20 public immutable token1; // "Y" quote
    uint256 public reserve0;
    uint256 public reserve1;

    event LiquidityAdded(address indexed provider, uint256 amount0, uint256 amount1, uint256 shares);
    event LiquidityRemoved(address indexed provider, uint256 amount0, uint256 amount1, uint256 shares);
    event Swap(address indexed trader, address tokenIn, uint256 amountIn, uint256 amountOut, address to);

    constructor(IERC20 t0, IERC20 t1) ERC20("ZeTheta LP", "ZLP") {
        require(address(t0) != address(t1), "identical");
        token0 = t0;
        token1 = t1;
    }

    function getAmountOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut) public pure returns (uint256) {
        require(amountIn > 0 && reserveIn > 0 && reserveOut > 0, "bad input");
        uint256 inEff = amountIn * (10_000 - FEE_BPS);
        return (inEff * reserveOut) / (reserveIn * 10_000 + inEff);
    }

    function addLiquidity(uint256 amount0, uint256 amount1, uint256 minShares, address to)
        external
        nonReentrant
        returns (uint256 shares)
    {
        require(amount0 > 0 && amount1 > 0, "zero amount");
        uint256 supply = totalSupply();
        if (supply == 0) {
            shares = Math.sqrt(amount0 * amount1) - MINIMUM_LIQUIDITY;
            _mint(address(0xdead), MINIMUM_LIQUIDITY); // permanently locked
        } else {
            shares = Math.min((amount0 * supply) / reserve0, (amount1 * supply) / reserve1);
        }
        require(shares > 0 && shares >= minShares, "insufficient shares");
        token0.safeTransferFrom(msg.sender, address(this), amount0);
        token1.safeTransferFrom(msg.sender, address(this), amount1);
        reserve0 += amount0;
        reserve1 += amount1;
        _mint(to, shares);
        emit LiquidityAdded(to, amount0, amount1, shares);
    }

    function removeLiquidity(uint256 shares, uint256 min0, uint256 min1, address to)
        external
        nonReentrant
        returns (uint256 out0, uint256 out1)
    {
        uint256 supply = totalSupply();
        out0 = (shares * reserve0) / supply;
        out1 = (shares * reserve1) / supply;
        require(out0 >= min0 && out1 >= min1, "slippage");
        _burn(msg.sender, shares);
        reserve0 -= out0;
        reserve1 -= out1;
        token0.safeTransfer(to, out0);
        token1.safeTransfer(to, out1);
        emit LiquidityRemoved(msg.sender, out0, out1, shares);
    }

    function swapExactIn(IERC20 tokenIn, uint256 amountIn, uint256 minOut, address to)
        external
        nonReentrant
        returns (uint256 amountOut)
    {
        bool zeroForOne = address(tokenIn) == address(token0);
        require(zeroForOne || address(tokenIn) == address(token1), "bad token");
        (uint256 rIn, uint256 rOut) = zeroForOne ? (reserve0, reserve1) : (reserve1, reserve0);
        amountOut = getAmountOut(amountIn, rIn, rOut);
        require(amountOut >= minOut, "slippage");
        tokenIn.safeTransferFrom(msg.sender, address(this), amountIn);
        (zeroForOne ? token1 : token0).safeTransfer(to, amountOut);
        if (zeroForOne) {
            reserve0 += amountIn;
            reserve1 -= amountOut;
        } else {
            reserve1 += amountIn;
            reserve0 -= amountOut;
        }
        emit Swap(msg.sender, address(tokenIn), amountIn, amountOut, to);
    }
}
