import Big from "big.js";
import { checkSymbol, fetchBook, fixtureBook, spotRules, type TradingRules } from "./books.js";
import { type Book, bookIssues, type Exchange, exchanges, fill, positive } from "./engine.js";
import { InputError } from "./errors.js";
import { type Leg, sdkOrder } from "./orders.js";

export const caps = Object.freeze({
  orderUsd: 100,
  sessionUsd: 200,
  dailyUsd: 500,
  openOrders: 4,
  slippageBps: 50,
});
export interface PlanRequest {
  buyExchange: Exchange;
  sellExchange: Exchange;
  symbol: string;
  notionalUsd: number;
  slippageBps?: number;
  fixture?: boolean;
}
export function validatePlan(o: PlanRequest) {
  checkSymbol(o.symbol);
  if (
    !exchanges.includes(o.buyExchange) ||
    !exchanges.includes(o.sellExchange) ||
    o.buyExchange === o.sellExchange
  )
    throw new InputError("Choose two different exchanges");
  if (positive(o.notionalUsd) > caps.orderUsd) throw new InputError("Per-order cap exceeded");
  const slip = o.slippageBps ?? 5;
  if (!Number.isFinite(slip) || slip < 0 || slip > caps.slippageBps)
    throw new InputError("Slippage outside limits");
}
function increment(raw: string) {
  const n = new Big(raw);
  if (n.lte(0) || n.lt("1e-18") || n.gt("1e18")) throw new InputError("Invalid market increment");
  return n;
}
function commonStep(a: string, b: string) {
  const left = increment(a),
    right = increment(b);
  let x = left,
    y = right;
  while (!y.eq(0)) [x, y] = [y, x.mod(y)];
  return left.div(x).times(right);
}
function limit(top: number, tick: string, bps: number, buy: boolean) {
  const bound = new Big(top).times(10000 + (buy ? bps : -bps)).div(10000);
  const step = increment(tick);
  return bound
    .div(step)
    .round(0, buy ? Big.roundDown : Big.roundUp)
    .times(step);
}
export function buildLegs(o: PlanRequest, books: Book[], rules: TradingRules[]): Leg[] {
  validatePlan(o);
  if (books.some((b) => bookIssues(b).length))
    throw new InputError("Invalid, stale or crossed quote");
  const [buy, sell] = books;
  const slip = o.slippageBps ?? 5;
  const bid = sell.bids[0][0];
  const prices = [
    limit(buy.asks[0][0], rules[0].tick, slip, true),
    limit(bid, rules[1].tick, slip, false),
  ];
  const step = commonStep(rules[0].step, rules[1].step);
  const highest = prices[0].gt(bid) ? prices[0] : new Big(bid);
  const size = new Big(o.notionalUsd).div(highest.times(step)).round(0, Big.roundDown).times(step);
  return books.map(({ exchange, instrument, assetId, asks, bids }, i) => {
    const price = prices[i],
      rule = rules[i];
    const cost = price.times(size);
    if (
      size.lte(0) ||
      price.lte(0) ||
      size.lt(rule.minBase || 0) ||
      cost.lt(rule.minQuote || 0) ||
      cost.gt(o.notionalUsd)
    )
      throw new InputError("Outside venue minimum or notional cap");
    const depth = fill(i === 0 ? asks : bids, size.toNumber(), "base");
    if (!depth || (i === 0 ? price.lt(depth.lastPrice) : price.gt(depth.lastPrice)))
      throw new InputError("Insufficient depth inside slippage bound");
    return {
      exchange,
      instrument,
      assetId,
      side: i === 0 ? "buy" : "sell",
      price: price.toFixed(),
      quantity: size.toFixed(),
    };
  });
}
export async function prepare(o: PlanRequest) {
  validatePlan(o);
  const venues = [o.buyExchange, o.sellExchange];
  const books = await Promise.all(
    venues.map((v) =>
      o.fixture ? fixtureBook(v, o.symbol, "spot") : fetchBook(v, o.symbol, "spot"),
    ),
  ).catch(() => {
    throw new InputError("Spot depth unavailable");
  });
  const rules = await Promise.all(
    books.map((b) => (o.fixture ? { tick: "0.01", step: "0.00001" } : spotRules(b))),
  ).catch(() => {
    throw new InputError("Market constraints unavailable");
  });
  const legs = buildLegs(o, books, rules);
  return { legs, expires: Math.min(...books.map((b) => b.time)) + 10000 };
}
/** Returns SDK arguments only. No account access or authenticated requests. */
export async function planArb(options: PlanRequest) {
  const o = { ...options };
  const { legs } = await prepare(o);
  return {
    dryRun: true,
    fixture: !!o.fixture,
    symbol: o.symbol,
    notionalUsd: o.notionalUsd,
    slippageBps: o.slippageBps ?? 5,
    caps,
    legs: legs.map((leg) => {
      const { method, payload } = sdkOrder(leg);
      return { ...leg, method, payload };
    }),
  };
}
