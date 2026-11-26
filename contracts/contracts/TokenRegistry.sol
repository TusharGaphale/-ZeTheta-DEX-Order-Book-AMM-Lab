// SPDX-License-Identifier: UNLICENSED
// CONFIDENTIAL - Property of Zetheta Algorithms Private Limited.
pragma solidity ^0.8.20;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @notice Allow-list of tradeable tokens and canonical pair ids.
contract TokenRegistry is Ownable {
    mapping(address => bool) public supportedTokens;
    mapping(address => uint8) public tokenDecimals;
    mapping(bytes32 => address) public pairContracts; // pairId => AMM pool (optional)

    event TokenAdded(address indexed token, uint8 decimals);
    event TokenRemoved(address indexed token);
    event PairPoolSet(bytes32 indexed pairId, address pool);

    constructor() Ownable(msg.sender) {}

    function addToken(address token, uint8 decimals_) external onlyOwner {
        require(token != address(0), "zero token");
        supportedTokens[token] = true;
        tokenDecimals[token] = decimals_;
        emit TokenAdded(token, decimals_);
    }

    function removeToken(address token) external onlyOwner {
        supportedTokens[token] = false;
        emit TokenRemoved(token);
    }

    function pairId(address a, address b) public pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a, b)) : keccak256(abi.encode(b, a));
    }

    function setPairPool(address a, address b, address pool) external onlyOwner {
        bytes32 id = pairId(a, b);
        pairContracts[id] = pool;
        emit PairPoolSet(id, pool);
    }

    function isPair(address a, address b) external view returns (bool) {
        return a != b && supportedTokens[a] && supportedTokens[b];
    }
}
