# Changelog

## 0.1.0

- Replace the built-in order routes and client with a typed server API and a Fetch-compatible webhook handler.
- Require idempotency keys for payments and refunds. Recover interrupted submissions and verify provider notifications before updating balances.
- Bind stored payments to the original provider account and enforce one pending refund per order.
- Support PostgreSQL and Neon HTTP at runtime and publish both packages from the tarballs tested in CI.
- Follow the [0.0.7 upgrade guide](README.md#upgrade-from-007) before updating an existing database or replacing the old order routes.
