import type { PolrContext } from "../core/context";
import { PolrError } from "../core/errors";
import { handleWebhook } from "./webhook.service";

const maxBodyBytes = 64 * 1024;

export async function webhookResponse(ctx: PolrContext, request: Request): Promise<Response> {
  if (new URL(request.url).pathname !== ctx.webhookPath) return new Response(null, { status: 404 });
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const reader = request.body?.getReader();
  if (!reader) return new Response(null, { status: 400 });
  try {
    let size = 0;
    let body = "";
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBodyBytes) {
        await reader.cancel();
        return new Response(null, { status: 413 });
      }
      body += decoder.decode(value, { stream: true });
    }
    await handleWebhook(ctx, {
      body: body + decoder.decode(),
      headers: Object.fromEntries(request.headers),
    });
    return Response.json({ received: true });
  } catch (error) {
    return new Response(null, { status: error instanceof PolrError ? error.statusCode : 500 });
  } finally {
    reader.releaseLock();
  }
}
