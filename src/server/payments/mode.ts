import "server-only";
import { ApiError } from "../errors";
import type { PaymentsMode } from "../../lib/models";

export type { PaymentsMode };

/**
 * Payment mode switch (D7, docs/PHASE3A_PIX_PROVIDER_READINESS.md §5.4).
 *
 * - `simulation` (default) — the existing simulated confirmation flow,
 *   byte-for-byte unchanged. Charges and webhooks are disabled.
 * - `sandbox` — provider-backed charges and webhooks are enabled and every
 *   browser-triggered simulated confirmation is rejected server-side.
 * - `off` — payment writes are disabled entirely: no simulated confirmation,
 *   no charges, no webhooks. Reads keep working.
 *
 * Fail closed: an unset or empty value means `simulation` (the documented
 * default, matching the workflow's "" ≈ unset convention), but any other
 * unrecognised value raises 503 `PAYMENTS_MODE_INVALID` rather than silently
 * falling back to a mode that might move money.
 */
export function paymentsMode(): PaymentsMode {
  const raw = process.env.PONTE_PAYMENTS_MODE ?? "";
  if (raw === "" || raw === "simulation") return "simulation";
  if (raw === "off" || raw === "sandbox") return raw;
  throw new ApiError(503, "PAYMENTS_MODE_INVALID");
}
