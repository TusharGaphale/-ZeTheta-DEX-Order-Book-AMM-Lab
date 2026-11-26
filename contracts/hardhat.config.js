require("@nomicfoundation/hardhat-toolbox");

// Keys come from the environment - never commit them.
const { SEPOLIA_RPC, DEPLOYER_KEY } = process.env;

module.exports = {
  solidity: { version: "0.8.24", settings: { optimizer: { enabled: true, runs: 200 } } },
  networks: SEPOLIA_RPC && DEPLOYER_KEY ? { sepolia: { url: SEPOLIA_RPC, accounts: [DEPLOYER_KEY] } } : {},
};
