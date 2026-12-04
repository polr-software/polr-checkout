# POLR Checkout

Accept one-time payments in your TypeScript app. POLR Checkout stores orders and refunds in your PostgreSQL database and verifies Przelewy24 webhooks.

## Set up checkout

Install `@polr-software/checkout`, `@polr-software/przelewy24` and your database driver. Use `@neondatabase/serverless` for Neon HTTP or `pg` for Node.js PostgreSQL.

Before serving requests, run `migrateDatabase(databaseUrl)` from `@polr-software/checkout/migrations/node-postgres` in a Node.js admin script with `pg` installed. This applies to both database drivers. For an existing 0.0.7 database, follow the [upgrade steps](#upgrade-from-007).

Configure the server-side checkout instance. `APP_URL` is your public app origin. Omit `mode` for live payments and set `posId` if it differs from `merchantId`.

```ts
import { createCheckout } from "@polr-software/checkout";
import { neonHttpDatabase } from "@polr-software/checkout/database/neon-http";
import { przelewy24 } from "@polr-software/przelewy24";

export const checkout = createCheckout({
  database: neonHttpDatabase(process.env.DATABASE_URL!),
  provider: przelewy24({
    merchantId: Number(process.env.PRZELEWY24_MERCHANT_ID!),
    crcKey: process.env.PRZELEWY24_CRC_KEY!,
    apiKey: process.env.PRZELEWY24_API_KEY!,
    mode: "sandbox",
  }),
  appUrl: process.env.APP_URL!,
  returnUrl: "/checkout/success?orderId={ORDER_ID}",
  currency: "PLN",
});
```

In Next.js, expose `POST /polr/webhook/przelewy24`. For other Fetch-compatible runtimes, pass requests on that route to `checkout.handler(request)`.

```ts
// app/polr/[...path]/route.ts
import { polrWebhookHandler } from "@polr-software/checkout/handlers/next";
import { checkout } from "@/lib/checkout";

export const { POST } = polrWebhookHandler(checkout);
```

## Create an order

Authenticate your order endpoints and check ownership. Calculate prices and shipping on the server. Amounts use minor units, so `2499` means PLN 24.99. Store an idempotency key per purchase and reuse it across retries with the same inputs.

```ts
const order = await checkout.createOrder({
  idempotencyKey: basket.checkoutAttemptId,
  description: "Book purchase",
  items: [{ name: "Book", quantity: 1, unitAmount: 2499 }],
  customer: { name: buyer.name, email: buyer.email },
});
if (order.paymentUrl) return Response.redirect(order.paymentUrl, 303);
```

If a pending order has no payment URL, reconcile it using `checkout.syncOrder({ id })`. You can also sync on the buyer’s return. The return URL alone does not confirm payment. `cancelOrder` records a local cancellation. A verified late payment can still move the order to `paid`, so check `cancelledAt` before fulfillment.

## Refund a payment

Use `amount: "remaining"` for the full remaining balance or pass an amount in minor units for a partial refund. Reuse the refund key only for retries of the same refund. Only one locally requested refund per order can be pending at a time.

```ts
const { refundId, status } = await checkout.refundOrder({
  id: orderId,
  idempotencyKey: returnId,
  amount: "remaining",
});
```

Refunds settle asynchronously. Only a confirmed refund increases `refundedAmount`. Use `checkout.syncRefund({ id: orderId, refundId })` to check a pending refund when the webhook is delayed. A lookup error leaves the refund pending until confirmation.

Temporary P24 Sandbox note. If refund lookup returns HTTP 401, wait for the signed webhook and keep the original refund request.

## Handle retries and fulfillment

Use `hooks.orderPaid` for fulfillment and `hooks.orderRefunded` for full returns. A hook can run again after an error or crash. Deduplicate fulfillment by order ID and full returns by refund ID. Use `events` for best-effort analytics or logging.

After an interrupted submission, reconcile the original order or refund by ID. If the previous sender has terminated and the provider confirms it never accepted the request, retry through the sync method with the exact `confirmedUnsentAttempt`. An accepted payment with a lost redirect URL can still settle. A second payable session can charge the buyer twice.

## Upgrade from 0.0.7

Pause old writers, back up the database and rehearse the upgrade on a copy. Run `getUpgradeIssues(pool)` from `@polr-software/checkout/migrations/node-postgres` before applying `migrateDatabase(pool)`. The migrator repeats the check and stops if issues remain.

- Reconcile legacy refund results and totals against provider records. Preserve each request ID and move any reviewed `provider_data.error` to `legacyError`. Include completed refunds in the order total. Leave unconfirmed outcomes pending while you investigate.
- Reconcile duplicate transaction IDs and orphan records against the provider. For a failed order with placeholder transaction ID `"0"`, check the original session before clearing the placeholder.
- Check outstanding historical payment events against your fulfillment records. Perform any missing action idempotently and mark the specific event processed after confirming the result.
- After migrating, bind each historical webhook alias to its original P24 environment, merchant and POS. Keep the old alias for delayed notifications. Fresh databases bind on first use.

Using the verified options for each historical alias, record the account binding before resuming writes.

```ts
const config = przelewy24(verifiedMerchantOptions);
await pool.query("insert into polr_provider_account (provider_id, account_id) values ($1, $2)", [
  config.id,
  config.createAdapter().accountId,
]);
```

Verify balances and bindings before enabling 0.1.0 writers. Replace the old public order routes with authenticated endpoints. Add idempotency keys to creates and refunds, supply a refund amount and handle a nullable payment URL. Drop `closeIfUnpaid` and paginate with `before: { createdAt, id }`. Handle errors via `PolrError.code` and `PolrError.statusCode`. Import database types from `@polr-software/checkout/database` and shipping helpers from `@polr-software/checkout/shipping`.

## Develop locally

Use the Bun version in `package.json`. Run `bun install --frozen-lockfile`, `bun run typecheck`, `bun run test:unit` and `bun run build`.

Run the integration suite against disposable local databases. The suite supplies its own P24 HTTP fixture.

```sh
docker compose -f compose.test.yml up -d --wait
bun run test:integration
docker compose -f compose.test.yml down
```

[Przelewy24 REST API documentation](https://developers.przelewy24.pl/)

## License

MIT.
