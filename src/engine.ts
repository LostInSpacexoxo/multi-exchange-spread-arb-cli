import { InputError } from "./errors.js";
export const exchanges = [
  "gateio",
  "kucoin",
  "coinbase",
  "hyperliquid",
  "kraken",
  "htx",
  "binance",
  "bybit",
  "okx",
  "bitget",
] as const;
export type Exchange = (typeof exchanges)[number];
export type Market = "spot" | "perp";
export type Mode = Market | "spot-perp" | "all";
export type Level = readonly [price: number, base: number];
export interface Book {
  exchange: Exchange;
  symbol: string;
  instrument: string;
  market: Market;
  time: number;
  bids: Level[];
  asks: Level[];
  assetId?: number;
  sizeDecimals?: number;
}
export interface Issue {
  exchange: Exchange;
  symbol: string;
  market: Market;
  reason: string;
}
export interface Fees {
  maker: number;
  taker: number;
}
export interface ScanOptions {
  notionalUsd: number;
  fees?: Partial<Record<Exchange, Fees>>;
  liquidity?: keyof Fees;
  bufferBps?: number;
  mode?: Mode;
  minNetBps?: number;
  maxAgeMs?: number;
}
export function positive(n: number) {
  if (!Number.isFinite(n) || n <= 0) throw new InputError("Expected a positive finite number");
  return n;
}
export function validate(options: ScanOptions) {
  positive(options.notionalUsd);
  positive(options.maxAgeMs ?? 10000);
  if (
    !Number.isFinite(options.minNetBps ?? 0) ||
    !["spot", "perp", "spot-perp", "all"].includes(options.mode ?? "all") ||
    !["maker", "taker"].includes(options.liquidity ?? "taker")
  )
    throw new InputError("Invalid scan options");
  const rates = [options.bufferBps ?? 0];
  for (const [name, fee] of Object.entries(options.fees ?? {})) {
    if (!exchanges.includes(name as Exchange)) throw new InputError("Invalid fee exchange");
    rates.push(fee?.maker, fee?.taker);
  }
  if (rates.some((n) => !Number.isFinite(n) || n < 0 || n >= 10000))
    throw new InputError("Invalid fees or buffer in bps");
}
export function bookIssues(book: Book, now = Date.now(), maxAgeMs = 10000) {
  const issues: string[] = [];
  if (
    !Number.isFinite(book.time) ||
    [book.asks, book.bids].some(
      (levels, i) =>
        !levels.length ||
        levels.some(
          ([p, q], j) =>
            !(p > 0 && q > 0 && Number.isFinite(p * q)) ||
            (j > 0 && (i === 0 ? p <= levels[j - 1][0] : p >= levels[j - 1][0])),
        ),
    )
  )
    return ["invalid"];
  if (now - book.time > maxAgeMs || book.time > now + 1000) issues.push("stale");
  if (book.asks[0][0] <= book.bids[0][0]) issues.push("crossed");
  return issues;
}
/** Consume an ordered side in quote or base units. Insufficient depth returns null. */
export function fill(levels: readonly Level[], amount: number, unit: "quote" | "base") {
  let remaining = positive(amount),
    base = 0,
    quote = 0;
  for (const [price, size] of levels) {
    const available = unit === "quote" ? positive(price) * positive(size) : positive(size);
    const take = Math.min(remaining, available);
    const qty = unit === "quote" ? take / price : take;
    base += qty;
    quote += unit === "quote" ? take : qty * positive(price);
    remaining -= take;
    if (remaining <= amount * Number.EPSILON * 4) {
      const vwap = positive(quote / base);
      return {
        base,
        quote,
        vwap,
        lastPrice: price,
        slippageBps: Math.abs(vwap / levels[0][0] - 1) * 10000,
      };
    }
  }
  return null;
}
function compare(buy: Book, sell: Book, o: ScanOptions) {
  if (buy.exchange === sell.exchange || buy.symbol !== sell.symbol) return null;
  const mode: Mode | null =
    buy.market === sell.market ? buy.market : buy.market === "spot" ? "spot-perp" : null;
  if (!mode || (o.mode && o.mode !== "all" && mode !== o.mode)) return null;
  const a = fill(buy.asks, o.notionalUsd, "quote");
  const b = a && fill(sell.bids, a.base, "base");
  if (!a || !b) return null;
  const fee = (book: Book) =>
    (o.fees?.[book.exchange]?.[o.liquidity ?? "taker"] ?? 10) +
    (book.exchange === "hyperliquid" ? 10 : 0);
  const grossUsd = b.quote - a.quote;
  const feesUsd = (a.quote * fee(buy) + b.quote * fee(sell)) / 10000;
  const bufferUsd = (a.quote * (o.bufferBps ?? 0)) / 10000;
  const netUsd = grossUsd - feesUsd - bufferUsd;
  return {
    symbol: buy.symbol,
    mode,
    buy: buy.exchange,
    sell: sell.exchange,
    buyInstrument: buy.instrument,
    sellInstrument: sell.instrument,
    base: a.base,
    buyVwap: a.vwap,
    sellVwap: b.vwap,
    buySlippageBps: a.slippageBps,
    sellSlippageBps: b.slippageBps,
    grossUsd,
    grossBps: (grossUsd / a.quote) * 10000,
    feesUsd,
    bufferUsd,
    netUsd,
    // Stabilize inclusive threshold comparisons at decimal bps boundaries.
    netBps: Number(((netUsd / a.quote) * 10000).toFixed(10)),
  };
}
export type Edge = NonNullable<ReturnType<typeof compare>>;
export function scanBooks(books: Book[], options: ScanOptions) {
  validate(options);
  const issues: Issue[] = [],
    edges: Edge[] = [];
  const now = Date.now();
  const valid = books.filter((book) => {
    const problems = bookIssues(book, now, options.maxAgeMs);
    const { symbol, market, exchange } = book;
    for (const reason of problems) issues.push({ symbol, market, exchange, reason });
    return !problems.length;
  });
  for (const buy of valid)
    for (const sell of valid) {
      const edge = compare(buy, sell, options);
      if (edge && edge.netBps >= (options.minNetBps ?? 0)) edges.push(edge);
    }
  return { edges: edges.sort((a, b) => b.netBps - a.netBps), issues };
}
export function matrix(
  books: Book[],
  options: ScanOptions,
  venues = books.map((b) => b.exchange),
): Record<string, Record<string, number | null>> {
  if (new Set(books.map((b) => b.symbol + b.market)).size > 1)
    throw new InputError("Matrix requires one symbol and market");
  const rows: Record<string, Record<string, number | null>> = {};
  for (const venue of venues) rows[venue] = Object.fromEntries(venues.map((v) => [v, null]));
  for (const edge of scanBooks(books, { ...options, minNetBps: -Number.MAX_VALUE }).edges)
    rows[edge.buy][edge.sell] = edge.netBps;
  return rows;
}
export function csv(rows: Record<string, string | number>[], columns = Object.keys(rows[0] ?? {})) {
  const escapeCell = (value: string | number) =>
    typeof value === "number"
      ? String(value)
      : '"' +
        (/^(?:[\r\n\t]|\s*[=+@-])/.test(value) ? "'" : "") +
        value.replaceAll('"', '""') +
        '"';
  return [columns, ...rows.map((row) => columns.map((c) => row[c]))]
    .map((row) => row.map(escapeCell).join(","))
    .join("\n");
}
