import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const run = (...args) =>
  spawnSync(process.execPath, ["dist/cli.js", ...args], { encoding: "utf8", env: {} });
const scan = [
  "scan",
  "--fixture",
  "--symbols",
  "BTC/USDT,ETH/USDT",
  "--exchanges",
  "gateio,bitget",
  "--mode",
  "spot",
];
test("fixture CLI JSON, fee file, CSV headers including empty result", () => {
  const r = run(...scan, "--json");
  assert.equal(r.status, 0, r.stderr);
  const result = JSON.parse(r.stdout);
  assert.equal(result.fixture, true);
  assert.equal(result.edges.length, 2);
  const dir = mkdtempSync(join(tmpdir(), "fee-test-"));
  try {
    const file = join(dir, "fees.json");
    writeFileSync(file, JSON.stringify({ gateio: { maker: 1, taker: 100 } }));
    const csv = run(...scan, "--csv", "--fees", file);
    assert.equal(csv.status, 0, csv.stderr);
    assert.match(csv.stdout, /"netBps"/);
    assert.equal(csv.stdout.trim().split("\n").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("matrix keeps losses and diagonal nulls", () => {
  const r = run("matrix", "--symbol", "BTC/USDT", "--mode", "perp", "--fixture", "--json");
  const { matrix } = JSON.parse(r.stdout);
  assert.equal(Object.keys(matrix).length, 10);
  assert.equal(matrix.okx.okx, null);
  assert.ok(matrix.bitget.gateio < 0);
});
test("CLI defaults to dry runs and refuses unsafe flags before fetching", () => {
  const args = [
    "plan-arb",
    "--buy-exchange",
    "binance",
    "--sell-exchange",
    "htx",
    "--symbol",
    "BTC/USDT",
    "--notional-usd",
    "50",
  ];
  const plan = JSON.parse(run(...args, "--fixture").stdout);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.legs[1].payload["account-id"], "<HTX_ACCOUNT_ID>");
  for (const flags of [["--live", "--fixture"], ["--live"]]) {
    const r = run(...args, ...flags);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /SIEBLY.*0.1%/);
    assert.match(r.stderr, /without --fixture|Missing BINANCE_API_KEY/);
  }
  for (const flags of [
    ["--live"],
    ["--json", "--csv"],
    ["--mode", "bad"],
    ["--notional-usd", "NaN"],
  ])
    assert.equal(run(...scan, ...flags).status, 1);
});
