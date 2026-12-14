/**
 * Typed failure diagnostics for database role provisioning.
 *
 * Phase 2 executes a long, idempotent plan of `ProvisioningStep` statements
 * against the live catalogue. When one of them fails, the operator needs the
 * phase, the exact step identifier and a diagnostic tag — a PostgreSQL
 * SQLSTATE (`42501`) or a Node.js/network error code (`ECONNREFUSED`) — but
 * the driver's raw error must never reach a log line: it can carry
 * connection detail, and the step's SQL text must never be echoed back.
 *
 * `ProvisioningFailureError` records only four things: the phase, the stage
 * that was executing (`verifyExpectedObjects`, a `ProvisioningStep.id`, or
 * `readProvisioningReport`), a diagnostic tag when the underlying error
 * carries a safely-shaped one, and a sanitized message bounded by
 * `PROVISIONING_FAILURE_MESSAGE_MAX_CHARS`. Every bracketed tag is
 * validated against `DIAGNOSTIC_TAG_PATTERN` — malformed values are
 * omitted, never printed. Driver `detail`, `hint`, `context` and stack
 * traces are never read; SQL parameters and statement text are never part
 * of the error.
 *
 * This module is deliberately dependency-free (no `pg`, no provisioning SQL
 * graph) so `scripts/database-operation-runner.ts` can import it at module
 * scope without loading the fixture graph — the same lazy-import rule the
 * runner applies to the provisioning module itself. Importing this module
 * has no side effects.
 */

/** Hard bound on a displayed provisioning failure message, in characters. */
export const PROVISIONING_FAILURE_MESSAGE_MAX_CHARS = 400;

/** The two ordered provisioning phases this error can describe. */
export type ProvisioningFailurePhase = "phase1" | "phase2";

/** Stage label for a failure inside the `verifyExpectedObjects` preflight. */
export const PROVISIONING_PREFLIGHT_STAGE = "verifyExpectedObjects";

/** Stage label for a failure inside `readProvisioningReport`. */
export const PROVISIONING_REPORT_STAGE = "readProvisioningReport";

/**
 * Sanitize a driver exception message so it is safe to display on a single
 * log line.
 *
 * URL-shaped tokens (connection strings carry credentials) and
 * credential-shaped `key=value` assignments are redacted, long opaque blobs
 * (tokens, keys) are redacted, control characters are collapsed so the
 * result never spans lines, and the result is truncated to
 * `PROVISIONING_FAILURE_MESSAGE_MAX_CHARS`. Driver detail, hint, context and
 * stack fields are never part of the input, and neither are SQL statements
 * or SQL parameters.
 */
export function sanitizeProvisioningFailureMessage(raw: string): string {
  const sanitized = raw
    // Control characters (newlines, tabs, NUL) would break log-line framing.
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    // URL-shaped tokens: postgres://user:password@host:port/database ...
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[redacted-url]")
    // Credential-shaped assignments: password=..., token: ..., etc.
    .replace(
      /\b(password|passwd|pwd|secret|token|api[_-]?key)\b\s*[:=]\s*\S+/gi,
      (_match, key: string) => `${key}=[redacted]`,
    )
    // Long opaque blobs: base64/hex-style runs of 48+ characters.
    .replace(/\b[\w+/-]{48,}={0,2}/g, "[redacted-blob]")
    .trim();
  if (sanitized.length <= PROVISIONING_FAILURE_MESSAGE_MAX_CHARS) {
    return sanitized;
  }
  return `${sanitized.slice(0, PROVISIONING_FAILURE_MESSAGE_MAX_CHARS - 1)}…`;
}

/**
 * Shape of a safe bracketed diagnostic tag (` [TAG]` on a failure line).
 *
 * PostgreSQL SQLSTATEs are five characters (`42501`) and Node.js/network
 * error codes are longer identifiers (`ECONNREFUSED`,
 * `PONTE_DATABASE_POOLING_INVALID`); both — and only — match: non-empty,
 * at most 64 characters, drawn from `A-Z`, `a-z`, `0-9`, `_`, `.` and `-`.
 * A tag is never required to be five characters. Credentials, URLs,
 * control characters, newlines, whitespace and oversized values do not
 * match and are omitted from the line rather than printed.
 */
const DIAGNOSTIC_TAG_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

/** Returns `value` when it is a safe diagnostic tag, otherwise `undefined`. */
function safeDiagnosticTag(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return DIAGNOSTIC_TAG_PATTERN.test(value) ? value : undefined;
}

