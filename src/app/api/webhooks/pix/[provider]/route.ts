import { ApiError } from "@/server/errors";
import {
  preauthorizeWebhook,
  processProviderWebhook,
} from "@/server/payments/webhook";
import {
  ProviderConfigError,
  ProviderUnavailableError,
  WebhookAuthError,
  WebhookPayloadError,
} from "@/server/payments/provider";

export const runtime = "nodejs";

/** Server-to-server webhook cap: own bound, 64 KiB (readiness §5.3). */
export const MAX_BODY_BYTES = 64 * 1024;

/**
 * Read the request body incrementally, enforcing MAX_BODY_BYTES *during*
 * streaming: the moment the cumulative size crosses the limit the stream is
 * cancelled and the request rejected, so an unauthenticated sender can never
 * force an unbounded read. `Content-Length` (when present) is only a cheap
 * early reject — never the sole bound, since chunked senders can omit or
 * lie about it. Chunks are concatenated as raw bytes so signature
 * verification sees exactly what was sent.
 */
async function readBoundedBody(request: Request): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const bytes = Number(declared);
    if (Number.isFinite(bytes) && bytes > MAX_BODY_BYTES)
      throw new ApiError(413, "BODY_TOO_LARGE");
  }
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      // Cancel immediately: stop consuming the oversized stream.
      await reader.cancel().catch(() => undefined);
      throw new ApiError(413, "BODY_TOO_LARGE");
    }
    chunks.push(part.value);
  }
  const raw = Buffer.concat(chunks);
  return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
}

/**
 * `POST /api/webhooks/pix/[provider]` — deliberately OUTSIDE `/api/v1`:
 * no session auth, no Idempotency-Key, no same-origin requirement. The only
 * authentication is the provider's own signature, verified by the adapter
 * against the raw body bytes. Exactly HTTP 200 after persistence.
 *
 * Order matters: the fail-closed gates (mode → registry → configuration)
 * run BEFORE the body is read, then the bounded streaming reader, then
 * verification and processing. A 413 or gate rejection performs zero
 * database writes.
 */
async function handler(
  request: Request,
  { params }: { params: Promise<{ provider: string }> },
) {
  const requestId = crypto.randomUUID();
  try {
    const { provider } = await params;
    // Gate before consuming the body: disabled deployments never read
    // unauthenticated bytes (and an oversized body still gets the gate's
    // answer, proving the gate ran first).
    preauthorizeWebhook(provider);
    const raw = await readBoundedBody(request);
    const result = await processProviderWebhook(
      provider,
      raw,
      request.headers,
    );
    // A `deferred` outcome is COMMITTED (durable inbox state — never rolled
    // back to produce this response) but NOT processed: acknowledging it
    // with 200 would tell the provider delivery succeeded and it may never
    // retry, stranding the event. Answer 503 so the provider redelivers the
    // SAME event id, which the atomic deferred re-claim then processes once
    // Phase C has completed; operators have the authenticated D8 recovery
    // endpoint for providers that do not retry.
    if (result.outcome === "deferred")
      return Response.json(
        { error: { code: "WEBHOOK_DEFERRED" }, requestId },
        {
          status: 503,
          headers: {
            "Cache-Control": "no-store",
            "Retry-After": "1",
          },
        },
      );
    return Response.json(
      { data: result, requestId },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    const status =
      error instanceof ApiError
        ? error.status
        : error instanceof WebhookAuthError
          ? 401
          : error instanceof WebhookPayloadError
            ? 400
            : error instanceof ProviderConfigError ||
                error instanceof ProviderUnavailableError
              ? 503
              : 500;
    const code =
      error instanceof ApiError
        ? error.code
        : error instanceof WebhookAuthError
          ? "WEBHOOK_SIGNATURE_INVALID"
          : error instanceof WebhookPayloadError
            ? "INVALID_WEBHOOK_EVENT"
            : error instanceof ProviderConfigError
              ? "PROVIDER_NOT_CONFIGURED"
              : error instanceof ProviderUnavailableError
                ? "PROVIDER_UNAVAILABLE"
                : "INTERNAL_ERROR";
    if (status === 500) console.error("Webhook request failed", requestId, error);
    return Response.json(
      { error: { code }, requestId },
      { status, headers: { "Cache-Control": "no-store" } },
    );
  }
}
export { handler as POST };
