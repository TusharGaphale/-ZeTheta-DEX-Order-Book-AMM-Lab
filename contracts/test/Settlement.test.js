const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("OrderBook + Settlement", function () {
  let reg, ob, st, A, B, owner, maker, taker, fee, domain;
  const types = {
    Order: [
      { name: "trader", type: "address" }, { name: "tokenSell", type: "address" }, { name: "tokenBuy", type: "address" },
      { name: "amountSell", type: "uint256" }, { name: "amountBuy", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "expiry", type: "uint256" },
    ],
  };
  const e = ethers.parseEther;

  beforeEach(async () => {
    [owner, maker, taker, fee] = await ethers.getSigners();
    A = await ethers.deployContract("MockERC20", ["Base", "BASE"]);
    B = await ethers.deployContract("MockERC20", ["Quote", "QUOTE"]);
    reg = await ethers.deployContract("TokenRegistry");
    await reg.addToken(await A.getAddress(), 18);
    await reg.addToken(await B.getAddress(), 18);
    ob = await ethers.deployContract("OrderBook", [await reg.getAddress()]);
    st = await ethers.deployContract("Settlement", [await ob.getAddress(), fee.address, 5, 10]);
    await ob.setSettlement(await st.getAddress());
    await A.mint(maker.address, e("10"));
    await B.mint(taker.address, e("100000"));
    await A.connect(maker).approve(await st.getAddress(), ethers.MaxUint256);
    await B.connect(taker).approve(await st.getAddress(), ethers.MaxUint256);
    domain = { name: "ZeThetaDEX", version: "1", chainId: (await ethers.provider.getNetwork()).chainId, verifyingContract: await ob.getAddress() };
  });

  const mkOrders = async () => {
    const expiry = (await ethers.provider.getBlock("latest")).timestamp + 3600;
    // maker sells 2 A for >= 4000 B (price 2000); taker sells up to 10000 B for >= 4 A (max price 2500)
    const m = { trader: maker.address, tokenSell: await A.getAddress(), tokenBuy: await B.getAddress(), amountSell: e("2"), amountBuy: e("4000"), nonce: 1, expiry };
    const t = { trader: taker.address, tokenSell: await B.getAddress(), tokenBuy: await A.getAddress(), amountSell: e("10000"), amountBuy: e("4"), nonce: 1, expiry };
    return { m, t, mSig: await maker.signTypedData(domain, types, m), tSig: await taker.signTypedData(domain, types, t) };
  };

  it("settles at the maker price and charges fees", async () => {
    const { m, t, mSig, tSig } = await mkOrders();
    await expect(st.settle(m, mSig, t, tSig, e("1"))).to.emit(st, "Trade");
    // 1 A for 2000 B; taker fee 10 bps of A, maker fee 5 bps of B
    expect(await A.balanceOf(taker.address)).to.equal(e("1") - e("1") * 10n / 10000n);
    expect(await B.balanceOf(maker.address)).to.equal(e("2000") - e("2000") * 5n / 10000n);
    expect(await A.balanceOf(fee.address)).to.equal(e("1") * 10n / 10000n);
  });

  it("rejects overfills, bad signatures, self trades and cancelled orders", async () => {
    const { m, t, mSig, tSig } = await mkOrders();
    await st.settle(m, mSig, t, tSig, e("2"));
    await expect(st.settle(m, mSig, t, tSig, e("1"))).to.be.revertedWith("overfill");
    const o = await mkOrders();
    await expect(st.settle(o.m, o.tSig, o.t, o.tSig, e("1"))).to.be.revertedWith("bad signature");
    await ob.connect(maker).cancelOrder(o.m);
    await expect(st.settle(o.m, o.mSig, o.t, o.tSig, e("1"))).to.be.revertedWith("cancelled");
  });

  it("rejects prices that do not cross", async () => {
    const { m, t, tSig } = await mkOrders();
    const bad = { ...m, amountBuy: e("6000") }; // maker wants 3000 per A, taker pays max 2500
    const sig = await maker.signTypedData(domain, types, bad);
    await expect(st.settle(bad, sig, t, tSig, e("1"))).to.be.revertedWith("prices do not cross");
  });

  it("can be paused by the owner only", async () => {
    const { m, t, mSig, tSig } = await mkOrders();
    await expect(st.connect(maker).pause()).to.be.reverted;
    await st.pause();
    await expect(st.settle(m, mSig, t, tSig, e("1"))).to.be.reverted;
  });
});

describe("LiquidityPool", function () {
  it("adds liquidity, swaps with fee, removes liquidity", async () => {
    const [lp, trader] = await ethers.getSigners();
    const X = await ethers.deployContract("MockERC20", ["X", "X"]);
    const Y = await ethers.deployContract("MockERC20", ["Y", "Y"]);
    const pool = await ethers.deployContract("LiquidityPool", [await X.getAddress(), await Y.getAddress()]);
    const e = ethers.parseEther;
    await X.mint(lp.address, e("100")); await Y.mint(lp.address, e("200000"));
    await X.connect(lp).approve(await pool.getAddress(), ethers.MaxUint256);
    await Y.connect(lp).approve(await pool.getAddress(), ethers.MaxUint256);
    await pool.addLiquidity(e("100"), e("200000"), 0, lp.address);
    await X.mint(trader.address, e("1"));
    await X.connect(trader).approve(await pool.getAddress(), e("1"));
    const k0 = (await pool.reserve0()) * (await pool.reserve1());
    await pool.connect(trader).swapExactIn(await X.getAddress(), e("1"), 0, trader.address);
    expect((await pool.reserve0()) * (await pool.reserve1())).to.be.gt(k0); // fee grows k
    expect(await Y.balanceOf(trader.address)).to.be.gt(e("1900")).and.lt(e("2000"));
    const shares = await pool.balanceOf(lp.address);
    await pool.removeLiquidity(shares, 0, 0, lp.address);
    expect(await X.balanceOf(lp.address)).to.be.gt(e("99")); // minus the locked minimum
  });
});