/**
 * A provisioning run that failed inside one of the three attributed zones of
 * a phase: the `verifyExpectedObjects` preflight, an individual
 * `ProvisioningStep` statement, or the `readProvisioningReport` catalogue
 * read-back.
 *
 * - `phase` records which phase was running (`"phase2"` today).
 * - `stage` is `PROVISIONING_PREFLIGHT_STAGE`, the failing step's `id`, or
 *   `PROVISIONING_REPORT_STAGE` — never SQL text.
 * - `stepId` mirrors `stage` when (and only when) a step statement failed.
 * - `code` is a diagnostic tag extracted from the underlying error: a
 *   PostgreSQL SQLSTATE (five characters, e.g. `42501`) or a Node.js/
 *   network error code (e.g. `ECONNREFUSED`). Only values matching the
 *   safe tag shape are kept — malformed ones are dropped, and a tag is
 *   never required to be five characters.
 * - `safeMessage` is the sanitized, bounded display message; `message`
 *   mirrors it, so even a stray `error.message` log cannot leak an
 *   unsanitized driver message.
 */
export class ProvisioningFailureError extends Error {
  /** The phase that was running when the failure happened. */
  readonly phase: ProvisioningFailurePhase;
  /** The stage that was executing: preflight, a step id, or report. */
  readonly stage: string;
  /** The failing `ProvisioningStep.id`; set only for step failures. */
  readonly stepId: string | undefined;
  /**
   * Diagnostic tag of the underlying error: a PostgreSQL SQLSTATE
   * (`42501`) or a Node.js/network error code (`ECONNREFUSED`), kept only
   * when it matches the safe tag shape; malformed values are dropped.
   */
  readonly code: string | undefined;
  /** Sanitized, bounded display message; empty when none is available. */
  readonly safeMessage: string;

  constructor(
    phase: ProvisioningFailurePhase,
    stage: string,
    options: {
      stepId?: string;
      /** Driver error to extract the diagnostic tag and message from. */
      cause?: unknown;
      /** Explicit message when there is no driver cause (our own text). */
      safeMessage?: string;
    } = {},
  ) {
    const { cause, stepId } = options;
    const code = safeDiagnosticTag((cause as { code?: unknown } | null)?.code);
    let raw = "";
    if (cause instanceof Error) {
      raw = cause.message;
    } else if (typeof cause === "string") {
      raw = cause;
    } else if (typeof options.safeMessage === "string") {
      raw = options.safeMessage;
    }
    const safeMessage = sanitizeProvisioningFailureMessage(raw);
    super(safeMessage);
    this.name = "ProvisioningFailureError";
    this.phase = phase;
    this.stage = stage;
    this.stepId = stepId;
    this.code = code;
    this.safeMessage = safeMessage;
  }

  /**
   * Wraps a cause in a `ProvisioningFailureError` unless it already is one,
   * so attribution never double-wraps an error crossing zone boundaries.
   */
  static wrap(
    phase: ProvisioningFailurePhase,
    stage: string,
    stepId: string | undefined,
    cause: unknown,
  ): ProvisioningFailureError {
    if (cause instanceof ProvisioningFailureError) return cause;
    return new ProvisioningFailureError(phase, stage, { stepId, cause });
  }
}

/** The phase-specific safety tail every failure line ends with. */
const FAILURE_TAILS: Record<ProvisioningFailurePhase, string> = {
  phase1:
    "Roles, memberships and privileges may be partially applied; re-running is safe (every statement no-ops or corrects).",
  phase2:
    "Object privileges may be partially applied; re-running is safe (every statement no-ops or corrects).",
};

/** `"phase2"` → `"2"` for the human-facing line (`Role provisioning phase 2 failed`). */
function phaseLabel(phase: ProvisioningFailurePhase): string {
  return phase.slice("phase".length);
}

/**
 * Compose the single line a caller prints for a provisioning failure.
 *
 * A `ProvisioningFailureError` yields the stage, the diagnostic tag and
 * the sanitized message. Any other error yields only its `reason` tag when
 * it carries a safely-shaped one (the pre-existing contract), otherwise a
 * safely-shaped error code — and never its message, because untyped
 * messages can embed connection detail. Every bracketed tag passes through
 * `safeDiagnosticTag`: malformed values are omitted, never printed, so
 * credentials, URLs, control characters, newlines and oversized values
 * cannot enter the line. Driver detail, hint, context, stack traces, SQL
 * statements and SQL parameters are never read here.
 */
export function provisioningFailureText(
  error: unknown,
  phase: ProvisioningFailurePhase,
): string {
  const tail = FAILURE_TAILS[phase];
  if (error instanceof ProvisioningFailureError) {
    const code = safeDiagnosticTag(error.code);
    const state = code ? ` [${code}]` : "";
    const message = error.safeMessage;
    const detail = message
      ? `: ${message.endsWith(".") ? message : `${message}.`}`
      : ".";
    return `Role provisioning phase ${phaseLabel(error.phase)} failed during ${error.stage}${state}${detail} ${tail}`;
  }
  const tag =
    safeDiagnosticTag((error as { reason?: unknown } | null)?.reason) ??
    safeDiagnosticTag((error as { code?: unknown } | null)?.code);
  return `Role provisioning phase ${phaseLabel(phase)} failed${
    tag ? ` [${tag}]` : ""
  }. ${tail}`;
}
