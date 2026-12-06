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

Use the webhook as the primary source of payment updates and `getOrder` for status pages and polling. Use `checkout.syncOrder({ id })` for targeted reconciliation of the original payment, such as a pending order without a payment URL. Reconciliation can send a ready registration, verify a payment and run hooks. The return URL alone does not confirm payment.

## Payment session expiry

Set `expiresIn` once on the checkout instance, in positive whole seconds. The first insert stores `expiresAt` alongside the order, before registration. A retry with the same idempotency key uses that deadline even after the configuration changes. Omitting `expiresIn` creates orders with a null deadline. Upgrading from 0.1.0 uses the existing `expires_at` column and preserves nulls on historical orders. If your application constructs typed order results or hook fixtures itself, supply `expiresAt: null` for orders without a deadline.

```ts
const checkout = createCheckout({
  ...shopOptions,
  expiresIn: 15 * 60,
  provider: przelewy24(merchantOptions),
});
const { id, status, expiresAt, paymentUrl } = await checkout.createOrder(input);
```

| Status      | Meaning                                                                                                                                                                                                                |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending`   | Awaiting a financial result, with an open or unspecified local deadline. An interrupted submission can have a null payment URL.                                                                                        |
| `expired`   | A pending order reached its local deadline (`now >= expiresAt`), or the stored status was already expired. POLR stops issuing redirects and registering attempts for this order, including manually confirmed retries. |
| `cancelled` | The application explicitly cancelled an open pending order. Calling `cancelOrder` on an expired session gives `ORDER_INVALID_STATE`. POLR retains `cancelledAt` if funds arrive later.                                 |
| `failed`    | A definite registration rejection or a provider-reported failure. A timeout or missing transaction leaves the financial outcome open.                                                                                  |
| `paid`      | POLR accepted a verified payment. Refunds and provider returns retain their existing accounting rules.                                                                                                                 |

`createOrder`, `getOrder`, `syncOrder`, events, hooks and `listOrders` use the effective status. A page filters before applying its cursor and limit and reports status at one instant for that page. A link that reaches its deadline while reading the page is suppressed. Each new page request evaluates the current state. Local expiry requires no polling, write on read or expiry event. Direct database readers can still see stored `pending` and should also check `expires_at`. Custom stores must use `input.asOf` to filter `listOrders` before pagination and enforce the open window atomically when claiming an order dispatch or cancelling it.

**Przelewy24.** The adapter converts the remaining window immediately before registration to whole minutes, rounding up. Choose up to 5,940 seconds for P24. A remaining window over 99 minutes is rejected before submission. With a local deadline, the stored value takes precedence over P24 defaults and per-order `timeLimit`. Without one, the 0.1.0 behavior applies, including `timeLimit: 0` for no P24 time limit. Normal registration returns a token. The extended API has a separate operation with `ttl` for token lifetime (up to 31 days). The provider can still accept payment via a link the buyer already received. P24 sends payment notifications for successful payments only. [P24 registration and notifications](https://developers.przelewy24.pl/index.php?pl=#tag/Transaction-service-API/operation/registerTransaction) · [P24 extended API](https://developers.przelewy24.pl/extended/pl_x_documentation_1.0.yaml)

**Late payments.** Keep the webhook active after expiry or cancellation. A signed notification still goes through verification and amount, currency, account and transaction identity checks. An explicit `syncOrder` can recover the same payment. P24 status `0` or a confirmed missing session leaves the local outcome in place, `1` requires verification, `2` confirms payment and `3` reports a provider return. A valid late payment is booked once and can move the order to `paid`. Use `cancelledAt` and compare `paidAt >= expiresAt` when both dates exist to apply your application's fulfillment or refund policy. `paidAt` records when POLR confirmed the payment. A delayed notification can describe a buyer who paid on time. Persist the application's decision and deduplicate side effects because hooks may run more than once. [P24 transaction API](https://developers.przelewy24.pl/yaml/pl_documentation_1.0.yaml)

For Trepomodori, deploy the fulfillment and refund policy, server-side reconciliation and the unified status page before setting `expiresIn`. [Instrukcja wdrożenia w Trepomodori](docs/trepomodori-payment-expiry.md)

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
