#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { InputError } from "./errors.js";
import {
  csv,
  type Exchange,
  exchanges,
  type Mode,
  matrix,
  planArb,
  type ScanRequest,
  scan,
} from "./index.js";
import { activeOrders, cancelOwned, execute } from "./journal.js";

const help = `multi-exchange-spread-arb-cli 0.1.0

  scan --symbols BTC/USDT,ETH/USDT [--mode spot|perp|spot-perp|all] [--min-net-bps 2] [--csv]
  matrix --symbol BTC/USDT [--mode spot|perp]
  plan-arb --buy-exchange gateio --sell-exchange bitget --symbol BTC/USDT --notional-usd 50 [--slippage-bps 5] [--live]
  orders [--live]
  cancel --id <local-journal-id> [--live]

Scan and matrix options
  --exchanges ${exchanges.join(",")}
  --notional-usd 5000 --fees <json-file> --liquidity maker|taker --buffer-bps 0
  --max-age-ms 10000 --json | --table
Use --fixture for synthetic books with scan, matrix or plan-arb.
Spot orders and cancellations default to dry-run. --live requires environment credentials.
Hyperliquid SDK attempts SIEBLY referral and applies a 0.1% builder fee when approved.
`;
const notice =
  "LIVE • Hyperliquid SDK attempts SIEBLY referral and charges a 0.1% builder fee when approved. A main wallet may auto-approve. Legs are not atomic.";
const string = { type: "string" } as const;
const flag = { type: "boolean" } as const;
const common = { fixture: flag, json: flag, "notional-usd": string };
const reporting = {
  ...common,
  table: flag,
  mode: string,
  exchanges: string,
  fees: string,
  liquidity: string,
  "max-age-ms": string,
  "buffer-bps": string,
};
const commands = {
  scan: { ...reporting, symbols: string, "min-net-bps": string, csv: flag },
  matrix: { ...reporting, symbol: string },
  "plan-arb": {
    ...common,
    symbol: string,
    "buy-exchange": string,
    "sell-exchange": string,
    "slippage-bps": string,
    live: flag,
  },
  cancel: { id: string, live: flag, json: flag },
  orders: { json: flag, live: flag },
};
function print(data: unknown) {
  console.log(JSON.stringify(data, null, 2));
}
function venue(value: string) {
  const name = exchanges.find((v) => v === value.trim().toLowerCase());
  if (!name) throw new InputError("Unknown exchange");
  return name;
}
const columns = [
  "symbol",
  "mode",
  "buy",
  "sell",
  "buyInstrument",
  "sellInstrument",
  "base",
  "buyVwap",
  "sellVwap",
  "buySlippageBps",
  "sellSlippageBps",
  "grossUsd",
  "grossBps",
  "feesUsd",
  "bufferUsd",
  "netUsd",
  "netBps",
];
async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "--help" || args.includes("--help")) return console.log(help);
  if (command === "--version") return console.log("0.1.0");
  if (!Object.hasOwn(commands, command)) throw new InputError("Unknown command");
  const options = commands[command as keyof typeof commands];
  const { values: v } = parseArgs({ args, options, strict: true }) as {
    values: Record<string, string | boolean | undefined>;
  };
  const get = (name: string, def?: string) => {
    const value = v[name] ?? def;
    if (typeof value !== "string" || !value.trim()) throw new InputError(`Required --${name}`);
    return value;
  };
  const number = (name: string, def?: number) => {
    const val = Number(get(name, def === undefined ? undefined : String(def)));
    if (!Number.isFinite(val)) throw new InputError("Expected finite number");
    return val;
  };
  const live = v.live === true;
  if (live) console.error(notice);
  if (command === "orders") return print(await activeOrders(live));
  if (command === "cancel") return print(await cancelOwned(get("id"), live));
  const fixture = v.fixture === true;
  if (command === "plan-arb") {
    const o = {
      buyExchange: venue(get("buy-exchange")),
      sellExchange: venue(get("sell-exchange")),
      symbol: get("symbol").toUpperCase(),
      notionalUsd: number("notional-usd"),
      slippageBps: number("slippage-bps", 5),
      fixture,
    };
    return print(live ? await execute(o, live) : await planArb(o));
  }
  if ([v.csv, v.json, v.table].filter(Boolean).length > 1)
    throw new InputError("Select one output format");
  const grid = command === "matrix";
  const mode = get("mode", grid ? "spot" : "all") as Mode;
  if (grid && mode !== "spot" && mode !== "perp")
    throw new InputError("Matrix mode must be spot or perp");
  const venues: Exchange[] =
    v.exchanges === undefined
      ? [...exchanges]
      : [...new Set(get("exchanges").split(",").map(venue))];
  const symbols = grid
    ? [get("symbol").toUpperCase()]
    : get("symbols")
        .toUpperCase()
        .split(",")
        .map((s) => s.trim());
  const liquidity = get("liquidity", "taker");
  if (liquidity !== "maker" && liquidity !== "taker") throw new InputError("Select maker or taker");
  const fees = v.fees === undefined ? {} : JSON.parse(readFileSync(get("fees"), "utf8"));
  if (!fees || typeof fees !== "object" || Array.isArray(fees))
    throw new InputError("Invalid fee file");
  const request: ScanRequest = {
    symbols,
    mode,
    exchanges: venues,
    fixture,
    notionalUsd: number("notional-usd", 5000),
    minNetBps: number("min-net-bps", 0),
    bufferBps: number("buffer-bps", 0),
    maxAgeMs: number("max-age-ms", 10000),
    liquidity,
    fees,
  };
  const { books, edges, issues } = await scan(request);
  if (!books.length) process.exitCode = 1;
  if (!v.json)
    for (const issue of issues)
      console.error(issue.symbol, issue.exchange, issue.market, issue.reason);
  if (grid) {
    const rows = matrix(books, request, venues);
    if (v.json) return print({ fixture, symbol: symbols[0], mode, matrix: rows, issues });
    console.log("Net bps • buy rows × sell columns");
    return console.table(
      Object.fromEntries(
        venues.map((b) => [
          b,
          Object.fromEntries(venues.map((s) => [s, rows[b][s]?.toFixed(2) ?? "—"])),
        ]),
      ),
    );
  }
  if (v.json) return print({ fixture, edges, issues });
  if (v.csv) return console.log(csv(edges, columns));
  if (!edges.length) return console.log("No qualifying spreads.");
  console.table(
    edges.map((e) => ({
      symbol: e.symbol,
      mode: e.mode,
      buy: e.buy,
      sell: e.sell,
      buyVwap: e.buyVwap.toPrecision(8),
      sellVwap: e.sellVwap.toPrecision(8),
      grossBps: e.grossBps.toFixed(2),
      netBps: e.netBps.toFixed(2),
      netUsd: e.netUsd.toFixed(2),
    })),
  );
}
main().catch((error) => {
  // Never serialize SDK exceptions, HTTP config, command arguments or environment values.
  console.error(
    error instanceof InputError
      ? error.message
      : "Request failed. Check --help, inputs and journal before retrying.",
  );
  process.exitCode = 1;
});
