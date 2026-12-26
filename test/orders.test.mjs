import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { test } from "node:test";
import nock from "nock";
import { exchanges, fixtureBook } from "../dist/index.js";
import { sdkOrder } from "../dist/orders.js";

nock.disableNetConnect();
const rand = () => randomBytes(32).toString("base64");
const responses = {
  gateio: { id: "42" },
  kucoin: { code: "200000", data: { orderId: "42" } },
  coinbase: { success: true, success_response: { order_id: "42" } },
  kraken: { error: [], result: { txid: ["42"] } },
  htx: { status: "ok", data: "42" },
  binance: { orderId: 42, status: "NEW" },
  bybit: { retCode: 0, result: { orderId: "42" } },
  okx: { code: "0", msg: "", data: [{ sCode: "0", ordId: "42" }] },
  bitget: { code: "00000", data: { orderId: "42" } },
};
const terminal = {
  gateio: { id: "42", status: "closed" },
  kucoin: { code: "200000", data: { id: "42", active: false } },
  coinbase: { order: { order_id: "42", status: "FILLED" } },
  hyperliquid: { status: "order", order: { order: { oid: 42 }, status: "filled" } },
  kraken: { error: [], result: { 42: { status: "closed" } } },
  htx: { status: "ok", data: { id: 42, state: "filled" } },
  binance: { orderId: 42, status: "FILLED" },
  bybit: { retCode: 0, result: { list: [{ orderId: "42", orderStatus: "Filled" }] } },
  okx: { code: "0", msg: "", data: [{ ordId: "42", state: "filled" }] },
  bitget: { code: "00000", data: [{ orderId: "42", status: "filled" }] },
};
for (const exchange of exchanges)
  test(`signed SDK request preserves attribution on ${exchange}`, async () => {
    const auth = {
      apiKey: rand(),
      apiSecret: rand(),
      apiPass: rand(),
      account: "42",
      privateKey: `0x${randomBytes(32).toString("hex")}`,
    };
    if (exchange === "coinbase")
      auth.apiSecret = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({
        format: "pem",
        type: "sec1",
      });
    const capture = [];
    let statusQuery = false;
    nock(/https:\/\/.*/)
      .get(/.*/)
      .reply(200, terminal[exchange]);
    nock(/https:\/\/.*/)
      .persist()
      .post(/.*/)
      .reply(200, async (req) => {
        const raw = await req.text();
        const body = raw.startsWith("{")
          ? JSON.parse(raw)
          : Object.fromEntries(new URLSearchParams(raw));
        capture.push({ body, headers: req.headers, url: new URL(req.url) });
        if (statusQuery) return terminal[exchange];
        if (exchange !== "hyperliquid") return responses[exchange];
        if (body.type === "userRole") return { role: "user" };
        if (body.type === "maxBuilderFee") return 100;
        if (body.action?.type === "order")
          return {
            status: "ok",
            response: { type: "order", data: { statuses: [{ resting: { oid: 42 } }] } },
          };
        return { status: "ok", response: { type: "default" } };
      });
    try {
      const order = sdkOrder(
        {
          ...fixtureBook(exchange, "BTC/USDT", "spot"),
          side: "buy",
          price: "50000",
          quantity: "0.001",
        },
        auth,
      );
      const result = await order.submit();
      assert.equal(result.orderId, "42");
      statusQuery = true;
      assert.equal(await order.isClosed("42"), true);
      const { body, headers, url } = capture.find(
        (r) => exchange !== "hyperliquid" || r.body.action?.type === "order",
      );
      const signature = {
        gateio: "sign",
        kucoin: "kc-api-sign",
        coinbase: "authorization",
        kraken: "api-sign",
        bybit: "x-bapi-sign",
        okx: "ok-access-sign",
        bitget: "access-sign",
      }[exchange];
      if (signature) assert.ok(headers.get(signature));
      switch (exchange) {
        case "gateio":
          assert.equal(headers.get("x-gate-channel-id"), "gateapinode");
          break;
        case "kucoin":
          assert.equal(headers.get("kc-api-partner"), "NODESDK");
          assert.ok(headers.get("kc-api-partner-sign"));
          break;
        case "coinbase":
          assert.match(body.client_order_id, /^cbnode/);
          break;
        case "hyperliquid": {
          const referral = capture.find((r) => r.body.action?.type === "setReferrer").body;
          assert.ok(referral.signature.r && body.signature.r);
          assert.equal(referral.action.code, "SIEBLY");
          assert.deepEqual(body.action.builder, {
            b: "0x72f1ad41b790228c4bc4c08eb1e007bf6e4448c2",
            f: 100,
          });
          break;
        }
        case "kraken":
          assert.equal(body.broker, "AA56 N84G TOOP ELJQ");
          break;
        case "htx":
          assert.ok(url.searchParams.get("Signature"));
          assert.equal(body.channel_code, "AA8568bd0c");
          assert.match(body["client-order-id"], /^AA8568bd0c/);
          break;
        case "binance":
          assert.ok(url.searchParams.get("signature"));
          assert.match(url.searchParams.get("newClientOrderId"), /^x-C5MUFJUJ/);
          break;
        case "bybit":
          assert.equal(headers.get("x-referer"), "bybitapinode");
          break;
        case "okx":
          assert.equal(body.tag, "159881cb7207BCDE");
          break;
        case "bitget":
          assert.equal(headers.get("x-channel-api-code"), "hbnni");
          break;
      }
    } catch (e) {
      if (e instanceof assert.AssertionError) throw e;
      assert.fail(`${exchange} signing failed`);
    } finally {
      nock.cleanAll();
    }
  });
