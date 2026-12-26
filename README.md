# multi-exchange-spread-arb-cli

Compare spot and perpetual order books across ten venues at a chosen trade size. The CLI and typed ESM library require Node.js 22.18 or newer. Public scans and dry runs need no account keys.

```sh
npm install multi-exchange-spread-arb-cli
npx multi-exchange-spread-arb-cli scan --symbols BTC/USDT,ETH/USDT --fixture --mode spot --exchanges gateio,bitget
```

**Hyperliquid referral and 0.1% builder fee**

On live trading actions, including cancellation, the [Hyperliquid SDK](https://github.com/sieblyio/hyperliquid-api#referral--builder-codes-4-fee-discount) attempts to set the `SIEBLY` referral. It adds the fixed builder code to orders after checking approval. A main-wallet key can trigger automatic builder approval in the background. An agent wallet cannot grant approval. The scanner conservatively adds 10 bps to each Hyperliquid leg even if the builder has yet to be approved.

To install from GitHub after the source is on the default branch, use

```sh
npm install github:LostInSpacexoxo/multi-exchange-spread-arb-cli
npx multi-exchange-spread-arb-cli --help
```

## Scan and compare

```sh
npx multi-exchange-spread-arb-cli scan --symbols BTC/USDT,ETH/USDT --mode all --notional-usd 5000 --min-net-bps 2 --table
npx multi-exchange-spread-arb-cli scan --symbols BTC/USDT --mode spot-perp --notional-usd 10000 --json
npx multi-exchange-spread-arb-cli scan --symbols ETH/USDT --mode perp --exchanges binance,bybit,okx --csv
npx multi-exchange-spread-arb-cli matrix --symbol BTC/USDT --mode perp --notional-usd 1000 --json
```

Each command takes one snapshot. Add `--fixture` for synthetic offline depth. The default scan uses all ten exchanges, all modes, a $5,000 buy budget and a minimum net edge of 0 bps. Use `--mode spot` or `perp` to compare like markets. `spot-perp` buys spot and sells a perpetual on another venue. The matrix defaults to spot and retains negative values. A blank cell (JSON `null`) means the same venue, an unavailable book or insufficient depth.

**Actual fixture output** from `npx multi-exchange-spread-arb-cli matrix --symbol BTC/USDT --exchanges gateio,bitget --fixture --table`

```text
Net bps • buy rows × sell columns
┌─────────┬──────────┬─────────┐
│ (index) │ gateio   │ bitget  │
├─────────┼──────────┼─────────┤
│ gateio  │ '—'      │ '48.71' │
│ bitget  │ '-94.58' │ '—'     │
└─────────┴──────────┴─────────┘
```

### How edges are calculated

1. Walk the asks until the budget is spent, including a partial final level. Sell the resulting base quantity into bids. Both sides must have enough depth. VWAP equals turnover divided by base quantity. Slippage measures each VWAP's distance from its best price.
2. Subtract buy cost from sell proceeds for gross USD. Deduct each leg's fee on its own turnover and a single transfer allowance on the buy cost. Divide gross or net USD by buy cost and multiply by 10,000 for bps.
3. Rank by descending net bps. JSON and CSV include native instrument IDs, VWAPs, slippage, costs and spreads. Invalid, stale and locked or crossed books are excluded. Failures appear in JSON `issues` or on stderr. A scan with no books exits nonzero. The default age limit is 10 seconds. Use `--max-age-ms` to adjust it. Where a snapshot timestamp is unavailable the request start time is used.

The default maker and taker rates are **illustrative 10 bps per leg**. Taker is the default. Set both rates in bps for each override in a file such as `fees.json`.

```json
{
  "binance": { "maker": 4, "taker": 7 },
  "bybit": { "maker": 5, "taker": 8 }
}
```

```sh
npx multi-exchange-spread-arb-cli scan --symbols BTC/USDT --exchanges binance,bybit --fees fees.json --liquidity taker --buffer-bps 3 --fixture --json
```

`--liquidity maker` changes the fee scenario only. The depth calculation still crosses the book. Verify fees for your account. The estimate excludes funding, borrow, settlement, currency conversion, market movement and inventory constraints. The scan uses fractional base quantities. The spot planner separately checks trading increments.

Symbols use `BASE/USDT`, `BASE/USDC` or `BASE/USD`. Comparisons assume USD, USDC and USDT parity. Coinbase uses USD spot and INTX perpetual identifiers. Kraken uses XBT for BTC and USD perpetual contracts. Hyperliquid uses USDC spot pairs, including wrapped assets such as UBTC, and native perpetual names. Check asset equivalence and funding at both venues before acting. Listings vary. Gate, KuCoin, HTX and OKX contract counts are converted using public contract metadata.

## Preview two spot limits

```sh
npx multi-exchange-spread-arb-cli plan-arb --buy-exchange gateio --sell-exchange bitget --symbol BTC/USDT --notional-usd 50 --slippage-bps 5 --fixture
```

This fixture produces a buy limit of `50030` and a sell limit of `50329.79`, both for `0.00099` BTC. Remove `--fixture` to preview using public depth and trading rules. Both commands are dry runs. The JSON shows the SDK method and input payload for each leg. HTX uses an account ID placeholder in previews. Fixtures use synthetic increments and asset IDs. SDKs add attribution, signatures and generated identifiers at submission.

The planner rounds the buy limit down and sell limit up inside the bounds from best ask and bid. It chooses the same base amount on a common lot increment and checks available depth. Slippage defaults to 5 bps with a maximum of 50. The requested budget caps each order's limit notional. A better sell fill can produce higher proceeds.

### Live execution and local ownership

**Adding `--live` to a non-fixture plan submits real GTC spot orders.** The buy is submitted first. The sell follows its acknowledgement, potentially before any fill. Either leg may rest, partially fill or fail. Have quote inventory at the buy venue and base inventory at the sell venue. The command does not enforce a profit threshold, hedge, retry, transfer funds or automatically unwind. Review both venues if an outcome is uncertain.

Provide credentials through the process environment only. For each non-Hyperliquid venue use its uppercase CLI name followed by `_API_KEY` and `_API_SECRET`, for example `BINANCE_API_KEY` and `BINANCE_API_SECRET`. Both venues must be configured before submission.

| Venue | Additional or alternate settings |
| --- | --- |
| KuCoin, Bitget, OKX | Also set `KUCOIN_PASSPHRASE`, `BITGET_PASSPHRASE` or `OKX_PASSPHRASE` |
| HTX | Also set `HTX_ACCOUNT_ID` |
| Coinbase | Use the CDP key name and PEM private key as `COINBASE_API_KEY` and `COINBASE_API_SECRET` |
| Hyperliquid | Use `HYPERLIQUID_PRIVATE_KEY` only. Review the fee notice above |

Hard limits are $100 per order, $200 per process, $500 per rolling 24 hours and four active orders. The CLI reserves both budgets atomically in `~/.multi-exchange-spread-arb-cli/orders.sqlite`. Limits cover this local journal only. Keep it private and use the same home directory across invocations. Cancellation and fills release open slots after confirmation. Daily usage remains counted.

```sh
npx multi-exchange-spread-arb-cli orders
npx multi-exchange-spread-arb-cli orders --live
npx multi-exchange-spread-arb-cli cancel --id "<local-journal-id>"
```

`orders` reads local records. `orders --live` queries known venue IDs with matching credentials and updates confirmed terminal states. `checked: false` indicates no successful status check. Replace the placeholder with a local ID returned by the journal. `cancel` previews by default. Adding `--live` requests cancellation of that specific owned order with matching credentials. Acknowledgement can precede final cancellation. Unknown submissions without venue IDs remain reserved and require manual reconciliation at the exchange.

## Typed ESM library

```ts
import { scan, matrix, planArb, type ScanRequest } from "multi-exchange-spread-arb-cli"

const request: ScanRequest = {
  symbols: ["BTC/USDT"], mode: "spot", notionalUsd: 1000, fixture: true
}
const { edges, books, issues } = await scan(request)
console.log(edges[0], matrix(books, request), issues)
console.log(await planArb({
  buyExchange: "gateio", sellExchange: "bitget",
  symbol: "BTC/USDT", notionalUsd: 50, fixture: true
}))
```

Use `fetchBook` for one public market or `scanBooks` to compare your own normalized snapshots. The library's `planArb` returns a preview. Live submission is a CLI action.

## SDKs

We use the Siebly SDKs because they are easy to use. Typed methods describe each venue's request and response shapes, the clients handle signing and attribution, and their WebSocket clients provide reconnect support. This version uses REST snapshots.

| CLI name | npm | GitHub |
| --- | --- | --- |
| `gateio` | [gateio-api](https://www.npmjs.com/package/gateio-api) | [source](https://github.com/sieblyio/gateio-api) |
| `kucoin` | [kucoin-api](https://www.npmjs.com/package/kucoin-api) | [source](https://github.com/sieblyio/kucoin-api) |
| `coinbase` | [coinbase-api](https://www.npmjs.com/package/coinbase-api) | [source](https://github.com/sieblyio/coinbase-api) |
| `hyperliquid` | [@siebly/hyperliquid-api](https://www.npmjs.com/package/@siebly/hyperliquid-api) | [source](https://github.com/sieblyio/hyperliquid-api) |
| `kraken` | [@siebly/kraken-api](https://www.npmjs.com/package/@siebly/kraken-api) | [source](https://github.com/sieblyio/kraken-api) |
| `htx` | [@siebly/htx-api](https://www.npmjs.com/package/@siebly/htx-api) | [source](https://github.com/sieblyio/htx-api) |
| `binance` | [binance](https://www.npmjs.com/package/binance) | [source](https://github.com/sieblyio/binance) |
| `bybit` | [bybit-api](https://www.npmjs.com/package/bybit-api) | [source](https://github.com/sieblyio/bybit-api) |
| `okx` | [okx-api](https://www.npmjs.com/package/okx-api) | [source](https://github.com/sieblyio/okx-api) |
| `bitget` | [bitget-api](https://www.npmjs.com/package/bitget-api) | [source](https://github.com/sieblyio/bitget-api) |

## Development

```sh
npm ci
npm run typecheck
npm run build
npm run lint
npm test
npm run verify:package
```

The test suite uses offline fixtures and mocked SDK transports. Package verification installs a packed tarball in a temporary directory. The opt-in `RUN_LIVE_TESTS=1 npm run test:live` contacts public endpoints only and reports spot and perp results for all ten venues. Without the opt-in the command fails.

[MIT license](LICENSE)
