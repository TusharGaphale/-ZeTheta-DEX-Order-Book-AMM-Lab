// SPDX-License-Identifier: UNLICENSED
// CONFIDENTIAL - Property of Zetheta Algorithms Private Limited.
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {OrderBook} from "./OrderBook.sol";

/// @notice Atomic settlement of two matched signed orders. Funds never leave the traders'
/// wallets until settlement: tokens move trader-to-trader via prior ERC-20 approvals.
contract Settlement is Ownable, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 public constant MAX_FEE_BPS = 100; // 1%

    OrderBook public immutable orderBook;
    address public feeRecipient;
    uint16 public makerFeeBps;
    uint16 public takerFeeBps;

    event Trade(
        bytes32 indexed makerHash,
        bytes32 indexed takerHash,
        address maker,
        address taker,
        uint256 amountA, // maker sold
        uint256 amountB, // taker sold
        uint256 makerFee,
        uint256 takerFee
    );
    event FeesUpdated(uint16 makerFeeBps, uint16 takerFeeBps, address recipient);

    constructor(OrderBook ob, address feeRecipient_, uint16 makerFeeBps_, uint16 takerFeeBps_) Ownable(msg.sender) {
        orderBook = ob;
        _setFees(feeRecipient_, makerFeeBps_, takerFeeBps_);
    }

    function setFees(address recipient, uint16 maker, uint16 taker) external onlyOwner {
        _setFees(recipient, maker, taker);
    }

    function _setFees(address recipient, uint16 maker, uint16 taker) internal {
        require(recipient != address(0), "zero recipient");
        require(maker <= MAX_FEE_BPS && taker <= MAX_FEE_BPS, "fee too high");
        feeRecipient = recipient;
        makerFeeBps = maker;
        takerFeeBps = taker;
        emit FeesUpdated(maker, taker, recipient);
    }

    /// Emergency stop.
    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// @param fillA amount of the maker's sell token (token A) to trade, at the maker's price.
    function settle(
        OrderBook.Order calldata m,
        bytes calldata mSig,
        OrderBook.Order calldata t,
        bytes calldata tSig,
        uint256 fillA
    ) external nonReentrant whenNotPaused {
        require(fillA > 0, "zero fill");
        require(m.tokenSell == t.tokenBuy && m.tokenBuy == t.tokenSell, "token mismatch");
        require(m.trader != t.trader, "self trade");
        // maker min price (B per A) <= taker max price: m.buy/m.sell <= t.sell/t.buy
        require(m.amountBuy * t.amountBuy <= m.amountSell * t.amountSell, "prices do not cross");

        bytes32 mh = orderBook.validate(m, mSig);
        bytes32 th = orderBook.validate(t, tSig);

        // trade executes at the maker's price; round the taker's payment up (in the maker's favour)
        uint256 fillB = Math.mulDiv(fillA, m.amountBuy, m.amountSell, Math.Rounding.Ceil);
        require(fillB > 0, "dust");
        require(fillB * t.amountBuy <= fillA * t.amountSell, "taker limit violated");

        orderBook.recordFill(mh, fillA, m.amountSell);
        orderBook.recordFill(th, fillB, t.amountSell);

        uint256 takerFee = (fillA * takerFeeBps) / BPS; // charged in what taker receives (A)
        uint256 makerFee = (fillB * makerFeeBps) / BPS; // charged in what maker receives (B)

        IERC20 a = IERC20(m.tokenSell);
        IERC20 b = IERC20(m.tokenBuy);
        a.safeTransferFrom(m.trader, t.trader, fillA - takerFee);
        b.safeTransferFrom(t.trader, m.trader, fillB - makerFee);
        if (takerFee > 0) a.safeTransferFrom(m.trader, feeRecipient, takerFee);
        if (makerFee > 0) b.safeTransferFrom(t.trader, feeRecipient, makerFee);

        emit Trade(mh, th, m.trader, t.trader, fillA, fillB, makerFee, takerFee);
    }
}
