// SPDX-License-Identifier: UNLICENSED
// CONFIDENTIAL - Property of Zetheta Algorithms Private Limited.
pragma solidity ^0.8.20;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {TokenRegistry} from "./TokenRegistry.sol";

/// @notice On-chain registry for EIP-712 signed orders. Matching happens off-chain;
/// this contract validates signatures, tracks cancellations and fills.
contract OrderBook is EIP712, Ownable {
    struct Order {
        address trader;
        address tokenSell;
        address tokenBuy;
        uint256 amountSell; // maximum the trader will sell
        uint256 amountBuy; // minimum the trader wants for amountSell (defines limit price)
        uint256 nonce;
        uint256 expiry;
    }

    bytes32 public constant ORDER_TYPEHASH = keccak256(
        "Order(address trader,address tokenSell,address tokenBuy,uint256 amountSell,uint256 amountBuy,uint256 nonce,uint256 expiry)"
    );

    TokenRegistry public immutable registry;
    address public settlement;

    mapping(bytes32 => bool) public orderCancelled;
    mapping(bytes32 => uint256) public orderFilled; // in tokenSell units

    event OrderPlaced(bytes32 indexed orderHash, address indexed trader, Order order);
    event OrderCancelled(bytes32 indexed orderHash);
    event SettlementSet(address settlement);

    modifier onlySettlement() {
        require(msg.sender == settlement, "Not settlement");
        _;
    }

    constructor(TokenRegistry registry_) EIP712("ZeThetaDEX", "1") Ownable(msg.sender) {
        registry = registry_;
    }

    function setSettlement(address s) external onlyOwner {
        settlement = s;
        emit SettlementSet(s);
    }

    function hashOrder(Order memory o) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    ORDER_TYPEHASH, o.trader, o.tokenSell, o.tokenBuy, o.amountSell, o.amountBuy, o.nonce, o.expiry
                )
            )
        );
    }

    /// @dev Reverts unless the order is well-formed, signed by `trader`, live and not cancelled.
    function validate(Order memory o, bytes memory sig) public view returns (bytes32 h) {
        require(o.amountSell > 0 && o.amountBuy > 0, "zero amount");
        require(o.expiry > block.timestamp, "expired");
        require(registry.isPair(o.tokenSell, o.tokenBuy), "unsupported pair");
        h = hashOrder(o);
        require(!orderCancelled[h], "cancelled");
        require(ECDSA.recover(h, sig) == o.trader, "bad signature");
    }

    function placeOrder(Order calldata o, bytes calldata sig) external returns (bytes32 h) {
        h = validate(o, sig);
        emit OrderPlaced(h, o.trader, o);
    }

    function cancelOrder(Order calldata o) external {
        require(msg.sender == o.trader, "not trader");
        bytes32 h = hashOrder(o);
        orderCancelled[h] = true;
        emit OrderCancelled(h);
    }

    function recordFill(bytes32 h, uint256 amount, uint256 total) external onlySettlement {
        uint256 newFilled = orderFilled[h] + amount;
        require(newFilled <= total, "overfill");
        orderFilled[h] = newFilled;
    }
}
