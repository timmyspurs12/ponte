/**
 * Independent TypeScript oracle for the `PONTE_EVIDENCE_OUTBOX_AUDIT_V1`
 * evidence-outbox audit digest (PR-E1).
 *
 * This is a TEST-ONLY cross-check. Production digesting happens entirely
 * inside PostgreSQL: `ponte_evidence_outbox_digest(jsonb)` (migration 019)
 * computes the same bytes with the built-in `sha256(bytea)` so the capture
 * trigger has no Node.js dependency. The two implementations are written
 * independently — this file never reads the SQL body — and the digest suites
 * assert byte-for-byte parity on every vector, on every supported PostgreSQL
 * version.
 *
 * Canonical domain (exact order, eight protected fields of an
 * `evidence_outbox` row state):
 *
 *   1. submission_state        text
 *   2. transaction_hash        bytea
 *   3. confirmed_at            timestamptz
 *   4. confirmed_block_number  numeric
 *   5. confirmed_block_hash    bytea
 *   6. attestor_address        bytea
 *   7. last_failure_class      text
 *   8. last_failure_at         timestamptz
 *
 * Framing per field: `0x00` for JSON null/missing, otherwise
 * `0x01 || u32be(byte_length) || body`. Bodies: UTF-8 text for text fields;
 * raw bytes for bytea fields (the state carries PostgreSQL bytea output — a
 * `\\x`-prefixed hex string, or a Buffer for directly built states);
 * int64be microseconds since 1970-01-01T00:00:00Z for timestamptz, parsed
 * textually from the ISO-8601 string (including its UTC offset) with exact
 * six-digit fractional precision — `Date` is never used as a digest input;
 * minimal canonical ASCII decimal for numeric (no exponent, trailing
 * fractional zeros stripped, negative zero normalized to 0).
 *
 * Frame = domain || field frames; digest = SHA-256(frame).
 */

import { createHash } from "node:crypto";

export const AUDIT_DIGEST_DOMAIN = "PONTE_EVIDENCE_OUTBOX_AUDIT_V1";

/** The eight protected fields, in canonical order. */
export const AUDIT_DIGEST_FIELDS = [
  "submission_state",
  "transaction_hash",
  "confirmed_at",
  "confirmed_block_number",
  "confirmed_block_hash",
  "attestor_address",
  "last_failure_class",
  "last_failure_at",
] as const;

export type AuditDigestField = (typeof AUDIT_DIGEST_FIELDS)[number];

/** One state value: JSON null/undefined, string, or number. */
export type AuditDigestValue = string | number | null | undefined;

/** A row state: the eight protected fields (absent ≡ null). */
export type AuditDigestState = Partial<Record<AuditDigestField, AuditDigestValue>>;

export class AuditDigestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuditDigestError";
  }
}

function u32be(n: number): Buffer {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) {
    throw new AuditDigestError(`u32be out of range: ${n}`);
  }
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

function i64be(n: bigint): Buffer {
  if (n < -0x8000000000000000n || n > 0x7fffffffffffffffn) {
    throw new AuditDigestError(`i64be out of range: ${n}`);
  }
  const b = Buffer.alloc(8);
  b.writeBigInt64BE(n);
  return b;
}

function frame(body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([0x01]), u32be(body.length), body]);
}

function nullFrame(): Buffer {
  return Buffer.from([0x00]);
}

/**
 * Minimal canonical ASCII decimal for a JS number: no exponent, trailing
 * fractional zeros stripped, `-0` normalized to `0`. Mirrors the SQL
 * canonicalizer for every value the vectors and suites exercise; values whose
 * shortest JS representation would need an exponent fail loudly rather than
 * silently diverge.
 */
export function canonicalNumeric(n: number): string {
  if (typeof n !== "number" || !Number.isFinite(n)) {
    throw new AuditDigestError(`non-finite numeric: ${String(n)}`);
  }
  if (Object.is(n, -0)) n = 0;
  let s: string;
  if (Number.isInteger(n)) {
    s = BigInt(n).toString();
  } else {
    s = String(n);
    if (s.includes("e") || s.includes("E")) {
      throw new AuditDigestError(
        `numeric ${s} would require exponent form; canonical decimal only`,
      );
    }
    if (s.includes(".")) {
      s = s.replace(/0+$/, "").replace(/\.$/, "");
    }
  }
  if (s === "" || s.includes("e") || s.includes("E")) {
    throw new AuditDigestError(`not canonical numeric: ${s}`);
  }
  return s;
}

