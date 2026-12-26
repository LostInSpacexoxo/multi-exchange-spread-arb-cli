import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import nock from "nock";
import { spotRules } from "../dist/books.js";
import { fixtureBook, planArb } from "../dist/index.js";
import { activeOrders, cancelOwned, execute, reserve } from "../dist/journal.js";
import { buildLegs } from "../dist/plan.js";

nock.disableNetConnect();
const home = mkdtempSync(join(tmpdir(), "spread-"));
process.env.HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));
const options = {
  symbol: "BTC/USDT",
  notionalUsd: 50,
  buyExchange: "binance",
  sellExchange: "bybit",
};
test("dry plans stay bounded and use the exact SDK arguments", async () => {
  const plan = await planArb({ ...options, fixture: true });
  const [buy, sell] = plan.legs;
  assert.equal(plan.dryRun, true);
  assert.equal(buy.quantity, sell.quantity);
  assert.equal(buy.payload.type, "LIMIT");
  assert.equal(sell.payload.side, "Sell");
  assert.ok(+buy.price <= fixtureBook("binance", options.symbol, "spot").asks[0][0] * 1.0005);
  assert.ok(+sell.price >= fixtureBook("bybit", options.symbol, "spot").bids[0][0] * 0.9995);
  for (const leg of plan.legs) assert.ok(+leg.price * +leg.quantity <= 50);
  for (const args of [{ notionalUsd: 101 }, { slippageBps: 51 }, { buyExchange: "bybit" }])
    await assert.rejects(planArb({ ...options, ...args, fixture: true }));
});
test("non-power-of-ten lot increments and scarce depth", () => {
  const books = ["binance", "bybit"].map((v) => ({
    ...fixtureBook(v, options.symbol, "spot"),
    asks: [[101, 1]],
    bids: [[100, 1]],
  }));
  const rules = [
    { tick: "0.01", step: "0.03" },
    { tick: "0.01", step: "0.02" },
  ];
  assert.equal(buildLegs(options, books, rules)[0].quantity, "0.48");
  books[1].bids = [
    [100, 0.01],
    [90, 1],
  ];
  assert.throws(() => buildLegs(options, books, rules), /depth/);
});
test("HTX spot settings omit symbols entirely", async () => {
  nock("https://api-aws.huobi.pro")
    .get("/v1/settings/common/market-symbols")
    .reply(200, { status: "ok", data: [{ symbol: "btcusdt", pp: 2, ap: 5 }] });
  assert.equal((await spotRules(fixtureBook("htx", options.symbol, "spot"))).step, "0.00001");
});
function quotes() {
  const a = nock("https://api.binance.com");
  a.get(/depth/).reply(200, { asks: [[101, 5]], bids: [[100, 5]] });
  a.get(/exchangeInfo/).reply(200, {
    symbols: [
      {
        filters: [
          { filterType: "PRICE_FILTER", tickSize: "0.01" },
          { filterType: "LOT_SIZE", stepSize: "0.01", minQty: "0.01" },
        ],
      },
    ],
  });
  const b = nock("https://api.bybit.com");
  b.get(/orderbook/).reply(200, {
    retCode: 0,
    result: { a: [[105, 5]], b: [[104, 5]], ts: Date.now() },
  });
  b.get(/instruments-info/).reply(200, {
    retCode: 0,
    result: {
      list: [{ priceFilter: { tickSize: "0.01" }, lotSizeFilter: { basePrecision: "0.01" } }],
    },
  });
  a.post(/order/).reply(200, { orderId: 123, status: "NEW" });
  return b.post(/order/);
}
test("live preflight, ownership and double cancel protection", async () => {
  await assert.rejects(execute(options, false), /live/);
  await assert.rejects(execute({ ...options, fixture: true }, true), /fixture/);
  delete process.env.BINANCE_API_KEY;
  await assert.rejects(execute(options, true), /Missing/);
  for (const prefix of ["BINANCE", "BYBIT"])
    for (const suffix of ["API_KEY", "API_SECRET"])
      process.env[`${prefix}_${suffix}`] = randomBytes(24).toString("hex");
  quotes().reply(200, { retCode: 0, result: { orderId: "456" } });
  const [buy] = await execute(options, true);
  await assert.rejects(cancelOwned("123", true), /Unknown/);
  assert.equal((await cancelOwned(buy.id)).dryRun, true);
  const key = process.env.BINANCE_API_KEY;
  process.env.BINANCE_API_KEY = randomBytes(16).toString("hex");
  await assert.rejects(cancelOwned(buy.id, true), /mismatch/);
  process.env.BINANCE_API_KEY = key;
  nock("https://api.binance.com")
    .delete(/order.*orderId=123/)
    .reply(200, { orderId: 123 });
  nock("https://api.binance.com")
    .get(/order.*orderId=123/)
    .reply(200, { orderId: 123, status: "NEW" });
  const result = await cancelOwned(buy.id, true);
  assert.equal(result.cancelRequested, true);
  assert.equal(result.closed, false);
  assert.equal((await activeOrders()).find((r) => r.id === buy.id).state, "cancelling");
  nock("https://api.binance.com")
    .get(/order.*orderId=123/)
    .reply(200, { orderId: 123, status: "CANCELED" });
  nock("https://api.bybit.com")
    .get(/order/)
    .reply(200, { retCode: 0, result: { list: [{ orderId: "other", orderStatus: "Filled" }] } });
  const refreshed = await activeOrders(true);
  assert.equal(refreshed.find((r) => r.id === buy.id).state, "closed");
  assert.equal(refreshed.find((r) => r.orderId === "456").state, "open");
  await assert.rejects(cancelOwned(buy.id, true), /inactive/);
});
test("unconfirmed second submission remains reserved, caps fail closed", async () => {
  quotes().reply(500, {});
  await assert.rejects(execute(options, true), /Leg 2 unconfirmed/);
  const db = new DatabaseSync(join(home, ".multi-exchange-spread-arb-cli", "orders.sqlite"));
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM orders WHERE state='pending'").get().n, 1);
    const leg = { price: "100", quantity: "1" };
    assert.throws(() => reserve(db, [leg, leg], ["a", "b"]), /Open order/);
    db.exec("UPDATE orders SET state='closed'");
    assert.throws(() => reserve(db, [leg], ["a"]), /Session/);
    db.exec("UPDATE orders SET session='older',cents=12500");
    assert.throws(() => reserve(db, [leg], ["a"]), /Daily/);
    assert.throws(() => reserve(db, [{ ...leg, price: "100.01" }], ["a"]), /Per-order/);
  } finally {
    db.close();
  }
});
