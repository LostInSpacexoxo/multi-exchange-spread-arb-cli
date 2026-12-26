import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { entries } from "tar";

const dir = mkdtempSync(join(tmpdir(), "spread-consumer-"));
const name = "multi-exchange-spread-arb-cli";
const run = (bin, args, cwd = dir) =>
  execFileSync(bin, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
try {
  const [pack] = JSON.parse(
    run("npm", ["pack", "--json", "--pack-destination", dir, "--ignore-scripts"], process.cwd()),
  );
  const file = join(dir, pack.filename);
  const findings = [];
  const allowed =
    /^package\/(?:package\.json|LICENSE|README\.md|dist\/(?:index|engine|books|plan|orders|cli|journal|errors)\.(?:js|d\.ts))$/;
  const forbidden = [
    /\/workspace|\/home\/box|-----BEGIN [^-]*PRIVATE KEY-----/i,
    /(?:npm_|gh[pousr]_|github_pat_)[a-zA-Z0-9_]{20,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/,
    /(?:api[_-]?(?:secret|key)|password|private[_-]?key|passphrase|token)["']?\s*[:=]\s*["'][^"'\n]{8,}["']/i,
    /(?:0x)?\b[\da-f]{64}\b/i,
  ];
  let count = 0;
  for await (const entry of entries(readFileSync(file))) {
    count++;
    const data = await entry.text();
    if (!allowed.test(entry.path) || entry.type !== "File" || forbidden.some((p) => p.test(data)))
      findings.push(entry.path);
  }
  assert.equal(count, pack.files.length);
  assert.deepEqual(findings, []);
  console.log("Checked", count, "packed files");
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "spread-consumer", private: true, type: "module" }),
  );
  run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", file]);
  const bin = join(dir, "node_modules", ".bin", name);
  assert.match(run(bin, ["--help"]), /plan-arb/);
  const sample = JSON.parse(run(bin, ["matrix", "--symbol", "BTC/USDT", "--fixture", "--json"]));
  assert.equal(Object.keys(sample.matrix).length, 10);
  const code = `import { scan, exchanges, planArb } from '${name}';
 const result = await scan({ symbols: ['BTC/USDT'], fixture:true, notionalUsd: 100 });
 if(exchanges.length!==10 || result.books.length!==20)throw Error('Missing books');
 const plan=await planArb({buyExchange:'gateio',sellExchange:'bitget',symbol:'BTC/USDT',notionalUsd:50,fixture:true});
 if(!plan.dryRun)throw Error('Unsafe default');`;
  run(process.execPath, ["--input-type=module", "-e", code]);
  writeFileSync(
    join(dir, "consumer.ts"),
    code +
      `\nconst edge: number = result.edges[0].netBps;\n// @ts-expect-error unknown venue\nconst venue: typeof exchanges[number] = 'not-a-venue';`,
  );
  run(resolve("node_modules/.bin/tsc"), [
    "--strict",
    "--target",
    "ES2023",
    "--module",
    "NodeNext",
    "--noEmit",
    "consumer.ts",
  ]);
  console.log(
    "Clean install, CLI help and matrix, ESM import and strict TypeScript consumer passed",
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