/** Days since 1970-01-01 for a civil (proleptic Gregorian) date. */
function daysFromCivil(y: number, m: number, d: number): number {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const doy =
    Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function daysInMonth(y: number, m: number): number {
  if (m === 2) {
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    return leap ? 29 : 28;
  }
  return [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
}

/**
 * Parse an ISO-8601 timestamp string to exact microseconds since the epoch.
 * Textual component parsing only — `Date` is never involved, so six-digit
 * fractional precision and pre-epoch instants survive unchanged. Accepts the
 * forms PostgreSQL emits inside jsonb (`...+00:00`, `...-04:00`, `...Z`) and
 * the bare `...+00` offset form.
 */
export function parseTimestampMicros(text: string): bigint {
  if (typeof text !== "string" || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T/.test(text)) {
    throw new AuditDigestError(`invalid timestamp: ${JSON.stringify(text)}`);
  }
  let wall = text;
  let offsetSeconds = 0;
  if (/[Zz]$/.test(wall)) {
    wall = wall.slice(0, -1);
  } else {
    let offMatch = wall.match(/([+-][0-9]{2}:[0-9]{2})$/);
    let offText: string;
    let suffixLength: number;
    if (offMatch) {
      offText = offMatch[1];
      suffixLength = offMatch[0].length;
    } else {
      offMatch = wall.match(/([+-][0-9]{2})$/);
      if (!offMatch) {
        throw new AuditDigestError(`timestamp lacks a UTC offset: ${text}`);
      }
      offText = `${offMatch[1]}:00`;
      suffixLength = offMatch[0].length;
    }
    wall = wall.slice(0, wall.length - suffixLength);
    const sign = offText[0] === "-" ? -1 : 1;
    const hours = Number(offText.slice(1, 3));
    const minutes = Number(offText.slice(4, 6));
    if (hours > 23 || minutes > 59) {
      throw new AuditDigestError(`timestamp offset out of range: ${offText}`);
    }
    offsetSeconds = sign * (hours * 3600 + minutes * 60);
  }
  const m = wall.match(
    /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(\.[0-9]+)?$/,
  );
  if (!m) {
    throw new AuditDigestError(`invalid wall-clock timestamp: ${text}`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const fraction = m[7] ?? "";
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new AuditDigestError(`timestamp date out of range: ${text}`);
  }
  if (hour > 23 || minute > 59 || second > 59) {
    throw new AuditDigestError(`timestamp time out of range: ${text}`);
  }
  const fracText = fraction.slice(1); // drop the dot
  if (fracText.length > 6) {
    throw new AuditDigestError(
      `timestamp precision below one microsecond is not supported: ${text}`,
    );
  }
  const fracMicros = fracText === "" ? 0 : Number(fracText.padEnd(6, "0"));
  const days = BigInt(daysFromCivil(year, month, day));
  const secs =
    days * 86400n +
    BigInt(hour * 3600 + minute * 60 + second - offsetSeconds);
  return secs * 1000000n + BigInt(fracMicros);
}

/** Decode a state value to the canonical field body. */
function fieldBody(field: AuditDigestField, value: AuditDigestValue): Buffer {
  if (value === null || value === undefined) {
    return nullFrame();
  }
  if (
    field === "submission_state" ||
    field === "last_failure_class"
  ) {
    if (typeof value !== "string") {
      throw new AuditDigestError(
        `field ${field} must be a string or null, got ${typeof value}`,
      );
    }
    return frame(Buffer.from(value, "utf8"));
  }
  if (
    field === "transaction_hash" ||
    field === "confirmed_block_hash" ||
    field === "attestor_address"
  ) {
    if (Buffer.isBuffer(value)) {
      return frame(value);
    }
    if (typeof value !== "string") {
      throw new AuditDigestError(
        `field ${field} must be a bytea hex string or null, got ${typeof value}`,
      );
    }
    if (!value.startsWith("\\x")) {
      throw new AuditDigestError(
        `field ${field} must use PostgreSQL hex bytea text form (\\x...), got ${JSON.stringify(value)}`,
      );
    }
    const hex = value.slice(2);
    if (hex === "") {
      return frame(Buffer.alloc(0));
    }
    if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
      throw new AuditDigestError(`field ${field} has malformed bytea hex: ${value}`);
    }
    return frame(Buffer.from(hex, "hex"));
  }
  if (field === "confirmed_at" || field === "last_failure_at") {
    if (typeof value !== "string") {
      throw new AuditDigestError(
        `field ${field} must be a timestamp string or null, got ${typeof value}`,
      );
    }
    return frame(i64be(parseTimestampMicros(value)));
  }
  if (field === "confirmed_block_number") {
    if (typeof value !== "number") {
      throw new AuditDigestError(
        `field ${field} must be a number or null, got ${typeof value}`,
      );
    }
    return frame(Buffer.from(canonicalNumeric(value), "utf8"));
  }
  throw new AuditDigestError(`unhandled digest field ${field}`);
}

/** The raw pre-image frame (domain || field frames) for a state. */
export function auditDigestFrame(state: AuditDigestState): Buffer {
  if (state === null || typeof state !== "object" || Array.isArray(state)) {
    throw new AuditDigestError("digest requires a JSON object state");
  }
  const parts: Buffer[] = [Buffer.from(AUDIT_DIGEST_DOMAIN, "utf8")];
  for (const field of AUDIT_DIGEST_FIELDS) {
    parts.push(fieldBody(field, state[field]));
  }
  return Buffer.concat(parts);
}

/** SHA-256 hex digest of the canonical frame for a state. */
export function auditDigest(state: AuditDigestState): string {
  return createHash("sha256").update(auditDigestFrame(state)).digest("hex");
}
