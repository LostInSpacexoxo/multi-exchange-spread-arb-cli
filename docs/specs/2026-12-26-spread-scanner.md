# Cross-venue spread scanner v0.1.0

## Goal
Ship a typed ESM library and CLI to compare executable spot and linear perpetual depth on ten venues, with guarded two-leg order planning.

## Decisions
- Use the published Siebly SDKs for public snapshots, signing, order entry and cancellation. Keep SDK attribution intact. Expose actual market identifiers and quote assumptions.
- Spend the requested quote budget on asks, then sell the same base quantity into bids. Apply each fee to that leg's turnover and a transfer allowance to the buy cost. Skip incomplete fills and report invalid, stale or crossed books separately.
- Default to dry-run spot limit plans. Live requires explicit opt-in, both credential sets and durable local reservations under a lock. Count uncertain submissions against caps. Cancel only recorded venue order IDs. No automatic hedging or retries.

## Acceptance
- Scan and matrix support deterministic offline fixtures, filters, configurable fees, machine-readable output and isolated venue failures. Include cross-venue spot, perp and long spot / short perp comparisons.
- Plan output includes bounded prices, quantities and SDK inputs. Reject unsafe actions before signing. Disclose Hyperliquid referral and builder fees.
- Publishable package includes CLI, JS, declarations, MIT license and usage examples.

## Test plan
Test depth, fees, ranking, formatting, adapter normalization, CLI fixtures, risk controls and real SDK signing against mocked transports. Run typecheck, lint, build, offline tests and clean tarball installation. Check the public live suite refuses to run without explicit opt-in. Do not contact production during development.

## Implementation details
- Compare USD, USDC and USDT at parity. Coinbase uses USD and Hyperliquid spot uses the corresponding USDC pair, including wrapped assets. Expose identifiers for review. Charge a conservative additional 10 bps on Hyperliquid.
- Use spot GTC limits with live tick and lot rules. Default to 5 bps slippage, capped at 50. Cap each leg at $100, each process at $200, rolling 24 hours at $500 and active reservations at four. Reserve both budgets in one SQLite transaction. Bind cancellations to a local row and credential fingerprint. Include an orders command for recovery after interruption.
- Hold cancellation reservations through acknowledgement. Release the open-order slot only on a matching terminal status, checked on cancellation or through `orders --live`. Keep unknown outcomes reserved.
