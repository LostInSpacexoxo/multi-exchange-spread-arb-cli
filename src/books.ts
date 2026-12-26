import { SpotClient as Htx, FuturesClient as HtxFutures } from "@siebly/htx-api";
import { RestClient as Hyperliquid } from "@siebly/hyperliquid-api";
import { SpotClient as Kraken, DerivativesClient as KrakenFutures } from "@siebly/kraken-api";
import { MainClient as Binance, USDMClient as BinanceFutures } from "binance";
import { RestClientV2 as Bitget } from "bitget-api";
import { RestClientV5 as Bybit } from "bybit-api";
import { CBAdvancedTradeClient as Coinbase } from "coinbase-api";
import { RestClient as Gate } from "gateio-api";
import { SpotClient as Kucoin, FuturesClient as KucoinFutures } from "kucoin-api";
import { RestClient as Okx } from "okx-api";
import {
  type Book,
  type Exchange,
  exchanges,
  type Issue,
  type Level,
  type Market,
  positive,
  type ScanOptions,
  scanBooks,
  validate,
} from "./engine.js";
import { InputError } from "./errors.js";

export const transport = { timeout: 8000, maxRedirects: 0 };
export function checkSymbol(symbol: string) {
  if (!/^[A-Z0-9]{1,16}\/(?:USD|USDC|USDT)$/.test(symbol))
    throw new InputError("Use BASE/USDT, BASE/USDC or BASE/USD");
}
// Only map known wrapped spot aliases. Guessing by prefix could select a different token.
function hyperSpotBase(base: string) {
  return ["BTC", "ETH", "SOL"].includes(base) ? `U${base}` : base;
}
function instrumentFor(exchange: Exchange, symbol: string, market: Market) {
  const [base, quote] = symbol.split("/");
  const btc = base === "BTC" ? "XBT" : base;
  const perp = market === "perp";
  switch (exchange) {
    case "gateio":
      return symbol.replace("/", "_");
    case "kucoin":
      return perp ? `${btc + quote}M` : symbol.replace("/", "-");
    case "coinbase":
      return base + (perp ? "-PERP-INTX" : "-USD");
    case "hyperliquid":
      return perp ? base : `${hyperSpotBase(base)}/USDC`;
    case "kraken":
      return perp ? `PF_${btc}USD` : btc + quote;
    case "htx":
      return perp ? symbol.replace("/", "-") : (base + quote).toLowerCase();
    case "okx":
      return symbol.replace("/", "-") + (perp ? "-SWAP" : "");
    default:
      return base + quote;
  }
}
type Rows = { asks: readonly (readonly unknown[])[]; bids: readonly (readonly unknown[])[] };
function millis(value: number) {
  if (value > 1e17) return value / 1e6;
  if (value > 1e14) return value / 1e3;
  return value < 1e11 ? value * 1000 : value;
}
export async function fetchBook(exchange: Exchange, symbol: string, market: Market): Promise<Book> {
  checkSymbol(symbol);
  const instrument = instrumentFor(exchange, symbol, market);
  const spot = market === "spot";
  const [base, quote] = symbol.split("/");
  const start = Date.now();
  const pack = (rows: Rows, time = start, multiplier = 1): Book => {
    const levels = (side: Rows["asks"]) =>
      side.map(([p, q]): Level => [Number(p), Number(q) * positive(multiplier)]);
    return {
      exchange,
      symbol,
      instrument,
      market,
      time: millis(Number(time)),
      bids: levels(rows.bids),
      asks: levels(rows.asks),
    };
  };
  const request = { symbol: instrument };
  switch (exchange) {
    case "gateio": {
      const c = new Gate({}, transport);
      if (spot) {
        const r = await c.getSpotOrderBook({ currency_pair: instrument, limit: 100 });
        return pack(r, r.update);
      }
      const args = { settle: "usdt", contract: instrument } as const;
      const [r, meta] = await Promise.all([
        c.getFuturesOrderBook({ ...args, limit: 100 }),
        c.getFuturesContract(args),
      ]);
      if (meta.type === "inverse") throw new InputError("Unsupported contract");
      const levels = (side: typeof r.asks) => side.map(({ p, s }) => [p, s]);
      return pack(
        { bids: levels(r.bids), asks: levels(r.asks) },
        r.update,
        Number(meta.quanto_multiplier),
      );
    }
    case "kucoin": {
      if (spot) {
        const { data } = await new Kucoin({}, transport).getOrderBookLevel100(request);
        return pack(data, data.time);
      }
      const c = new KucoinFutures({}, transport);
      const [{ data }, meta] = await Promise.all([
        c.getPartOrderBookLevel2Depth100(request),
        c.getSymbol(request),
      ]);
      if (meta.data.isInverse) throw new InputError("Unsupported contract");
      return pack(data, data.ts, Number(meta.data.multiplier));
    }
    case "coinbase": {
      const { pricebook: r } = await new Coinbase({}, transport).getPublicProductBook({
        product_id: instrument,
        limit: 100,
      });
      const rows = (side: typeof r.asks) => side.map((v) => [v.price, v.size]);
      return pack({ asks: rows(r.asks), bids: rows(r.bids) }, Date.parse(r.time));
    }
    case "hyperliquid": {
      const c = new Hyperliquid({}, transport);
      let coin = base,
        assetId: number | undefined,
        sizeDecimals: number | undefined;
      if (spot) {
        const { tokens, universe } = await c.getSpotMetadata();
        const token = tokens.find((t) => t.name === hyperSpotBase(base));
        const usdc = tokens.find((t) => t.name === "USDC");
        const pair = universe.find(
          (p) => p.tokens[0] === token?.index && p.tokens[1] === usdc?.index,
        );
        if (!pair || !token) throw new InputError("Missing USDC market");
        coin = pair.name;
        assetId = 10000 + pair.index;
        sizeDecimals = token.szDecimals;
      }
      const r = await c.getOrderBook({ coin });
      const rows = (side: (typeof r.levels)[0]) => side.map((v) => [v.px, v.sz]);
      return {
        ...pack({ bids: rows(r.levels[0]), asks: rows(r.levels[1]) }, r.time),
        instrument: coin,
        assetId,
        sizeDecimals,
      };
    }
    case "kraken": {
      if (spot) {
        const r = await new Kraken({}, transport).getOrderBook({ pair: instrument, count: 100 });
        return pack(Object.values(r.result)[0]);
      }
      const r = await new KrakenFutures({}, transport).getOrderbook(request);
      return pack(r.orderBook, Date.parse(r.serverTime));
    }
    case "htx": {
      if (spot) {
        const { tick } = await new Htx({}, transport).getMarketDepth({ ...request, type: "step0" });
        return pack(tick, tick.ts);
      }
      const c = new HtxFutures({}, transport);
      const args = { contract_code: instrument };
      const [{ tick }, meta] = await Promise.all([
        c.getLinearSwapMarketDepth({ ...args, type: "step0" }),
        c.getLinearSwapContractInfo(args),
      ]);
      return pack(
        tick,
        tick.ts,
        Number(meta.data.find((m) => m.contract_code === instrument)?.contract_size),
      );
    }
    case "binance": {
      if (spot)
        return pack(await new Binance({}, transport).getOrderBook({ ...request, limit: 100 }));
      const r = await new BinanceFutures({}, transport).getOrderBook({ ...request, limit: 100 });
      return pack(r, r.T);
    }
    case "bybit": {
      const { result: r } = await new Bybit({}, transport).getOrderbook({
        ...request,
        category: spot ? "spot" : "linear",
        limit: 50,
      });
      return pack({ asks: r.a, bids: r.b }, Number(r.ts));
    }
    case "okx": {
      const c = new Okx({}, transport);
      const [r] = await c.getOrderBook({ instId: instrument, sz: "100" });
      if (spot) return pack(r, Number(r.ts));
      const [meta] = await c.getInstruments({ instId: instrument, instType: "SWAP" });
      if (meta.ctValCcy !== base || meta.ctType !== "linear")
        throw new InputError("Unsupported contract");
      return pack(r, Number(r.ts), Number(meta.ctVal) * Number(meta.ctMult || 1));
    }
    case "bitget": {
      const c = new Bitget({}, transport);
      const { data } = spot
        ? await c.getSpotOrderBookDepth({ ...request, type: "step0", limit: "100" })
        : await c.getFuturesMergeDepth({
            ...request,
            productType: quote === "USDC" ? "USDC-FUTURES" : "USDT-FUTURES",
            precision: "scale0",
            limit: "50",
          });
      return pack(data, Number(data.ts));
    }
  }
}

