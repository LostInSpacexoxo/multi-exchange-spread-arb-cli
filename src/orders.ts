import { randomUUID } from "node:crypto";
import { SpotClient as Htx } from "@siebly/htx-api";
import { RestClient as Hyperliquid } from "@siebly/hyperliquid-api";
import { SpotClient as Kraken } from "@siebly/kraken-api";
import { MainClient as Binance } from "binance";
import { RestClientV2 as Bitget } from "bitget-api";
import { RestClientV5 as Bybit } from "bybit-api";
import { CBAdvancedTradeClient as Coinbase } from "coinbase-api";
import { RestClient as Gate } from "gateio-api";
import { SpotClient as Kucoin } from "kucoin-api";
import { RestClient as Okx } from "okx-api";
import { transport } from "./books.js";
import type { Exchange } from "./engine.js";
import { InputError } from "./errors.js";

export interface Leg {
  exchange: Exchange;
  instrument: string;
  assetId?: number;
  side: "buy" | "sell";
  price: string;
  quantity: string;
}
export function credentials(exchange: Exchange) {
  const read = (suffix: string) => {
    const name = `${exchange.toUpperCase()}_${suffix}`;
    const value = process.env[name];
    if (!value?.trim()) throw new InputError(`Missing ${name}`);
    return value;
  };
  if (exchange === "hyperliquid") return { privateKey: read("PRIVATE_KEY") };
  return {
    apiKey: read("API_KEY"),
    apiSecret: read("API_SECRET"),
    apiPass: ["okx", "bitget", "kucoin"].includes(exchange) ? read("PASSPHRASE") : undefined,
    account: exchange === "htx" ? read("ACCOUNT_ID") : undefined,
  };
}
type Auth = ReturnType<typeof credentials>;
function signed<T>(value: T | undefined): T {
  if (value === undefined) throw new InputError("Live credentials required");
  return value;
}
function accepted(value: unknown, closed = false) {
  if (
    (typeof value !== "string" && !(typeof value === "number" && Number.isSafeInteger(value))) ||
    !/^[-\w]{1,128}$/.test(String(value))
  )
    throw new InputError("Missing order acknowledgement");
  return { orderId: String(value), closed };
}
export interface Order {
  method: string;
  payload: object;
  submit: () => Promise<ReturnType<typeof accepted>>;
  cancel: (orderId: string) => Promise<boolean>;
}
// Only the guarded journal invokes these closures. Previews never construct an authenticated client.
export function sdkOrder(leg: Leg, auth?: Auth): Order {
  const { instrument: symbol, quantity: size, side, price } = leg;
  const upper = side === "buy" ? "BUY" : "SELL";
  const keys = { apiKey: auth?.apiKey, apiSecret: auth?.apiSecret };
  switch (leg.exchange) {
    case "gateio": {
      const c = auth && new Gate(keys, transport);
      const payload = {
        currency_pair: symbol,
        side,
        amount: size,
        type: "limit",
        account: "spot",
        price,
        time_in_force: "gtc",
      } as const;
      return {
        method: "submitSpotOrder",
        payload,
        submit: async () => {
          const r = await signed(c).submitSpotOrder(payload);
          return accepted(r.id, r.status === "closed");
        },
        cancel: async (id) =>
          (await signed(c).cancelSpotOrder({ order_id: id, currency_pair: symbol })).id === id,
      };
    }
    case "kucoin": {
      const c = auth && new Kucoin({ ...keys, apiPassphrase: auth.apiPass }, transport);
      const payload = {
        symbol,
        side,
        size,
        price,
        type: "limit",
        timeInForce: "GTC",
        clientOid: randomUUID(),
      } as const;
      return {
        method: "submitHFOrder",
        payload,
        submit: async () => accepted((await signed(c).submitHFOrder(payload)).data.orderId),
        cancel: async (orderId) =>
          (await signed(c).cancelHFOrder({ orderId, symbol })).data.orderId === orderId,
      };
    }
    case "coinbase": {
      const c =
        auth &&
        new Coinbase(
          {
            cdpApiKey: {
              name: signed(auth.apiKey),
              privateKey: signed(auth.apiSecret).replaceAll("\\n", "\n"),
            },
          },
          transport,
        );
      const payload = {
        product_id: symbol,
        side: upper,
        order_configuration: {
          limit_limit_gtc: { base_size: size, limit_price: price, post_only: false },
        },
      } as const;
      return {
        method: "submitOrder",
        payload,
        submit: async () => {
          const r = await signed(c).submitOrder(payload);
          return accepted(r.success ? r.success_response?.order_id : undefined);
        },
        cancel: async (id) => {
          const [r] = (await signed(c).cancelOrders({ order_ids: [id] })).results;
          return r.success && r.order_id === id;
        },
      };
    }
    case "hyperliquid": {
      if (!Number.isSafeInteger(leg.assetId) || Number(leg.assetId) < 10000)
        throw new InputError("Invalid spot asset");
      const a = Number(leg.assetId);
      const c = auth && new Hyperliquid({ privateKey: auth.privateKey }, transport);
      const payload = {
        orders: [
          {
            a,
            b: side === "buy",
            p: price,
            s: size,
            r: false,
            t: { limit: { tif: "Gtc" as const } },
          },
        ],
      };
      return {
        method: "submitOrder",
        payload,
        submit: async () => {
          const r = await signed(c).submitOrder(payload);
          if (r.status !== "ok") throw new InputError("Order rejected");
          const status = r.response.data.statuses[0];
          if ("error" in status) throw new InputError("Order rejected");
          return "filled" in status
            ? accepted(status.filled.oid, true)
            : accepted(status.resting.oid);
        },
        cancel: async (id) => {
          const r = await signed(c).cancelOrders({ cancels: [{ a, o: Number(id) }] });
          return r.status === "ok" && r.response.data.statuses[0] === "success";
        },
      };
    }
    case "kraken": {
      const c = auth && new Kraken(keys, transport);
      const payload = {
        pair: symbol,
        type: side,
        ordertype: "limit",
        volume: size,
        price,
      } as const;
      return {
        method: "submitOrder",
        payload,
        submit: async () => accepted((await signed(c).submitOrder(payload)).result.txid?.[0]),
        cancel: async (txid) => (await signed(c).cancelOrder({ txid })).result.count === 1,
      };
    }
    case "htx": {
      const c = auth && new Htx(keys, transport);
      const payload = {
        "account-id": auth?.account ?? "<HTX_ACCOUNT_ID>",
        symbol,
        type: `${side}-limit`,
        amount: size,
        price,
      } as const;
      return {
        method: "submitOrder",
        payload,
        submit: async () => accepted((await signed(c).submitOrder(payload)).data),
        cancel: async (orderId) => (await signed(c).cancelOrderById({ orderId })).data === orderId,
      };
    }
    case "binance": {
      const c =
        auth && new Binance({ api_key: auth.apiKey, api_secret: auth.apiSecret }, transport);
      const payload = {
        symbol,
        side: upper,
        type: "LIMIT",
        timeInForce: "GTC",
        quantity: size,
        price,
        newOrderRespType: "RESULT",
      } as const;
      return {
        method: "submitNewOrder",
        payload,
        submit: async () => {
          const r = await signed(c).submitNewOrder(payload);
          return accepted(r.orderId, r.status === "FILLED");
        },
        cancel: async (orderId) =>
          String((await signed(c).cancelOrder({ symbol, orderId })).orderId) === orderId,
      };
    }
    case "bybit": {
      const c = auth && new Bybit({ key: auth.apiKey, secret: auth.apiSecret }, transport);
      const payload = {
        category: "spot",
        symbol,
        side: side === "buy" ? "Buy" : "Sell",
        orderType: "Limit",
        qty: size,
        price,
        timeInForce: "GTC",
      } as const;
      return {
        method: "submitOrder",
        payload,
        submit: async () => {
          const r = await signed(c).submitOrder(payload);
          return accepted(r.retCode === 0 ? r.result.orderId : undefined);
        },
        cancel: async (orderId) => {
          const r = await signed(c).cancelOrder({ category: "spot", symbol, orderId });
          return r.retCode === 0 && r.result.orderId === orderId;
        },
      };
    }
    case "okx": {
      const c = auth && new Okx({ ...keys, apiPass: auth.apiPass }, transport);
      const payload = {
        instId: symbol,
        tdMode: "cash",
        side,
        ordType: "limit",
        sz: size,
        px: price,
      } as const;
      return {
        method: "submitOrder",
        payload,
        submit: async () => {
          const [r] = await signed(c).submitOrder(payload);
          return accepted(r.sCode === "0" ? r.ordId : undefined);
        },
        cancel: async (ordId) => {
          const [r] = await signed(c).cancelOrder({ instId: symbol, ordId });
          return r.sCode === "0" && r.ordId === ordId;
        },
      };
    }
    case "bitget": {
      const c = auth && new Bitget({ ...keys, apiPass: auth.apiPass }, transport);
      const payload = { symbol, side, orderType: "limit", force: "gtc", price, size } as const;
      return {
        method: "spotSubmitOrder",
        payload,
        submit: async () => accepted((await signed(c).spotSubmitOrder(payload)).data.orderId),
        cancel: async (orderId) =>
          (await signed(c).spotCancelOrder({ symbol, orderId })).data.orderId === orderId,
      };
    }
  }
}
