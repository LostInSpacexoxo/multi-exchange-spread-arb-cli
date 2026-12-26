import assert from "node:assert/strict";
import { test } from "node:test";
import nock from "nock";
import { exchanges, scan } from "../dist/index.js";

nock.disableNetConnect();
const options = { symbols: ["BTC/USDT"], notionalUsd: 100 };
test("all ten SDKs parse spot and perpetual depth with base quantities and exchange timestamps", async () => {
  const now = Date.now(),
    iso = new Date(now).toISOString();
  const rows = { asks: [["100", "5"]], bids: [["99", "5"]], ts: now };
  const reply = (host, result, n = 1) =>
    nock(`https://${host}`).get(/.*/).times(n).reply(200, result);
  reply("api.gateio.ws", { ...rows, update: now });
  reply("api.gateio.ws", {
    asks: [{ p: "100", s: 50 }],
    bids: [{ p: "99", s: 50 }],
    update: now / 1000,
  });
  reply("api.gateio.ws", { quanto_multiplier: "0.1" });
  reply("api.kucoin.com", { code: "200000", data: { ...rows, time: now } });
  reply("api-futures.kucoin.com", {
    code: "200000",
    data: { asks: [[100, 500]], bids: [[99, 500]], ts: now * 1e6 },
  });
  reply("api-futures.kucoin.com", { code: "200000", data: { multiplier: 0.01 } });
  nock("https://api.coinbase.com")
    .get(/brokerage\/market\/product_book/)
    .times(2)
    .reply(200, {
      pricebook: {
        time: iso,
        asks: [{ price: "100", size: "5" }],
        bids: [{ price: "99", size: "5" }],
      },
    });
  reply("api.kraken.com", { error: [], result: { XBTUSDT: rows } });
  reply("futures.kraken.com", { result: "success", serverTime: iso, orderBook: rows });
  reply("api-aws.huobi.pro", { status: "ok", tick: rows });
  reply("api.hbdm.com", {
    status: "ok",
    tick: { asks: [[100, 5000]], bids: [[99, 5000]], ts: now },
  });
  reply("api.hbdm.com", {
    status: "ok",
    data: [{ contract_code: "BTC-USDT", contract_size: 0.001 }],
  });
  reply("api.binance.com", rows);
  reply("fapi.binance.com", { ...rows, T: now });
  reply("api.bybit.com", { retCode: 0, result: { a: rows.asks, b: rows.bids, ts: now } }, 2);
  reply("www.okx.com", { code: "0", msg: "", data: [rows] });
  reply("www.okx.com", {
    code: "0",
    msg: "",
    data: [{ asks: [[100, 50]], bids: [[99, 50]], ts: now }],
  });
  reply("www.okx.com", {
    code: "0",
    msg: "",
    data: [{ ctType: "linear", ctValCcy: "BTC", ctVal: "0.1" }],
  });
  reply("api.bitget.com", { code: "00000", data: rows }, 2);
  nock("https://api.hyperliquid.xyz")
    .persist()
    .post("/info")
    .reply(200, async (req) => {
      const { type, coin } = await req.json();
      return {
        spotMeta: {
          tokens: [
            { name: "USDC", index: 0 },
            { name: "UBTC", index: 1, szDecimals: 5 },
          ],
          universe: [{ name: "@123", tokens: [1, 0], index: 123 }],
        },
        perpDexs: [null],
        allPerpMetas: [{ universe: [{ name: "BTC", szDecimals: 5 }] }],
        l2Book: { coin, time: now, levels: [[{ px: "99", sz: "5" }], [{ px: "100", sz: "5" }]] },
      }[type];
    });
  const { issues, books } = await scan(options);
  assert.deepEqual(issues, []);
  assert.equal(books.length, 20);
  for (const b of books) {
    assert.deepEqual(b.asks, [[100, 5]], b.exchange + b.market);
    assert.deepEqual(b.bids, [[99, 5]], b.exchange + b.market);
  }
  nock.cleanAll();
});
test("one SDK failure does not hide other books or expose raw errors", async () => {
  nock("https://api.binance.com").get(/.*/).replyWithError("untrusted error text");
  nock("https://api.bybit.com")
    .get(/.*/)
    .reply(200, { retCode: 0, result: { a: [[21, 5]], b: [[20, 5]], ts: Date.now() } });
  const result = await scan({ ...options, exchanges: ["binance", "bybit"], mode: "spot" });
  assert.equal(result.books.length, 1);
  assert.equal(result.issues[0].reason, "book unavailable");
  assert.equal(result.issues[0].exchange, "binance");
});
test("offline fixture rankings include the three strategies", async () => {
  const { edges, books } = await scan({ ...options, fixture: true });
  assert.equal(books.length, exchanges.length * 2);
  assert.deepEqual(new Set(edges.map((e) => e.mode)), new Set(["spot", "perp", "spot-perp"]));
  assert.ok(edges.every((e, i) => e.buy !== e.sell && (!i || edges[i - 1].netBps >= e.netBps)));
});
test("inverse contracts cannot be mistaken for linear base depth", async () => {
  nock("https://api-futures.kucoin.com")
    .get(/depth100/)
    .reply(200, {
      code: "200000",
      data: { bids: [[99, 1000]], asks: [[100, 1000]], ts: Date.now() },
    });
  nock("https://api-futures.kucoin.com")
    .get(/contracts/)
    .reply(200, { code: "200000", data: { multiplier: 1, isInverse: true } });
  const r = await scan({ ...options, symbols: ["BTC/USD"], exchanges: ["kucoin"], mode: "perp" });
  assert.equal(r.books.length, 0);
  assert.equal(r.issues[0].exchange, "kucoin");
  assert.ok(nock.isDone());
});