export function fixtureBook(exchange: Exchange, symbol: string, market: Market): Book {
  checkSymbol(symbol);
  const mid =
    (symbol.startsWith("BTC/") ? 50000 : symbol.startsWith("ETH/") ? 2500 : 100) *
    (1 + exchanges.indexOf(exchange) * 0.0008 + (market === "spot" ? 0 : 0.003));
  const side = (sign: number) =>
    [1, 2, 4, 8].map(
      (step, i): Level => [
        Number((mid * (1 + (sign * step) / 10000)).toFixed(4)),
        ((i + 1) * 2000) / mid,
      ],
    );
  return {
    exchange,
    symbol,
    market,
    instrument: instrumentFor(exchange, symbol, market),
    time: Date.now(),
    asks: side(1),
    bids: side(-1),
    ...(exchange === "hyperliquid" && market === "spot" ? { assetId: 10123, sizeDecimals: 5 } : {}),
  };
}
export interface ScanRequest extends ScanOptions {
  symbols: string[];
  exchanges?: Exchange[];
  fixture?: boolean;
}
export async function scan(options: ScanRequest) {
  validate(options);
  const venues = options.exchanges ?? exchanges;
  if (!venues.length || !options.symbols.length || venues.some((v) => !exchanges.includes(v)))
    throw new InputError("Invalid venue or symbol list");
  options.symbols.forEach(checkSymbol);
  const markets: Market[] =
    options.mode === "spot" || options.mode === "perp" ? [options.mode] : ["spot", "perp"];
  const books: Book[] = [],
    failures: Issue[] = [];
  const load = options.fixture ? fixtureBook : fetchBook;
  for (const symbol of new Set(options.symbols)) {
    const snapshots = await Promise.all(
      Array.from(new Set(venues)).flatMap((exchange) =>
        markets.map(async (market) => {
          try {
            return await load(exchange, symbol, market);
          } catch {
            failures.push({ exchange, symbol, market, reason: "book unavailable" });
          }
        }),
      ),
    );
    for (const book of snapshots) if (book) books.push(book);
  }
  const { edges, issues } = scanBooks(books, options);
  return { edges, issues: [...failures, ...issues], books };
}

