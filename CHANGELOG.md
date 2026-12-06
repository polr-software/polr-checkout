# Changelog

## 0.2.0

- Add an opt-in local payment deadline with `createCheckout({ expiresIn })` in seconds. New orders persist it before registration. Expired sessions stop issuing payment links, and verified late payments can still settle.
- Check the deadline after locking the order row for cancellation or a registration claim.
- Expose `expiresAt: Date | null` in order results, events and hooks. Upgrading from 0.1.0 uses the existing column and preserves null deadlines. Update hand-built results and hook fixtures to include the field.
- Derive the P24 payment timer from the remaining local window. The existing `timeLimit` setting applies to orders without a deadline. See the [expiry semantics](README.md#payment-session-expiry) and [Trepomodori rollout guide](docs/trepomodori-payment-expiry.md).

## 0.1.0

- Replace the built-in order routes and client with a typed server API and a Fetch-compatible webhook handler.
- Require idempotency keys for payments and refunds. Recover interrupted submissions and verify provider notifications before updating balances.
- Bind stored payments to the original provider account and enforce one pending refund per order.
- Support PostgreSQL and Neon HTTP at runtime and publish both packages from the tarballs tested in CI.
- Follow the [0.0.7 upgrade guide](README.md#upgrade-from-007) before updating an existing database or replacing the old order routes.
