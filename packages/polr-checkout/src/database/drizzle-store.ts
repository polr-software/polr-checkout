import { and, desc, eq, getTableColumns, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { PolrError, POLR_ERROR_CODES } from "../core/errors";
import { order, providerAccount, refund, webhookEvent } from "./schema";
import type {
  BeginWebhookEventInput,
  PolrDatabase,
  PolrDatabaseAdapter,
  PolrStore,
  SetRefundStatusInput,
  SetRefundStatusResult,
} from "./store";

export function drizzleDatabase(db: PolrDatabase): PolrDatabaseAdapter {
  return { store: createDrizzleStore(db) };
}

function lockOpenOrder(id: string, expectedDispatch?: string) {
  // Sample the clock only after locking the row, and reuse that instant for cancellation.
  return sql`(
    with locked_order as materialized (
      select ${order.id}, ${order.expiresAt}
      from ${order}
      where ${and(
        eq(order.id, id),
        eq(order.status, "pending"),
        expectedDispatch === undefined ? undefined : eq(order.dispatch, expectedDispatch),
      )}
      for no key update
    ), checked_order as materialized (
      select id, expires_at, timezone('UTC', clock_timestamp()) as checked_at
      from locked_order
    )
    select id, checked_at from checked_order
    where expires_at is null or expires_at > checked_at
  ) as open_order`;
}

export function createDrizzleStore(db: PolrDatabase): PolrStore {
  return {
    async bindProviderAccount(providerId, accountId) {
      const findBinding = () =>
        db.query.providerAccount.findFirst({
          where: eq(providerAccount.providerId, providerId),
          columns: { accountId: true },
        });
      let binding = await findBinding();
      if (!binding) {
        // Existing installations must identify their historical account during upgrade.
        await db.execute(sql`
        insert into polr_provider_account (provider_id, account_id)
        select ${providerId}, ${accountId} where not exists (
          select 1 from polr_order where provider_id = ${providerId}
          union all select 1 from polr_webhook_event where provider_id = ${providerId}
        ) on conflict do nothing`);
        binding = await findBinding();
      }
      if (binding?.accountId !== accountId)
        throw PolrError.from("CONFLICT", POLR_ERROR_CODES.PROVIDER_ACCOUNT_MISMATCH);
    },

    async getOrderByKey(providerId, key) {
      return (
        (await db.query.order.findFirst({
          where: and(eq(order.providerId, providerId), eq(order.idempotencyKey, key)),
        })) ?? null
      );
    },

    async claimDispatch(kind, id, expected) {
      const table = kind === "order" ? order : refund;
      const attempt = crypto.randomUUID();
      const eligible =
        kind === "order"
          ? sql`${order.id} = (select id from ${lockOpenOrder(id, expected)})`
          : and(eq(refund.id, id), eq(refund.dispatch, expected), eq(refund.status, "pending"));
      const [claimed] = await db
        .update(table)
        .set({ dispatch: attempt })
        .where(eligible)
        .returning({ id: table.id });
      return claimed ? attempt : null;
    },

    async finishRegistration(id, attempt, data, transactionId) {
      await db
        .update(order)
        .set({
          dispatch: null,
          providerData: sql`${order.providerData} || ${JSON.stringify(data)}::jsonb`,
          ...(transactionId
            ? {
                providerTransactionId: sql`coalesce(${order.providerTransactionId}, ${transactionId})`,
              }
            : {}),
        })
        .where(and(eq(order.id, id), eq(order.dispatch, attempt)));
    },

    async finishRefundDispatch(id, attempt) {
      await db
        .update(refund)
        .set({ dispatch: null })
        .where(and(eq(refund.id, id), eq(refund.dispatch, attempt)));
    },

    async acknowledgeHook(id, hook, refundId) {
      if (hook === "paid")
        await db.update(order).set({ paidHookPending: false }).where(eq(order.id, id));
      else if (refundId)
        await db
          .update(order)
          .set({ refundHookId: null })
          .where(and(eq(order.id, id), eq(order.refundHookId, refundId)));
    },

    async createOrder(row) {
      const [stored] = await db
        .insert(order)
        .values(row)
        .onConflictDoNothing({ target: [order.providerId, order.idempotencyKey] })
        .returning();
      if (!stored) {
        const existing =
          row.idempotencyKey && (await this.getOrderByKey(row.providerId, row.idempotencyKey));
        if (existing) return existing;
        throw new Error("Failed to insert order");
      }
      return stored;
    },

    async getOrder(id) {
      const row = await db.query.order.findFirst({ where: eq(order.id, id) });
      return row ?? null;
    },

    async listOrders(input) {
      const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
      const conditions: (SQL | undefined)[] = [eq(order.providerId, input.providerId)];
      const asOf = input.asOf ?? new Date();
      if (input.status === "expired") {
        conditions.push(
          or(
            eq(order.status, "expired"),
            and(eq(order.status, "pending"), lte(order.expiresAt, asOf)),
          ),
        );
      } else if (input.status) {
        conditions.push(eq(order.status, input.status));
        if (input.status === "pending")
          conditions.push(or(isNull(order.expiresAt), gt(order.expiresAt, asOf)));
      }
      if (input.before)
        conditions.push(
          sql`(${order.createdAt}, ${order.id}) < (${input.before.createdAt.toISOString()}::timestamp, ${input.before.id})`,
        );

      const rows = await db
        .select()
        .from(order)
        .where(and(...conditions))
        .orderBy(desc(order.createdAt), desc(order.id))
        .limit(limit + 1);

      const hasMore = rows.length > limit;
      return { orders: hasMore ? rows.slice(0, limit) : rows, hasMore };
    },

    async setOrderCancelled(input) {
      const [updated] = await db
        .update(order)
        .set({
          cancelledAt: sql`open_order.checked_at`,
          cancelReason: input.reason ?? null,
          status: "cancelled",
          updatedAt: sql`open_order.checked_at`,
        })
        .from(lockOpenOrder(input.id))
        .where(sql`${order.id} = open_order.id`)
        .returning(getTableColumns(order));
      return updated ?? null;
    },

    async setOrderFailed(input) {
      const [updated] = await db
        .update(order)
        .set({
          error: input.error,
          dispatch: null,
          ...(input.providerData
            ? {
                providerData: sql`${order.providerData} || ${JSON.stringify(input.providerData)}::jsonb`,
              }
            : {}),
          ...(input.providerTransactionId !== undefined
            ? { providerTransactionId: input.providerTransactionId }
            : {}),
          status: input.returned
            ? sql`case when ${order.paidAt} is null then 'returned' else ${order.status} end`
            : "failed",
          ...(input.returned
            ? {
                providerReturnedAt: sql`coalesce(${order.providerReturnedAt}, timezone('UTC', now()))`,
              }
            : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(order.id, input.id),
            input.returned
              ? sql`${order.providerReturnedAt} is null and (${order.providerTransactionId} is null or ${order.providerTransactionId} = ${input.providerTransactionId ?? null})`
              : inArray(order.status, ["pending", "expired"]),
            input.attempt ? eq(order.dispatch, input.attempt) : undefined,
          ),
        )
        .returning();
      return updated ?? null;
    },

    async setOrderPaid(input) {
      const now = new Date();
      const [updated] = await db
        .update(order)
        .set({
          error: null,
          paidAt: now,
          dispatch: null,
          paidHookPending: input.notify ?? false,
          providerData: sql`${order.providerData} || ${JSON.stringify(input.providerData ?? {})}::jsonb`,
          providerTransactionId: input.providerTransactionId,
          status: "paid",
          updatedAt: now,
        })
        .where(
          and(
            eq(order.id, input.id),
            inArray(order.status, ["pending", "cancelled", "failed", "expired"]),
            sql`(${order.providerTransactionId} is null or ${order.providerTransactionId} = ${input.providerTransactionId})`,
          ),
        )
        .returning();
      return updated ?? null;
    },

    async getRefundByKey(providerId, key) {
      return (
        (await db.query.refund.findFirst({
          where: and(eq(refund.providerId, providerId), eq(refund.idempotencyKey, key)),
        })) ?? null
      );
    },

    async reserveRefund(row, requested) {
      // Lock the order so a concurrent completion cannot leave us using an old balance.
      const balance = sql`amount - refunded_amount`;
      const amount = requested === "remaining" ? balance : sql`${requested}::int`;
      await db.execute(sql`
        with available as (
          select id, currency, ${amount} as value from polr_order
          where id = ${row.orderId} and provider_id = ${row.providerId}
            and provider_returned_at is null and status in ('paid','partially_refunded') and ${amount} between 1 and ${balance}
            and not exists (select 1 from polr_refund where order_id = ${row.orderId} and status = 'pending')
          for update
        )
        insert into polr_refund (id, order_id, provider_id, amount, currency, status, reason,
          idempotency_key, requested_amount, dispatch, status_url, created_at, updated_at)
        select ${row.id}, id, ${row.providerId}, value, currency, 'pending', ${row.reason},
          ${row.idempotencyKey}, ${String(requested)}, 'ready', ${row.statusUrl},
          date_trunc('milliseconds',timezone('UTC',now())), date_trunc('milliseconds',timezone('UTC',now()))
        from available
        on conflict do nothing`);
      return this.getRefundByKey(row.providerId, row.idempotencyKey);
    },

    async createRefund(row) {
      const [stored] = await db
        .insert(refund)
        .values(row)
        .onConflictDoNothing({ target: refund.id })
        .returning();
      if (!stored) {
        const existing = await this.getRefund(row.id);
        if (existing) return existing;
        throw new Error("Failed to insert refund");
      }
      return stored;
    },

    async getRefund(id) {
      const row = await db.query.refund.findFirst({ where: eq(refund.id, id) });
      return row ?? null;
    },

    async listRefunds(input) {
      const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
      const conditions = [eq(refund.providerId, input.providerId)];
      if (input.orderId) conditions.push(eq(refund.orderId, input.orderId));
      if (input.status) conditions.push(eq(refund.status, input.status));
      if (input.before)
        conditions.push(
          sql`(${refund.createdAt}, ${refund.id}) < (${input.before.createdAt.toISOString()}::timestamp, ${input.before.id})`,
        );

      const rows = await db
        .select()
        .from(refund)
        .where(and(...conditions))
        .orderBy(desc(refund.createdAt), desc(refund.id))
        .limit(limit + 1);

      const hasMore = rows.length > limit;
      return { refunds: hasMore ? rows.slice(0, limit) : rows, hasMore };
    },

    async setRefundStatus(input) {
      return setRefundStatus(db, input);
    },

    async beginWebhookEvent(input) {
      return beginWebhookEvent(db, input);
    },

    async finishWebhookEvent(input) {
      const finished = await db
        .update(webhookEvent)
        .set({
          error: input.error ?? null,
          processedAt: new Date(),
          status: input.status,
        })
        .where(
          and(
            eq(webhookEvent.traceId, input.traceId),
            eq(webhookEvent.providerId, input.providerId),
            eq(webhookEvent.providerEventId, input.providerEventId),
          ),
        )
        .returning({ id: webhookEvent.id });
      return finished.length > 0;
    },
  };
}

async function setRefundStatus(
  db: PolrDatabase,
  input: SetRefundStatusInput,
): Promise<SetRefundStatusResult | null> {
  const result = await db.execute(sql`
    with resolved as (
      update polr_refund set status=${input.status}, dispatch=null,
        provider_data=provider_data || ${JSON.stringify(input.providerData ?? {})}::jsonb, updated_at=timezone('UTC',now())
      where id=${input.id} and status='pending'
        and exists (select 1 from polr_order o where o.id=polr_refund.order_id
          and o.paid_at is not null and o.provider_id=polr_refund.provider_id and o.currency=polr_refund.currency)
      returning id,order_id,amount
    ), balance as (
      update polr_order o set
        refunded_amount=o.refunded_amount+r.amount,
        status=case when o.refunded_amount+r.amount=o.amount then 'refunded' else 'partially_refunded' end,
        refund_hook_id=case when ${input.notify ?? false} and o.refunded_amount+r.amount=o.amount then r.id else o.refund_hook_id end,
        updated_at=timezone('UTC',now())
      from resolved r where r.order_id=o.id and ${input.status}='completed'
      returning o.id
    ) select order_id from resolved`);
  if (!result.rows.length) return null;
  const orderId = String(result.rows[0]!.order_id);
  const updatedRefund = await db.query.refund.findFirst({ where: eq(refund.id, input.id) });
  const updatedOrder = await db.query.order.findFirst({ where: eq(order.id, orderId) });
  if (!updatedRefund || !updatedOrder)
    throw PolrError.from("CONFLICT", POLR_ERROR_CODES.ORDER_INVALID_STATE);
  return { refund: updatedRefund, order: updatedOrder };
}

async function beginWebhookEvent(
  db: PolrDatabase,
  input: BeginWebhookEventInput,
): Promise<"claimed" | "processed" | "busy"> {
  const [inserted] = await db
    .insert(webhookEvent)
    .values({
      id: crypto.randomUUID(),
      ...input,
      receivedAt: sql`timezone('UTC',now())`,
      status: "processing",
    })
    .onConflictDoNothing({ target: [webhookEvent.providerId, webhookEvent.providerEventId] })
    .returning({ id: webhookEvent.id });
  if (inserted) return "claimed";
  const retried = await db
    .update(webhookEvent)
    .set({
      error: null,
      processedAt: null,
      receivedAt: sql`timezone('UTC',now())`,
      status: "processing",
      traceId: input.traceId,
    })
    .where(
      and(
        eq(webhookEvent.providerId, input.providerId),
        eq(webhookEvent.providerEventId, input.providerEventId),
        sql`(${webhookEvent.status} = 'failed' OR (${webhookEvent.status} = 'processing' AND ${webhookEvent.receivedAt} < timezone('UTC',now()) - interval '5 minutes'))`,
      ),
    )
    .returning({ id: webhookEvent.id });

  if (retried.length) return "claimed";
  const current = await db.query.webhookEvent.findFirst({
    where: and(
      eq(webhookEvent.providerId, input.providerId),
      eq(webhookEvent.providerEventId, input.providerEventId),
    ),
  });
  return current?.status === "processed" ? "processed" : "busy";
}
