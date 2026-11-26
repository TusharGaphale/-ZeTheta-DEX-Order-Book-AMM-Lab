const hre = require("hardhat");

async function main() {
  const [deployer] = await hre.ethers.getSigners();
  const registry = await (await hre.ethers.deployContract("TokenRegistry")).waitForDeployment();
  const orderBook = await (await hre.ethers.deployContract("OrderBook", [await registry.getAddress()])).waitForDeployment();
  const settlement = await (
    await hre.ethers.deployContract("Settlement", [await orderBook.getAddress(), deployer.address, 5, 10])
  ).waitForDeployment();
  await (await orderBook.setSettlement(await settlement.getAddress())).wait();
  console.log("TokenRegistry:", await registry.getAddress());
  console.log("OrderBook:    ", await orderBook.getAddress());
  console.log("Settlement:   ", await settlement.getAddress());
}
main().catch((e) => { console.error(e); process.exit(1); });
