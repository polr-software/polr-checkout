import { createCheckout } from "@polr-software/checkout";
import { neonHttpDatabase } from "@polr-software/checkout/database/neon-http";
import { przelewy24 } from "@polr-software/przelewy24";

export default {
  async fetch(request, env) {
    const checkout = createCheckout({
      database: neonHttpDatabase(env.TEST_DATABASE),
      expiresIn: 12 * 60,
      provider: przelewy24({
        merchantId: 123,
        apiKey: "test",
        crcKey: "test-crc",
        apiUrl: "https://processor.invalid",
      }),
      appUrl: "https://shop.invalid",
      returnUrl: "/done",
      logging: { level: "silent" },
    });
    const url = new URL(request.url);
    if (url.pathname.startsWith("/polr/webhook/")) return checkout.handler(request);
    if (url.pathname === "/sync")
      return Response.json(await checkout.syncOrder({ id: url.searchParams.get("id") }));
    const result = await checkout.createOrder({
      idempotencyKey: new URL(request.url).pathname,
      description: "Books",
      items: [{ name: "Book", quantity: 1, unitAmount: 1000 }],
      customer: { email: "reader@example.org", name: "Reader" },
    });
    return Response.json(result);
  },
};
