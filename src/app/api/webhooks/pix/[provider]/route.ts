import { ApiError } from "@/server/errors";
import { processProviderWebhook } from "@/server/payments/webhook";
import {
  ProviderConfigError,
  ProviderUnavailableError,
  WebhookAuthError,
  WebhookPayloadError,
} from "@/server/payments/provider";

export const runtime = "nodejs";

/** Server-to-server webhook cap: own bound, 64 KiB (readiness §5.3). */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * `POST /api/webhooks/pix/[provider]` — deliberately OUTSIDE `/api/v1`:
 * no session auth, no Idempotency-Key, no same-origin requirement. The only
 * authentication is the provider's own signature, verified by the adapter
 * against the raw body bytes. Exactly HTTP 200 after persistence.
 */
async function handler(
  request: Request,
  { params }: { params: Promise<{ provider: string }> },
) {
  const requestId = crypto.randomUUID();
  try {
    const { provider } = await params;
    const raw = new Uint8Array(await request.arrayBuffer());
    if (raw.byteLength > MAX_BODY_BYTES)
      throw new ApiError(413, "BODY_TOO_LARGE");
    const result = await processProviderWebhook(
      provider,
      raw,
      request.headers,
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
