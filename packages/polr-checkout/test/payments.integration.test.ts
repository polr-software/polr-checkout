import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  Miniflare,
  type Request as WorkerRequest,
  Response as WorkerResponse,
  fetch as workerFetch,
} from "miniflare";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { neonConfig } from "@neondatabase/serverless";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { przelewy24 } from "../../przelewy24/src/index";
import { createCheckout } from "../src/index";
import type { PolrHooks } from "../src/index";
import { neonHttpDatabase } from "../src/database/neon-http";
import { nodePostgresDatabase } from "../src/database/node-postgres";
import {
  migrateDatabase,
  getUpgradeIssues,
  getPendingMigrationCount,
} from "../src/migrations/node-postgres";

const dbName = "polr_test_" + randomUUID().replaceAll("-", "");
const local = "postgres://postgres:checkout-test@127.0.0.1:15432/";
const admin = new pg.Pool({ connectionString: local + "postgres" });
const pool = new pg.Pool({ connectionString: local + dbName });
let created = false;
let apiUrl: string;
type Reply = { status?: number; data?: unknown; drop?: boolean };
let reply: (method: string, path: string, body: Record<string, unknown>) => Reply | Promise<Reply>;
const server = createServer(async (req, res) => {
  if (req.headers.authorization !== "Basic " + btoa("321:test")) {
    res.writeHead(401).end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const result = await reply(
    req.method!,
    req.url!,
    JSON.parse(Buffer.concat(chunks).toString() || "{}"),
  );
  if (result.drop) {
    req.socket.destroy();
    return;
  }
  res
    .writeHead(result.status ?? 200, { "Content-Type": "application/json" })
    .end(JSON.stringify(result.data));
});

beforeAll(async () => {
  await admin.query("CREATE DATABASE " + dbName);
  created = true;
  expect(await getPendingMigrationCount(pool)).toBeGreaterThan(0);
  const migrations = new URL("../src/database/migrations/", import.meta.url);
  const journal = JSON.parse(await readFile(new URL("meta/_journal.json", migrations), "utf8")) as {
    entries: { when: number; tag: string }[];
  };
  await pool.query(
    "create table public.polr_migrations (id serial primary key, hash text not null, created_at bigint)",
  );
  for (const entry of journal.entries.slice(0, 2)) {
    const source = await readFile(new URL(entry.tag + ".sql", migrations), "utf8");
    await pool.query(source);
    await pool.query("insert into public.polr_migrations(hash,created_at) values ($1,$2)", [
      createHash("sha256").update(source).digest("hex"),
      entry.when,
    ]);
  }
  await pool.query(
    "insert into polr_order(id,status,amount,subtotal,currency,description,customer,provider_id,provider_transaction_id,error,created_at,updated_at,refunded_amount) values ('legacy','failed',1000,1000,'PLN','book','{}','postgres','0','Przelewy24 reported no payment', now(),now(),1)",
  );
  const legacyRefundId = "rfn_" + "a".repeat(24);
  await pool.query(
    "insert into polr_order(id,status,amount,subtotal,currency,description,customer,provider_id,provider_transaction_id,paid_at,created_at,updated_at) values ('legacy-paid','paid',1000,1000,'PLN','book','{}','postgres','710',now(),now(),now())",
  );
  await pool.query(
    "insert into polr_refund(id,order_id,provider_id,amount,currency,status,provider_data,created_at,updated_at) values ($1,'legacy-paid','postgres',100,'PLN','rejected',$2,now(),now())",
    [legacyRefundId, JSON.stringify({ error: "socket closed" })],
  );
  await pool.query(
    "insert into polr_refund(id,order_id,provider_id,amount,currency,status,created_at,updated_at) select n,'legacy-paid','postgres',600,'PLN','pending',now(),now() from unnest(array['old-a','old-b']) n",
  );
  await pool.query(
    "insert into polr_webhook_event(id,provider_id,provider_event_id,type,payload,status,received_at) values ('old-event','postgres','legacy-paid:710','payment',$1,'failed',now())",
    [JSON.stringify({ sessionId: "legacy-paid" })],
  );
  await pool.query("update polr_order set error='late webhook failed' where id='legacy'");
  expect(await getUpgradeIssues(pool)).toEqual(
    expect.arrayContaining([
      { id: "legacy", reason: "verify zero transaction identifier with operator" },
      { id: "legacy-paid", reason: "order balance or payment state disagrees with ledger" },
      { id: legacyRefundId, reason: "verify historical refund submission with operator" },
      { id: "old-event", reason: "verify outstanding fulfillment for order legacy-paid" },
    ]),
  );
  await expect(migrateDatabase(pool)).rejects.toThrow(/old-event/);
  expect(
    (await pool.query("select status from polr_refund where id=$1", [legacyRefundId])).rows[0]
      .status,
  ).toBe("rejected");
  // Decisions made from operator records and the merchant's fulfillment ledger.
  await pool.query("update polr_webhook_event set status='processed' where id='old-event'");
  await pool.query("update polr_refund set status='rejected' where id in ('old-a','old-b')");
  await pool.query(
    "update polr_refund set status='pending', provider_data=provider_data-'error' where id=$1",
    [legacyRefundId],
  );
  await pool.query("update polr_order set provider_transaction_id=null where id='legacy'");
  expect(await getPendingMigrationCount(pool)).toBe(2);
  await pool.query("update polr_order set refunded_amount=0 where id='legacy'");
  await migrateDatabase(pool);
  expect(await getPendingMigrationCount(pool)).toBe(0);
  expect(
    (await pool.query("select provider_transaction_id from polr_order where id='legacy'")).rows[0]
      .provider_transaction_id,
  ).toBeNull();
  await migrateDatabase(pool);
  expect(await nodePostgresDatabase(pool).store.getRefund(legacyRefundId)).toMatchObject({
    status: "pending",
    dispatch: "legacy:" + legacyRefundId,
  });
  await pool.query(
    "insert into polr_provider_account(provider_id,account_id) values ('postgres','przelewy24:sandbox:123:321')",
  );
  neonConfig.fetchEndpoint = "http://127.0.0.1:14444/sql";
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  apiUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
  if (created) await admin.query("DROP DATABASE " + dbName + " WITH (FORCE)");
  await admin.end();
});

const purchase = () => ({
  idempotencyKey: randomUUID(),
  description: "Books",
  items: [{ name: "Book", quantity: 1, unitAmount: 1000 }],
  customer: { email: "reader@example.org", name: "Reader" },
});
function signed(fields: Record<string, unknown>) {
  const sign = createHash("sha384")
    .update(JSON.stringify({ ...fields, crc: "test-crc" }))
    .digest("hex");
  return JSON.stringify({ ...fields, sign });
}
function transactionId(id: string) {
  return parseInt(id.replaceAll("-", "").slice(0, 12), 16) + 1;
}
function paymentBody(id: string, merchantId: number, overrides: Record<string, unknown> = {}) {
  return signed({
    merchantId,
    posId: 321,
    sessionId: id,
    amount: 1000,
    originAmount: 1000,
    currency: "PLN",
    orderId: transactionId(id),
    methodId: 1,
    statement: "order",
    ...overrides,
  });
}
function refundBody(
  id: string,
  refundId: string,
  amount: number,
  status: number,
  merchantId: number,
) {
  return signed({
    orderId: transactionId(id),
    sessionId: id,
    refundsUuid: refundId,
    merchantId,
    amount,
    currency: "PLN",
    status,
  });
}
const ok = (data: unknown) => ({ data: { responseCode: 0, data } });
const token = () => ok({ token: "test-token" });
const missing = () => ({
  status: 404,
  data: { responseCode: 0, error: "Transaction not found" },
});

it("registers, verifies a signed webhook and syncs from workerd through Neon HTTP", async () => {
  const script = execFileSync(
    "bun",
    [
      "build",
      process.env.POLR_TEST_WORKER_ENTRY ??
        fileURLToPath(new URL("../../przelewy24/test/worker.mjs", import.meta.url)),
      "--target=browser",
      "--external=node:*",
      "--minify",
    ],
    { encoding: "utf8", maxBuffer: 4_000_000 },
  );
  const providerCalls: string[] = [];
  let redirect = false;
  let workerOrderId = "";
  const runtime = new Miniflare({
    modules: true,
    script,
    compatibilityDate: "2026-06-01",
    bindings: {
      TEST_DATABASE: "postgres://postgres:checkout-test@db.localtest.me:5432/" + dbName,
    },
    outboundService: async (request: WorkerRequest) => {
      if (request.url === "https://api.localtest.me/sql")
        return workerFetch("http://127.0.0.1:14444/sql", {
          method: "POST",
          headers: request.headers,
          body: await request.text(),
        });
      providerCalls.push(request.url);
      if (request.url.endsWith("/transaction/verify") && request.method === "PUT") {
        const body = (await request.json()) as { orderId: number; sessionId: string; sign: string };
        expect(body.orderId).toBe(transactionId(workerOrderId));
        const digest = createHash("sha384")
          .update(
            JSON.stringify({
              sessionId: workerOrderId,
              orderId: body.orderId,
              amount: 1000,
              currency: "PLN",
              crc: "test-crc",
            }),
          )
          .digest("hex");
        expect(body.sign).toBe(digest);
        return WorkerResponse.json({ responseCode: 0, data: { status: "success" } });
      }
      if (request.url.endsWith("/by/sessionId/" + workerOrderId))
        return WorkerResponse.json({
          responseCode: 0,
          data: {
            sessionId: workerOrderId,
            orderId: transactionId(workerOrderId),
            status: 2,
            amount: 1000,
            currency: "PLN",
          },
        });
      if (request.url !== "https://processor.invalid/transaction/register")
        throw Error("Unexpected subrequest");
      if (redirect)
        return new WorkerResponse(null, {
          status: 307,
          headers: { Location: "https://redirect.invalid/" },
        });
      const body = (await request.json()) as { sign: string; sessionId: string; timeLimit: number };
      expect(body.timeLimit).toBe(12);
      const expected = createHash("sha384")
        .update(
          JSON.stringify({
            sessionId: body.sessionId,
            merchantId: 123,
            amount: 1000,
            currency: "PLN",
            crc: "test-crc",
          }),
        )
        .digest("hex");
      expect(body.sign).toBe(expected);
      return WorkerResponse.json({ data: { token: "worker-token" }, responseCode: 0 });
    },
  });
  try {
    const response = await runtime.dispatchFetch("https://worker.invalid/");
    expect(response.status).toBe(200);
    const order = (await response.json()) as { id: string; expiresAt: string };
    workerOrderId = order.id;
    expect(order).toMatchObject({
      amount: 1000,
      paymentUrl: "https://processor.invalid/trnRequest/worker-token",
    });
    const notification = await runtime.dispatchFetch(
      "https://worker.invalid/polr/webhook/przelewy24",
      { method: "POST", body: paymentBody(workerOrderId, 123, { posId: 123 }) },
    );
    expect(notification.status).toBe(200);
    const synced = await runtime.dispatchFetch("https://worker.invalid/sync?id=" + workerOrderId);
    expect(await synced.json()).toMatchObject({
      status: "paid",
      refundedAmount: 0,
      expiresAt: order.expiresAt,
    });
    redirect = true;
    const retry = await runtime.dispatchFetch("https://worker.invalid/redirect");
    expect(await retry.json()).toMatchObject({ status: "pending", paymentUrl: null });
    expect(providerCalls).toEqual([
      "https://processor.invalid/transaction/register",
      "https://processor.invalid/transaction/verify",
      "https://processor.invalid/transaction/by/sessionId/" + workerOrderId,
      "https://processor.invalid/transaction/register",
    ]);
  } finally {
    await runtime.dispose();
  }
});

describe.each(["postgres", "neon"])("%s payment lifecycle", (driver) => {
  const merchantId = driver === "postgres" ? 123 : 124;
  const payment = (id: string) => paymentBody(id, merchantId);
  const refundEvent = (id: string, refundId: string, amount: number, status = 0) =>
    refundBody(id, refundId, amount, status, merchantId);
  const adapter = () =>
    driver === "postgres"
      ? nodePostgresDatabase(pool)
      : neonHttpDatabase("postgres://postgres:checkout-test@db.localtest.me:5432/" + dbName);
  function setup(
    hooks: PolrHooks = {},
    database = adapter(),
    providerId = driver,
    merchant = merchantId,
    expiresIn?: number,
  ) {
    const checkout = createCheckout({
      database,
      expiresIn,
      provider: przelewy24({
        providerId,
        merchantId: merchant,
        posId: 321,
        crcKey: "test-crc",
        apiKey: "test",
        mode: "sandbox",
        apiUrl,
      }),
      appUrl: "https://shop.example",
      returnUrl: "/done/{ORDER_ID}",
      hooks,
      logging: { level: "silent" },
    });
    const notify = (body: string) =>
      checkout.handler(
        new Request("https://shop.example/polr/webhook/" + providerId, { method: "POST", body }),
      );
    return { checkout, notify };
  }
  beforeEach(() => {
    reply = (_method, path) =>
      path.endsWith("/register")
        ? token()
        : path.endsWith("/verify")
          ? ok({ status: "success" })
          : missing();
  });

  it("persists the deadline before POST and hides a redirect received at the deadline, including on replay", async () => {
    const database = adapter();
    const base = setup({}, database, driver, merchantId, 900).checkout;
    const checkout = createCheckout({
      ...base.options,
      events: {
        "order.created": ({ payload }) => {
          payload.order.expiresAt?.setTime(0);
        },
      },
    });
    const start = Date.now();
    const expiresAt = new Date(start + 900_000);
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    try {
      const observed: unknown[] = [];
      reply = async (method, path, body) => {
        const row = await database.store.getOrder(String(body.sessionId));
        observed.push({
          method,
          path,
          timeLimit: body.timeLimit,
          createdAt: row?.createdAt,
          expiresAt: row?.expiresAt,
        });
        vi.setSystemTime(expiresAt);
        return token();
      };
      const input = purchase();
      const order = await checkout.createOrder(input);
      expect(observed).toEqual([
        {
          method: "POST",
          path: "/transaction/register",
          timeLimit: 15,
          createdAt: new Date(start),
          expiresAt,
        },
      ]);
      expect(order).toMatchObject({ status: "expired", expiresAt, paymentUrl: null });
      const reconfigured = setup({}, adapter(), driver, merchantId, 1800).checkout;
      const lookup = vi.fn(() => missing());
      reply = lookup;
      expect(await reconfigured.createOrder(input)).toEqual(order);
      expect(await checkout.getOrder(order.id)).toMatchObject({
        status: "expired",
        expiresAt,
        paymentUrl: null,
      });
      await expect(checkout.cancelOrder({ id: order.id })).rejects.toMatchObject({
        code: "ORDER_INVALID_STATE",
      });
      expect(lookup).not.toHaveBeenCalled();
      expect((await reconfigured.syncOrder({ id: order.id }))?.status).toBe("expired");
      expect(lookup.mock.calls).toHaveLength(1);
      reply = () =>
        ok({ status: 0, orderId: 0, sessionId: order.id, amount: 1000, currency: "PLN" });
      expect(await checkout.syncOrder({ id: order.id })).toMatchObject({
        status: "expired",
        paymentUrl: null,
      });
      expect(await database.store.getOrder(order.id)).toMatchObject({
        status: "pending",
        expiresAt,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("prevents expiry races at dispatch and cancellation, including confirmed recovery", async () => {
    const database = adapter();
    const { checkout } = setup({}, database, driver, merchantId, 900);
    const input = purchase();
    vi.spyOn(database.store, "claimDispatch").mockResolvedValueOnce(null);
    const { id } = await checkout.createOrder(input);
    const past = new Date(Date.now() - 60_000);
    await pool.query("update polr_order set expires_at=$2 where id=$1", [id, past.toISOString()]);
    expect(await database.store.claimDispatch("order", id, "ready")).toBeNull();
    expect(await database.store.setOrderCancelled({ id })).toBeNull();
    const methods: string[] = [];
    reply = (method) => {
      methods.push(method);
      return missing();
    };
    expect(await checkout.createOrder(input)).toMatchObject({
      id,
      status: "expired",
      paymentUrl: null,
    });
    expect((await checkout.syncOrder({ id }))?.status).toBe("expired");
    const attempt = randomUUID();
    await pool.query("update polr_order set dispatch=$2 where id=$1", [id, attempt]);
    expect(await checkout.syncOrder({ id, confirmedUnsentAttempt: attempt })).toMatchObject({
      status: "expired",
      dispatch: attempt,
      paymentUrl: null,
    });
    expect(methods).toEqual(["GET", "GET"]);
    await pool.query("update polr_order set status='expired' where id=$1", [id]);
    expect(
      await database.store.setOrderFailed({ id, attempt: "stale", error: "refused" }),
    ).toBeNull();
    expect(await database.store.setOrderFailed({ id, attempt, error: "refused" })).toMatchObject({
      status: "failed",
    });
  });

  it.each(["dispatch", "cancellation"] as const)(
    "checks the deadline after a row lock delays %s",
    async (operation) => {
      const { store } = adapter();
      const { id } = await setup().checkout.createOrder(purchase());
      const { rows } = await pool.query<{ deadline: string }>(
        `update polr_order
         set dispatch = 'ready', expires_at = timezone('UTC', clock_timestamp()) + interval '3 seconds'
         where id = $1 returning expires_at::text as deadline`,
        [id],
      );
      const { deadline } = rows[0]!;
      const locker = await pool.connect();
      let write: Promise<unknown> | undefined;
      try {
        await locker.query("begin");
        const { rows } = await locker.query<{ pid: number }>(
          "select pg_backend_pid() as pid from polr_order where id = $1 for update",
          [id],
        );
        write =
          operation === "dispatch"
            ? store.claimDispatch("order", id, "ready")
            : store.setOrderCancelled({ id });
        void write.catch(() => undefined);

        await vi.waitFor(
          async () => {
            const { rows: waits } = await pool.query(
              `select exists (
                 select 1 from pg_stat_activity
                 where datname = current_database() and $1 = any(pg_blocking_pids(pid))
               ) as blocked, timezone('UTC', clock_timestamp()) < $2::timestamp as open`,
              [rows[0]!.pid, deadline],
            );
            expect(waits[0]).toEqual({ blocked: true, open: true });
          },
          { interval: 20, timeout: 2_500 },
        );
        await locker.query("select pg_sleep_until($1::timestamp at time zone 'UTC')", [deadline]);
      } finally {
        await locker.query("rollback").finally(() => locker.release());
        await write?.catch(() => undefined);
      }

      expect(await write).toBeNull();
      expect(await store.getOrder(id)).toMatchObject({
        status: "pending",
        dispatch: "ready",
        cancelledAt: null,
      });
    },
  );

  it("returns a cancellation committed while an order.created listener spans the deadline", async () => {
    const base = setup({}, adapter(), driver, merchantId, 900).checkout;
    const checkout = createCheckout({
      ...base.options,
      events: {
        "order.created": async ({ payload: { order } }) => {
          await base.cancelOrder({ id: order.id });
          vi.setSystemTime(order.expiresAt!);
        },
      },
    });
    const post = vi.fn(token);
    reply = post;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      expect(await checkout.createOrder(purchase())).toMatchObject({
        status: "cancelled",
        paymentUrl: null,
      });
      expect(post).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the original remaining time on a delayed first registration and leaves legacy retries timeless", async () => {
    const database = adapter();
    const { checkout } = setup({}, database, driver, merchantId, 900);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    try {
      vi.spyOn(database.store, "claimDispatch").mockResolvedValueOnce(null);
      const input = purchase();
      const deferred = await checkout.createOrder(input);
      expect(deferred).toMatchObject({
        status: "pending",
        paymentUrl: null,
        expiresAt: new Date(start + 900_000),
      });
      const post = vi.fn(token);
      reply = post;
      vi.setSystemTime(start + 300_000);
      const reconfigured = setup({}, adapter(), driver, merchantId, 1800).checkout;
      const recovered = await reconfigured.createOrder(input);
      expect(recovered).toMatchObject({
        id: deferred.id,
        status: "pending",
        expiresAt: deferred.expiresAt,
        paymentUrl: expect.any(String),
      });
      expect(post).toHaveBeenCalledExactlyOnceWith(
        "POST",
        "/transaction/register",
        expect.objectContaining({ timeLimit: 10 }),
      );

      const legacyInput = purchase();
      const legacy = await setup().checkout.createOrder(legacyInput);
      expect(legacy.expiresAt).toBeNull();
      vi.setSystemTime(start + 86_400_000);
      expect(await reconfigured.createOrder(legacyInput)).toEqual(legacy);
      expect(post).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not submit when the clock crosses the deadline while awaiting the dispatch claim", async () => {
    const database = adapter();
    const { checkout } = setup({}, database, driver, merchantId, 900);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    try {
      const claim = database.store.claimDispatch.bind(database.store);
      vi.spyOn(database.store, "claimDispatch").mockImplementationOnce(async (...args) => {
        const attempt = await claim(...args);
        vi.setSystemTime(start + 900_000);
        return attempt;
      });
      const post = vi.fn(token);
      reply = post;
      const order = await checkout.createOrder(purchase());
      expect(order).toMatchObject({ status: "expired", paymentUrl: null });
      expect(await database.store.getOrder(order.id)).toMatchObject({
        dispatch: null,
        error: null,
      });
      expect(post).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles a verified late payment once when the webhook races reconciliation", async () => {
    const database = adapter();
    const paid = vi.fn();
    const settle = vi.spyOn(database.store, "setOrderPaid");
    const { checkout, notify } = setup({ orderPaid: paid }, database, driver, merchantId, 900);
    const { id, expiresAt } = await checkout.createOrder(purchase());
    vi.useFakeTimers({ toFake: ["Date"], now: expiresAt! });
    try {
      expect((await checkout.getOrder(id))?.status).toBe("expired");
      expect((await notify(paymentBody(id, merchantId, { currency: "EUR" }))).status).toBe(409);
      expect((await checkout.getOrder(id))?.paidAt).toBeNull();
      reply = (method) =>
        method === "PUT"
          ? ok({ status: "success" })
          : ok({
              status: 1,
              sessionId: id,
              orderId: transactionId(id),
              amount: 1000,
              currency: "PLN",
            });
      const [notification, reconciled] = await Promise.all([
        notify(payment(id)),
        checkout.syncOrder({ id }),
      ]);
      expect(notification.status).toBe(200);
      expect(reconciled).toMatchObject({
        status: "paid",
        paidAt: expiresAt,
        expiresAt,
        paymentUrl: null,
      });
      const writes = await Promise.all(settle.mock.results.map((call) => call.value));
      expect(writes.filter(Boolean)).toHaveLength(1);
      expect(paid).toHaveBeenCalledWith({
        order: expect.objectContaining({ id, status: "paid", expiresAt, paidAt: expiresAt }),
      });
      expect((await notify(payment(id))).status).toBe(200);
      expect((await notify(paymentBody(id, merchantId, { amount: 999 }))).status).toBe(409);
      expect((await checkout.getOrder(id))?.paidAt).toEqual(expiresAt);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns the late settlement if its webhook arrives before a lost registration response", async () => {
    const { checkout, notify } = setup({}, adapter(), driver, merchantId, 900);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    try {
      const notifications: number[] = [];
      reply = async (method, _path, body) => {
        if (method === "PUT") return ok({ status: "success" });
        vi.setSystemTime(start + 900_001);
        notifications.push((await notify(payment(String(body.sessionId)))).status);
        return { drop: true };
      };
      const input = purchase();
      const order = await checkout.createOrder(input);
      expect(notifications).toEqual([200]);
      expect(order).toMatchObject({
        status: "paid",
        paymentUrl: null,
        expiresAt: new Date(start + 900_000),
      });
      expect(await checkout.createOrder(input)).toEqual(order);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves cancellation history on late settlement and honors an operator return after expiry", async () => {
    const { checkout, notify } = setup({}, adapter(), driver, merchantId, 900);
    const cancelled = await checkout.createOrder(purchase());
    const returned = await checkout.createOrder(purchase());
    await checkout.cancelOrder({ id: cancelled.id, reason: "buyer left" });
    const cancelledAt = (await checkout.getOrder(cancelled.id))!.cancelledAt;
    expect(cancelledAt).toBeInstanceOf(Date);
    const late = new Date(
      Math.max(cancelled.expiresAt!.getTime(), returned.expiresAt!.getTime()) + 1,
    );
    vi.useFakeTimers({ toFake: ["Date"], now: late });
    try {
      expect(await checkout.getOrder(cancelled.id)).toMatchObject({
        status: "cancelled",
        paymentUrl: null,
      });
      expect((await notify(payment(cancelled.id))).status).toBe(200);
      expect(await checkout.getOrder(cancelled.id)).toMatchObject({
        status: "paid",
        paidAt: late,
        expiresAt: cancelled.expiresAt,
        cancelledAt,
        cancelReason: "buyer left",
      });
      reply = () =>
        ok({
          status: 3,
          sessionId: returned.id,
          orderId: transactionId(returned.id),
          amount: 1000,
          currency: "PLN",
        });
      expect(await checkout.syncOrder({ id: returned.id })).toMatchObject({
        status: "returned",
        paidAt: null,
        refundedAmount: 0,
        paymentUrl: null,
      });
      expect((await notify(payment(returned.id))).status).toBe(409);
    } finally {
      vi.useRealTimers();
    }
  });

  it("filters effective status before pagination and keeps legacy rows without a deadline", async () => {
    const database = adapter();
    const providerId = driver + "-expiry-pages";
    const { checkout } = setup({}, database, providerId, merchantId + 2000, 900);
    await checkout.listOrders();
    const createdAt = new Date("2020-01-01T00:00:00Z");
    const future = new Date(Date.now() + 3_600_000);
    const rows = [
      ["5", "pending", null],
      ["4", "pending", createdAt],
      ["3", "paid", createdAt],
      ["2", "expired", null],
      ["1", "pending", future],
    ] as const;
    for (const [suffix, status, expiresAt] of rows)
      await database.store.createOrder({
        id: providerId + suffix,
        providerId,
        status,
        expiresAt,
        createdAt,
        amount: 1000,
        subtotal: 1000,
        currency: "PLN",
        description: "Page fixture",
        customer: purchase().customer,
        paidAt: status === "paid" ? createdAt : null,
        providerData: { paymentUrl: "https://shop.example/pay" },
      });
    for (const [status, suffixes] of [
      ["pending", ["5", "1"]],
      ["expired", ["4", "2"]],
    ] as const) {
      const first = await checkout.listOrders({ status, limit: 1 });
      expect(first.hasMore).toBe(true);
      const second = await checkout.listOrders({
        status,
        limit: 1,
        before: { createdAt, id: first.orders[0]!.id },
      });
      expect(second.hasMore).toBe(false);
      expect(
        [...first.orders, ...second.orders].map((o) => [o.id, o.status, o.paymentUrl]),
      ).toEqual(
        suffixes.map((suffix) => [
          providerId + suffix,
          status,
          status === "pending" ? "https://shop.example/pay" : null,
        ]),
      );
    }
    expect((await checkout.listOrders()).orders.map((order) => order.status)).toEqual([
      "pending",
      "expired",
      "paid",
      "expired",
      "pending",
    ]);
    expect(await checkout.getOrder(providerId + "5")).toMatchObject({
      status: "pending",
      expiresAt: null,
    });

    vi.useFakeTimers({ toFake: ["Date"], now: future.getTime() - 1 });
    try {
      const list = database.store.listOrders.bind(database.store);
      vi.spyOn(database.store, "listOrders").mockImplementationOnce(async (input) => {
        const page = await list(input);
        vi.setSystemTime(future);
        return page;
      });
      const before = { createdAt, id: providerId + "5" };
      const page = await checkout.listOrders({ status: "pending", before });
      expect(page.orders).toHaveLength(1);
      expect(page.orders[0]).toMatchObject({
        id: providerId + "1",
        status: "pending",
        paymentUrl: null,
      });
      expect((await checkout.getOrder(providerId + "1"))?.status).toBe("expired");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects account alias collisions on reads, lists and checkout retries", async () => {
    const { checkout } = setup();
    const input = purchase();
    const order = await checkout.createOrder(input);
    const wrong = setup({}, adapter(), driver, merchantId + 1000).checkout;
    for (const call of [
      () => wrong.getOrder(order.id),
      () => wrong.listRefunds(),
      () => wrong.createOrder(input),
    ])
      await expect(call()).rejects.toMatchObject({ code: "PROVIDER_ACCOUNT_MISMATCH" });
    await expect(
      setup({}, adapter(), driver + "-other").checkout.listOrders(),
    ).rejects.toMatchObject({ code: "PROVIDER_ACCOUNT_MISMATCH" });
  });

  it("does not settle or resubmit a refund when P24 denies a status read", async () => {
    const { checkout, notify } = setup();
    const { id } = await checkout.createOrder(purchase());
    expect((await notify(payment(id))).status).toBe(200);
    reply = () => ok([{ orderId: transactionId(id), sessionId: id, amount: 1000, status: true }]);
    const refund = await checkout.refundOrder({
      id,
      idempotencyKey: randomUUID(),
      amount: "remaining",
    });
    const read = vi.fn(() => ({
      status: 401,
      data: { error: "Incorrect authentication", responseCode: 401 },
    }));
    reply = read;
    await expect(checkout.syncRefund({ id, refundId: refund.refundId })).rejects.toMatchObject({
      code: "PROVIDER_TRANSACTION_FAILED",
    });
    expect((await checkout.getRefund(refund.refundId))?.status).toBe("pending");
    expect(read).toHaveBeenCalledTimes(1);
    expect((await notify(refundEvent(id, refund.refundId, 1000))).status).toBe(200);
    expect((await checkout.getOrder(id))?.refundedAmount).toBe(1000);
  });

  it("reconciles an accepted verify after the payment write fails", async () => {
    const database = adapter();
    const hook = vi.fn();
    const { checkout, notify } = setup({ orderPaid: hook }, database);
    const { id } = await checkout.createOrder(purchase());
    vi.spyOn(database.store, "setOrderPaid").mockRejectedValueOnce(Error("database unavailable"));
    expect((await notify(payment(id))).status).toBe(500);
    expect(hook).not.toHaveBeenCalled();
    const read = vi.fn(() =>
      ok({ sessionId: id, orderId: transactionId(id), status: 2, amount: 1000, currency: "PLN" }),
    );
    reply = read;
    expect((await checkout.syncOrder({ id }))?.status).toBe("paid");
    expect(read).toHaveBeenCalledTimes(1);
    expect((await notify(payment(id))).status).toBe(200);
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it("keeps ambiguous HTTP submission responses pending and sends each intent once", async () => {
    const { checkout } = setup();
    for (const result of [
      { status: 500, data: { code: 500, error: "Unknown error" } },
      ok({}),
      { status: 200, data: { data: { token: "invalid-success" } } },
    ]) {
      const post = vi.fn(() => result);
      reply = post;
      const input = purchase();
      const order = await checkout.createOrder(input);
      expect(order).toMatchObject({ status: "pending", paymentUrl: null });
      expect(await checkout.createOrder(input)).toEqual(order);
      expect(post).toHaveBeenCalledTimes(1);
    }
  });

  it("keeps malformed verify successes and unknown transaction states recoverable", async () => {
    const { checkout, notify } = setup();
    const { id } = await checkout.createOrder(purchase());
    reply = (method) =>
      method === "PUT"
        ? ok({})
        : ok({
            sessionId: id,
            orderId: transactionId(id),
            amount: 1000,
            currency: "PLN",
            status: 42,
          });
    expect((await notify(payment(id))).status).toBe(502);
    expect((await checkout.getOrder(id))?.status).toBe("pending");
    reply = () => ok({ status: "success" });
    expect((await notify(payment(id))).status).toBe(200);
  });

  it("binds a concurrent refund key to one order across the account", async () => {
    const { checkout, notify } = setup();
    const orders = await Promise.all([
      checkout.createOrder(purchase()),
      checkout.createOrder(purchase()),
    ]);
    for (const o of orders) expect((await notify(payment(o.id))).status).toBe(200);
    const post = vi.fn((_method: string, _path: string, body: Record<string, unknown>) =>
      ok((body.refunds as object[]).map((r) => ({ ...r, status: true }))),
    );
    reply = post;
    const key = randomUUID();
    const results = await Promise.allSettled(
      orders.map((o) => checkout.refundOrder({ id: o.id, amount: 200, idempotencyKey: key })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({
      reason: { code: "IDEMPOTENCY_CONFLICT" },
    });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("records both signed amounts and a later operator return without inventing a refund", async () => {
    const { checkout, notify } = setup();
    const { id } = await checkout.createOrder(purchase());
    const body = paymentBody(id, merchantId, { amount: 900 });
    expect((await notify(body)).status).toBe(409);
    const events = await pool.query(
      "select payload,error from polr_webhook_event where provider_id=$1 and payload->>'orderId'=$2",
      [driver, id],
    );
    expect(events.rows).toMatchObject([
      { payload: { originAmount: 1000, amount: 900 }, error: "ORDER_AMOUNT_MISMATCH" },
    ]);
    expect((await notify(payment(id))).status).toBe(200);
    expect(
      (await notify(paymentBody(id, merchantId, { amount: 800, originAmount: 800 }))).status,
    ).toBe(409);
    reply = () =>
      ok({ sessionId: id, orderId: transactionId(id), amount: 1000, currency: "PLN", status: 3 });
    const result = await checkout.syncOrder({ id });
    expect(result).toMatchObject({
      status: "paid",
      refundedAmount: 0,
      providerReturnedAt: expect.any(Date),
    });
    await expect(
      checkout.refundOrder({ id, idempotencyKey: randomUUID(), amount: "remaining" }),
    ).rejects.toMatchObject({ code: "ORDER_NOT_REFUNDABLE" });
    expect((await checkout.listRefunds({ orderId: id })).refunds).toEqual([]);
  });

  it("validates the shipping resolver before persisting a purchase", async () => {
    const { checkout } = setup();
    const shipping = createCheckout({
      ...checkout.options,
      shipping: { resolve: async () => ({ deliverable: true, label: "Delivery" }) as never },
    });
    const input = {
      ...purchase(),
      shipping: { mode: "delivery" as const, coordinates: { lat: 52, lng: 20 } },
    };
    await expect(shipping.createOrder(input)).rejects.toMatchObject({ code: "AMOUNT_INVALID" });
    expect(
      await shipping.options.database.store.getOrderByKey(driver, input.idempotencyKey),
    ).toBeNull();
  });

  it("persists one registration across concurrent retries and rejects a different cart for the key", async () => {
    const { checkout } = setup({}, adapter(), driver, merchantId, 900);
    const alternate = setup({}, adapter(), driver, merchantId, 300).checkout;
    let savedAmount: number | undefined;
    const seen = vi.fn(async (_method: string, _path: string, body: Record<string, unknown>) => {
      savedAmount = (
        await pool.query("select amount from polr_order where id=$1", [body.sessionId])
      ).rows[0]?.amount;
      return token();
    });
    reply = seen;
    const input = purchase();
    const both = await Promise.all([checkout.createOrder(input), alternate.createOrder(input)]);
    expect(both[0].id).toBe(both[1].id);
    const stored = (await checkout.getOrder(both[0].id))!;
    const duration = stored.expiresAt!.getTime() - stored.createdAt.getTime();
    expect([300_000, 900_000]).toContain(duration);
    expect(both.map((order) => order.expiresAt)).toEqual([stored.expiresAt, stored.expiresAt]);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(savedAmount).toBe(1000);
    expect(seen.mock.calls[0]?.[2]).toMatchObject({
      timeLimit: duration / 60_000,
      urlStatus: "https://shop.example/polr/webhook/" + driver,
      urlReturn: "https://shop.example/done/" + both[0].id,
    });
    expect((await checkout.createOrder(input)).paymentUrl).toContain("/trnRequest/test-token");
    await expect(
      checkout.createOrder({ ...input, description: "Different" }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      await setup({}, adapter(), "another-account", 999).checkout.getOrder(both[0].id),
    ).toBeNull();
  });

  it.each(["order", "refund"] as const)(
    "recovers a %s interrupted before or immediately after claiming dispatch",
    async (kind) => {
      for (const afterClaim of [false, true]) {
        const database = adapter();
        const { checkout, notify } = setup({}, database);
        const input = purchase();
        const paid = kind === "refund" ? await checkout.createOrder(input) : null;
        if (paid) expect((await notify(payment(paid.id))).status).toBe(200);
        const claim = database.store.claimDispatch.bind(database.store);
        vi.spyOn(database.store, "claimDispatch").mockImplementationOnce(async (...args) => {
          if (afterClaim) await claim(...args);
          throw Error("process stopped");
        });
        const refundKey = randomUUID();
        const operation = paid
          ? checkout.refundOrder({ id: paid.id, amount: 300, idempotencyKey: refundKey })
          : checkout.createOrder(input);
        await expect(operation).rejects.toThrow("process stopped");
        const row = paid
          ? await database.store.getRefundByKey(driver, refundKey)
          : await database.store.getOrderByKey(driver, input.idempotencyKey);
        expect(row?.dispatch).toBeTruthy();
        let sends = 0;
        reply = (method) => {
          if (method === "GET") return missing();
          sends++;
          return paid
            ? ok([
                { orderId: transactionId(paid.id), sessionId: paid.id, amount: 300, status: true },
              ])
            : token();
        };
        const recovered = setup().checkout;
        const reconcile = (attempt?: string) =>
          paid
            ? recovered.syncRefund({
                id: paid.id,
                refundId: row!.id,
                confirmedUnsentAttempt: attempt,
              })
            : recovered.syncOrder({ id: row!.id, confirmedUnsentAttempt: attempt });
        await reconcile();
        expect(sends).toBe(afterClaim ? 0 : 1);
        if (afterClaim) {
          await reconcile("stale-attempt");
          expect(sends).toBe(0);
          await Promise.all([reconcile(row!.dispatch!), reconcile(row!.dispatch!)]);
        }
        expect(sends).toBe(1);
        reply = (_m, p) => (p.endsWith("/verify") ? ok({ status: "success" }) : token());
      }
    },
  );

  it("returns the same stored refusal on retry without sending another request", async () => {
    const { checkout } = setup();
    const refused = vi.fn(() => ({
      status: 400,
      data: { code: 400, error: "Invalid input data" },
    }));
    reply = refused;
    const input = purchase();
    const order = await checkout.createOrder(input);
    expect(order).toMatchObject({
      status: "failed",
      paymentUrl: null,
      error: "PROVIDER_REQUEST_REJECTED",
    });
    expect(await checkout.createOrder(input)).toEqual(order);
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it("keeps a timed-out registration recoverable without repeating its POST", async () => {
    const { checkout } = setup();
    let release: (() => void) | undefined;
    const stalled = vi.fn(
      () =>
        new Promise<Reply>((resolve) => {
          release = () => resolve(token());
        }),
    );
    reply = stalled;
    try {
      const input = purchase();
      const order = await checkout.createOrder(input);
      expect(order).toMatchObject({ status: "pending", paymentUrl: null });
      expect(await checkout.createOrder(input)).toEqual(order);
      expect(stalled).toHaveBeenCalledTimes(1);
    } finally {
      release?.();
    }
  });

  it("reconciles successful provider replies lost before the local acknowledgment", async () => {
    const database = adapter();
    const { checkout } = setup({}, database);
    const input = purchase();
    const posts = vi.fn(token);
    reply = posts;
    vi.spyOn(database.store, "finishRegistration").mockRejectedValueOnce(Error("storage offline"));
    const uncertain = await checkout.createOrder(input);
    expect(uncertain).toMatchObject({ status: "pending", paymentUrl: null });
    const recovered = setup().checkout;
    const order = await recovered.createOrder(input);
    expect(order.id).toBe(uncertain.id);
    expect(posts).toHaveBeenCalledTimes(1);
    expect(order.paymentUrl).toBeNull();
    reply = () =>
      ok({
        status: 2,
        sessionId: order.id,
        amount: 1000,
        currency: "PLN",
        orderId: transactionId(order.id),
      });
    expect((await recovered.syncOrder({ id: order.id }))?.status).toBe("paid");

    const refundInput = { id: order.id, amount: 400, idempotencyKey: randomUUID() };
    const submit = vi.fn(() =>
      ok([{ orderId: transactionId(order.id), sessionId: order.id, amount: 400, status: true }]),
    );
    reply = submit;
    vi.spyOn(database.store, "finishRefundDispatch").mockRejectedValueOnce(
      Error("storage offline"),
    );
    const uncertainRefund = await checkout.refundOrder(refundInput);
    expect(uncertainRefund.status).toBe("pending");
    const refund = await recovered.refundOrder(refundInput);
    expect(refund.refundId).toBe(uncertainRefund.refundId);
    expect(submit).toHaveBeenCalledTimes(1);
    reply = () =>
      ok({
        orderId: transactionId(order.id),
        sessionId: order.id,
        amount: 1000,
        currency: "PLN",
        refunds: [{ requestId: refund.refundId, amount: 400, status: 1 }],
      });
    await recovered.syncRefund({ id: order.id, refundId: refund.refundId });
    expect((await recovered.getOrder(order.id))?.refundedAmount).toBe(400);
  });

  it("checks remote identity and confirms a lost verify response within the webhook retry", async () => {
    const { checkout, notify } = setup();
    const { id } = await checkout.createOrder(purchase());
    reply = () => ok({ status: 0, sessionId: id, amount: 1000, currency: "PLN", orderId: 0 });
    expect((await checkout.syncOrder({ id }))?.status).toBe("pending");
    reply = () =>
      ok({
        status: 2,
        sessionId: "another-session",
        amount: 1000,
        currency: "PLN",
        orderId: transactionId(id),
      });
    await expect(checkout.syncOrder({ id })).rejects.toMatchObject({ statusCode: 502 });
    expect((await checkout.getOrder(id))?.status).toBe("pending");
    reply = (method) =>
      method === "PUT"
        ? { drop: true }
        : ok({
            status: 2,
            sessionId: id,
            amount: 1000,
            currency: "PLN",
            orderId: transactionId(id),
          });
    expect((await notify(payment(id))).status).toBe(200);
    expect((await checkout.getOrder(id))?.status).toBe("paid");
  });

  it("recovers lost register and verify responses without sending another registration or closing late payments", async () => {
    const orderPaid = vi.fn();
    const { checkout, notify } = setup({ orderPaid });
    const input = purchase();
    const register = vi.fn(() => ({ drop: true }));
    reply = register;
    const order = await checkout.createOrder(input);
    expect(order.paymentUrl).toBeNull();
    await checkout.createOrder(input);
    expect(register).toHaveBeenCalledTimes(1);
    reply = () => missing();
    expect((await checkout.syncOrder({ id: order.id }))?.status).toBe("pending");
    await checkout.cancelOrder({ id: order.id, reason: "buyer left" });
    reply = () => ({ drop: true });
    expect((await notify(payment(order.id))).status).toBeGreaterThanOrEqual(500);
    reply = () =>
      ok({
        status: 2,
        sessionId: order.id,
        amount: 1000,
        currency: "PLN",
        orderId: transactionId(order.id),
      });
    expect(await checkout.syncOrder({ id: order.id })).toMatchObject({
      status: "paid",
      cancelReason: "buyer left",
    });
    expect((await notify(payment(order.id))).status).toBe(200);
    expect(orderPaid).toHaveBeenCalledTimes(1);
  });

  it("replays fulfillment after commit and accepts only its webhook route", async () => {
    const hook = vi.fn().mockRejectedValueOnce(Error("offline")).mockResolvedValue(undefined);
    const { checkout, notify } = setup({ orderPaid: hook });
    const { id } = await checkout.createOrder(purchase());
    expect((await notify("{}")).status).toBe(400);
    expect((await notify("x".repeat(65537))).status).toBe(413);
    expect((await notify(payment(id).replace("order\u0022", "other\u0022"))).status).toBe(401);
    expect(
      (await checkout.handler(new Request("https://shop.example/polr/api/get-order"))).status,
    ).toBe(404);
    expect(
      (await checkout.handler(new Request("https://shop.example/polr/webhook/" + driver))).status,
    ).toBe(405);
    expect((await notify(payment(id))).status).toBe(500);
    expect((await checkout.getOrder(id))?.status).toBe("paid");
    expect((await notify(payment(id))).status).toBe(200);
    expect((await notify(payment(id))).status).toBe(200);
    expect(hook).toHaveBeenCalledTimes(2);
  });

  it("keeps duplicate-request errors ambiguous and releases a definitively refused refund", async () => {
    const { checkout, notify } = setup();
    const { id } = await checkout.createOrder(purchase());
    expect((await notify(payment(id))).status).toBe(200);
    reply = () => ({ status: 400, data: { error: "Request already exists", code: 400 } });
    const one = await checkout.refundOrder({ id, amount: 200, idempotencyKey: randomUUID() });
    expect(one.status).toBe("pending");
    expect((await notify(refundEvent(id, one.refundId, 200, 1))).status).toBe(200);
    reply = () => ({
      status: 409,
      data: {
        code: 409,
        error: [{ orderId: transactionId(id), sessionId: id, amount: 200, status: false }],
      },
    });
    expect(
      (await checkout.refundOrder({ id, amount: 200, idempotencyKey: randomUUID() })).status,
    ).toBe("rejected");
    expect((await checkout.getOrder(id))?.refundedAmount).toBe(0);
  });

  it("recovers an external refund after interruption and rolls back an excessive balance change", async () => {
    const database = adapter();
    const { checkout, notify } = setup({}, database);
    const { id } = await checkout.createOrder(purchase());
    expect((await notify(payment(id))).status).toBe(200);
    vi.spyOn(database.store, "setRefundStatus").mockRejectedValueOnce(Error("stopped"));
    expect((await notify(refundEvent(id, randomUUID(), 600))).status).toBe(500);
    const [external] = (await checkout.listRefunds({ orderId: id })).refunds;
    expect((await checkout.syncRefund({ id, refundId: external!.id }))?.status).toBe("completed");
    expect((await notify(refundEvent(id, randomUUID(), 600))).status).toBeGreaterThanOrEqual(400);
    expect((await checkout.getOrder(id))?.refundedAmount).toBe(600);
    expect((await checkout.listRefunds({ orderId: id, status: "completed" })).refunds).toHaveLength(
      1,
    );
  });

  it("does not submit an unsent local refund that a later external refund made unaffordable", async () => {
    const database = adapter();
    const { checkout, notify } = setup({}, database);
    const { id } = await checkout.createOrder(purchase());
    await expect(
      checkout.refundOrder({ id, amount: 200, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect((await notify(payment(id))).status).toBe(200);
    const key = randomUUID();
    vi.spyOn(database.store, "claimDispatch").mockRejectedValueOnce(Error("interrupted"));
    await expect(checkout.refundOrder({ id, amount: 750, idempotencyKey: key })).rejects.toThrow(
      "interrupted",
    );
    expect((await notify(refundEvent(id, randomUUID(), 400))).status).toBe(200);
    const submit = vi.fn(token);
    reply = submit;
    expect((await checkout.refundOrder({ id, amount: 750, idempotencyKey: key })).status).toBe(
      "rejected",
    );
    expect(submit).not.toHaveBeenCalled();
    expect((await checkout.getOrder(id))?.refundedAmount).toBe(400);
  });

  it("fences stale webhook handlers and distinguishes a live owner from a completed event", async () => {
    const { store } = adapter();
    const event = {
      providerId: driver,
      providerEventId: randomUUID(),
      type: "payment",
      payload: {},
      traceId: "first",
    };
    expect(await store.beginWebhookEvent(event)).toBe("claimed");
    expect(await store.beginWebhookEvent({ ...event, traceId: "second" })).toBe("busy");
    await pool.query(
      "update polr_webhook_event set received_at=now()-interval '6 minutes' where provider_id=$1 and provider_event_id=$2",
      [driver, event.providerEventId],
    );
    expect(await store.beginWebhookEvent({ ...event, traceId: "second" })).toBe("claimed");
    await store.finishWebhookEvent({ ...event, status: "processed" });
    expect(await store.beginWebhookEvent(event)).toBe("busy");
    await store.finishWebhookEvent({ ...event, traceId: "second", status: "processed" });
    expect(await store.beginWebhookEvent(event)).toBe("processed");
  });

  it("serializes partial refunds, reconciles a lost response and applies the remaining balance once", async () => {
    const orderRefunded = vi
      .fn()
      .mockRejectedValueOnce(Error("offline"))
      .mockResolvedValue(undefined);
    const { checkout, notify } = setup({ orderRefunded });
    const { id } = await checkout.createOrder(purchase());
    expect((await notify(payment(id))).status).toBe(200);
    const post = vi.fn(() => ({ drop: true }));
    reply = post;
    const requests = [300, 500].map((amount) => ({ id, amount, idempotencyKey: randomUUID() }));
    const results = await Promise.allSettled(requests.map((r) => checkout.refundOrder(r)));
    const winner = results.findIndex((r) => r.status === "fulfilled");
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    const partial = await checkout.refundOrder(requests[winner]!);
    expect(post).toHaveBeenCalledTimes(1);
    reply = () =>
      ok({
        orderId: transactionId(id),
        sessionId: id,
        currency: "PLN",
        amount: 1000,
        refunds: [{ requestId: partial.refundId, amount: partial.amount, status: 1 }],
      });
    await Promise.all([
      checkout.syncRefund({ id, refundId: partial.refundId }),
      notify(refundEvent(id, partial.refundId, partial.amount)),
    ]);
    expect((await checkout.getOrder(id))?.refundedAmount).toBe(partial.amount);
    const remaining = 1000 - partial.amount;
    reply = () =>
      ok([{ orderId: transactionId(id), sessionId: id, amount: remaining, status: true }]);
    const full = await checkout.refundOrder({
      id,
      amount: "remaining",
      idempotencyKey: randomUUID(),
    });
    const body = refundEvent(id, full.refundId, remaining);
    expect((await notify(body)).status).toBe(500);
    expect(await checkout.getOrder(id)).toMatchObject({ status: "refunded", refundedAmount: 1000 });
    await checkout.syncRefund({ id, refundId: full.refundId });
    expect((await notify(body)).status).toBe(200);
    expect(orderRefunded).toHaveBeenCalledTimes(2);
    expect((await checkout.listRefunds({ orderId: id })).refunds).toHaveLength(2);
  });
});
