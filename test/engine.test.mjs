import assert from "node:assert/strict";
import { test } from "node:test";
import { bookIssues, csv, fill, matrix, scanBooks } from "../dist/index.js";

const time = Date.now();
const buy = {
  exchange: "binance",
  market: "spot",
  symbol: "BTC/USDT",
  instrument: "BTCUSDT",
  time,
  asks: [
    [100, 1],
    [110, 2],
  ],
  bids: [[99, 5]],
};
const sell = {
  ...buy,
  exchange: "bybit",
  asks: [[130, 4]],
  bids: [
    [120, 1],
    [115, 2],
  ],
};
test("walk both sides, partial last level, matching inventory and separate fee bases", () => {
  const {
    edges: [edge],
  } = scanBooks([buy, sell], {
    notionalUsd: 210,
    fees: { binance: { maker: 5, taker: 10 }, bybit: { maker: 8, taker: 20 } },
    bufferBps: 3,
  });
  assert.equal(edge.base, 2);
  assert.equal(edge.buyVwap, 105);
  assert.equal(edge.sellVwap, 117.5);
  assert.equal(edge.grossUsd, 25);
  assert.equal(edge.grossBps, (25 / 210) * 10000);
  assert.ok(Math.abs(edge.netUsd - (25 - 0.21 - 0.47 - 0.063)) < 1e-10);
  assert.ok(Math.abs(edge.buySlippageBps - 500) < 1e-9);
  assert.equal(fill(buy.asks, 320, "quote").base, 3);
  assert.equal(fill(buy.asks, 321, "quote"), null);
  assert.equal(fill(sell.bids, 4, "base"), null);
});
test("matrix keeps signed spreads, threshold and mode only filter actionable pairs", () => {
  const options = {
    notionalUsd: 100,
    liquidity: "maker",
    fees: { binance: { maker: 0, taker: 10 }, bybit: { maker: 0, taker: 20 } },
  };
  const books = [buy, sell];
  const m = matrix(books, options);
  assert.equal(m.binance.binance, null);
  assert.equal(m.binance.bybit, 2000);
  assert.ok(m.bybit.binance < 0);
  assert.equal(scanBooks(books, { ...options, minNetBps: 2001 }).edges.length, 0);
  const perp = { ...sell, market: "perp" };
  assert.equal(scanBooks([...books, perp], { ...options, mode: "spot-perp" }).edges.length, 1);
  assert.equal(scanBooks([buy, perp], { ...options, mode: "perp" }).edges.length, 0);
  assert.equal(scanBooks([buy, { ...sell, symbol: "ETH/USDT" }], options).edges.length, 0);
});
test("unusable books excluded with reasons", () => {
  const bad = { ...buy, time: time - 30000, bids: [[101, 1]] };
  assert.deepEqual(bookIssues(bad, time), ["stale", "crossed"]);
  assert.equal(matrix([bad, sell], { notionalUsd: 100 }).binance.bybit, null);
  assert.equal(
    scanBooks([{ ...buy, asks: [[NaN, 1]] }, sell], { notionalUsd: 100 }).issues[0].reason,
    "invalid",
  );
  assert.throws(() => scanBooks([buy], { notionalUsd: 0 }));
});
test("CSV escapes formulas, quotes and delimiters and keeps numeric negatives", () => {
  for (const s of ["=SUM(A1)", "+3", "-1", " @foo", "\tx", "\rx", "\ncmd"])
    assert.ok(csv([{ col: s }]).includes(`"'${s}"`));
  assert.equal(csv([{ a: 'x,"y"', b: -2 }]), '"a","b"\n"x,""y""",-2');
});
test("builder allowance remains additional to a custom Hyperliquid fee", () => {
  const options = {
    notionalUsd: 100,
    minNetBps: 1988,
    fees: { hyperliquid: { maker: 0, taker: 0 }, binance: { maker: 0, taker: 0 } },
  };
  const {
    edges: [edge],
  } = scanBooks([buy, { ...sell, exchange: "hyperliquid" }], options);
  assert.equal(edge.feesUsd, 0.12);
  assert.equal(edge.netBps, 1988);
});
