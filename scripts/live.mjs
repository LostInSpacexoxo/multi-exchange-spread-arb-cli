if (process.env.RUN_LIVE_TESTS !== "1") {
  console.error("Set RUN_LIVE_TESTS=1 to enable public network requests");
  process.exit(1);
}
const { scan, exchanges } = await import("../dist/index.js");
const { books, issues } = await scan({ symbols: ["BTC/USDT"], notionalUsd: 100, mode: "all" });
let passed = 0;
for (const exchange of exchanges) {
  const results = ["spot", "perp"].map((market) => {
    const problem = issues.find((i) => i.exchange === exchange && i.market === market);
    const book = books.find((b) => b.exchange === exchange && b.market === market);
    return problem || !book
      ? `${market} FAIL (${problem?.reason ?? "missing"})`
      : `${market} PASS (${book.instrument})`;
  });
  const ok = results.some((s) => s.includes("PASS"));
  console.log(ok ? "PASS" : "FAIL", exchange, ...results);
  if (ok) passed++;
  else process.exitCode = 1;
}
console.log(`${passed}/${exchanges.length} exchanges returned at least one usable public book`);
