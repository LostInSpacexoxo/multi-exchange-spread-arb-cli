import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import Big from "big.js";
import { InputError } from "./errors.js";
import { credentials, type Leg, sdkOrder } from "./orders.js";
import { caps, type PlanRequest, prepare, validatePlan } from "./plan.js";

const session = randomUUID();
const fingerprint = (auth: ReturnType<typeof credentials>) =>
  createHash("sha256")
    .update(JSON.stringify([auth.apiKey ?? auth.privateKey, auth.account]))
    .digest("hex");

async function openJournal() {
  const { DatabaseSync } = await import("node:sqlite");
  const dir = join(homedir(), ".multi-exchange-spread-arb-cli");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, "orders.sqlite"));
  db.exec(`PRAGMA busy_timeout=2000;
 CREATE TABLE IF NOT EXISTS orders(
 id TEXT PRIMARY KEY, session TEXT NOT NULL, time INTEGER NOT NULL,
 leg TEXT NOT NULL, owner TEXT NOT NULL, cents INTEGER NOT NULL,
 state TEXT NOT NULL, venue_id TEXT)`);
  return db;
}
export function reserve(db: DatabaseSync, legs: Leg[], owners: string[], budget = 0) {
  const cents = legs.map((leg) => {
    const value = new Big(leg.price).times(leg.quantity);
    if (value.lte(0) || value.gt(caps.orderUsd)) throw new InputError("Per-order cap exceeded");
    return (value.gt(budget) ? value : new Big(budget)).times(100).round(0, Big.roundUp).toNumber();
  });
  const total = cents.reduce((a, b) => a + b, 0);
  db.exec("BEGIN IMMEDIATE");
  try {
    const now = Date.now();
    const used = db
      .prepare(`SELECT
 COALESCE(SUM(CASE WHEN time>=? THEN cents ELSE 0 END),0) AS daily,
 COALESCE(SUM(CASE WHEN session=? THEN cents ELSE 0 END),0) AS session,
 COUNT(CASE WHEN state!='closed' THEN 1 END) AS active FROM orders`)
      .get(now - 86400000, session);
    if (!used || Number(used.active) + legs.length > caps.openOrders)
      throw new InputError("Open order cap exceeded");
    if (Number(used.daily) + total > caps.dailyUsd * 100)
      throw new InputError("Daily cap exceeded");
    if (Number(used.session) + total > caps.sessionUsd * 100)
      throw new InputError("Session cap exceeded");
    const ids = legs.map((leg, i) => {
      const id = randomUUID();
      db.prepare("INSERT INTO orders VALUES (?,?,?,?,?,?,'pending',NULL)").run(
        id,
        session,
        now,
        JSON.stringify(leg),
        owners[i],
        cents[i],
      );
      return id;
    });
    db.exec("COMMIT");
    return ids;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
export async function execute(options: PlanRequest, live: boolean) {
  if (live !== true || options.fixture)
    throw new InputError("Live execution requires --live without --fixture");
  const o = { ...options };
  validatePlan(o);
  const auth = [credentials(o.buyExchange), credentials(o.sellExchange)];
  const { legs, expires } = await prepare(o);
  const orders = legs.map((leg, i) => sdkOrder(leg, auth[i]));
  const db = await openJournal();
  try {
    const ids = reserve(db, legs, auth.map(fingerprint), o.notionalUsd);
    const receipts = [];
    for (const [i, order] of orders.entries()) {
      try {
        if (Date.now() > expires) throw new InputError("Expired");
        const { orderId, closed } = await order.submit();
        db.prepare("UPDATE orders SET state=?,venue_id=? WHERE id=?").run(
          closed ? "closed" : "open",
          orderId,
          ids[i],
        );
        receipts.push({ id: ids[i], exchange: legs[i].exchange, orderId, closed });
      } catch {
        if (i === 0) db.prepare("DELETE FROM orders WHERE id=? AND state='pending'").run(ids[1]);
        throw new InputError(
          `Leg ${i + 1} unconfirmed. Reconcile journal IDs ${ids.slice(0, i + 1).join(", ")} before retrying.`,
        );
      }
    }
    return receipts;
  } finally {
    db.close();
  }
}
export async function cancelOwned(id: string, live = false) {
  const db = await openJournal();
  try {
    const row = db.prepare("SELECT * FROM orders WHERE id=? AND state='open'").get(id);
    if (!row || typeof row.venue_id !== "string")
      throw new InputError("Unknown or inactive journal ID");
    const leg: Leg = JSON.parse(String(row.leg));
    if (live !== true) return { dryRun: true, id, exchange: leg.exchange, orderId: row.venue_id };
    const auth = credentials(leg.exchange);
    if (fingerprint(auth) !== row.owner) throw new InputError("Journal account mismatch");
    const order = sdkOrder(leg, auth);
    const claimed = db
      .prepare("UPDATE orders SET state='cancelling' WHERE id=? AND state='open'")
      .run(id);
    if (!claimed.changes) throw new InputError("Inactive order");
    const ok = await order.cancel(row.venue_id).catch(() => false);
    if (!ok) throw new InputError("Cancellation unconfirmed. Reconcile at venue.");
    // Many venues acknowledge receipt before cancellation is final.
    const closed = await order.isClosed(row.venue_id).catch(() => false);
    if (closed) db.prepare("UPDATE orders SET state='closed' WHERE id=?").run(id);
    return { dryRun: false, id, cancelRequested: true, closed };
  } finally {
    db.close();
  }
}
export async function activeOrders(live = false) {
  const db = await openJournal();
  try {
    const rows = db.prepare("SELECT * FROM orders WHERE state!='closed' ORDER BY time").all();
    const results = [];
    for (const row of rows) {
      const leg: Leg = JSON.parse(String(row.leg));
      const result = {
        id: row.id,
        time: row.time,
        leg,
        orderId: row.venue_id,
        state: row.state,
        checked: false,
      };
      if (live === true && typeof row.venue_id === "string") {
        try {
          const auth = credentials(leg.exchange);
          if (fingerprint(auth) === row.owner) {
            const closed = await sdkOrder(leg, auth).isClosed(row.venue_id);
            result.checked = true;
            if (closed) {
              db.prepare("UPDATE orders SET state='closed' WHERE id=?").run(row.id);
              result.state = "closed";
            }
          }
        } catch {
          /* Keep reservations on missing keys or an inconclusive venue response. */
        }
      }
      results.push(result);
    }
    return results;
  } finally {
    db.close();
  }
}