export interface TradingRules {
  tick: string;
  step: string;
  minBase?: string;
  minQuote?: string;
}
function increment(precision: unknown) {
  const n = Number(precision);
  if (!Number.isInteger(n) || n < 0 || n > 18) throw new InputError("Invalid precision");
  return n === 0 ? "1" : `0.${"0".repeat(n - 1)}1`;
}
export async function spotRules(book: Book): Promise<TradingRules> {
  const symbol = book.instrument;
  switch (book.exchange) {
    case "gateio": {
      const r = await new Gate({}, transport).getSpotCurrencyPair({ currency_pair: symbol });
      return {
        tick: increment(r.precision),
        step: increment(r.amount_precision),
        minBase: r.min_base_amount,
        minQuote: r.min_quote_amount,
      };
    }
    case "kucoin": {
      const { data: r } = await new Kucoin({}, transport).getSymbol({ symbol });
      return {
        tick: r.priceIncrement,
        step: r.baseIncrement,
        minBase: r.baseMinSize,
        minQuote: r.minFunds,
      };
    }
    case "coinbase": {
      const r = await new Coinbase({}, transport).getPublicProduct({ product_id: symbol });
      return {
        tick: r.price_increment,
        step: r.base_increment,
        minBase: r.base_min_size,
        minQuote: r.quote_min_size,
      };
    }
    case "hyperliquid": {
      // Integer prices are always allowed. Fractional prices have five significant figures.
      const digits = Math.floor(Math.log10(Math.max(book.asks[0][0], book.bids[0][0]) * 1.005)) + 1;
      return {
        tick: increment(Math.max(0, Math.min(5 - digits, 8 - Number(book.sizeDecimals)))),
        step: increment(book.sizeDecimals),
        minQuote: "10",
      };
    }
    case "kraken": {
      const r = Object.values(
        (await new Kraken({}, transport).getAssetPairs({ pair: symbol })).result,
      )[0];
      return {
        tick: r.tick_size || increment(r.pair_decimals),
        step: increment(r.lot_decimals),
        minBase: r.ordermin,
        minQuote: r.costmin,
      };
    }
    case "htx": {
      const { data } = await new Htx({}, transport).getMarketSymbolsSettings();
      const r = data.find((m) => m.symbol === symbol);
      if (!r) throw new InputError("Unknown HTX market");
      return { tick: increment(r.pp), step: increment(r.ap), minQuote: String(r.minov ?? 0) };
    }
    case "binance": {
      const [r] = (await new Binance({}, transport).getExchangeInfo({ symbol })).symbols;
      const price = r.filters.find((f) => f.filterType === "PRICE_FILTER");
      const lot = r.filters.find((f) => f.filterType === "LOT_SIZE");
      const min = r.filters.find(
        (f) => f.filterType === "NOTIONAL" || f.filterType === "MIN_NOTIONAL",
      );
      if (!price || !lot) throw new InputError("Missing filters");
      return {
        tick: String(price.tickSize),
        step: String(lot.stepSize),
        minBase: String(lot.minQty),
        minQuote: String(min?.minNotional ?? 0),
      };
    }
    case "bybit": {
      const [r] = (await new Bybit({}, transport).getInstrumentsInfo({ category: "spot", symbol }))
        .result.list;
      return {
        tick: r.priceFilter.tickSize,
        step: r.lotSizeFilter.basePrecision,
        minBase: r.lotSizeFilter.minOrderQty,
        minQuote: r.lotSizeFilter.minOrderAmt,
      };
    }
    case "okx": {
      const [r] = await new Okx({}, transport).getInstruments({ instType: "SPOT", instId: symbol });
      return { tick: r.tickSz, step: r.lotSz, minBase: r.minSz };
    }
    case "bitget": {
      const [r] = (await new Bitget({}, transport).getSpotSymbolInfo({ symbol })).data;
      return {
        tick: increment(r.pricePrecision),
        step: increment(r.quantityPrecision),
        minQuote: r.minTradeUSDT,
      };
    }
  }
}
