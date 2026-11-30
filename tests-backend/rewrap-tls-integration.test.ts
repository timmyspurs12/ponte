/**
 * Phase 2D.2.5A: TLS integration tests for the rewrap worker.
 *
 * These tests exercise the real TLS handshake against a TLS-enabled PostgreSQL
 * server started by the CI job `rewrap-tls-integration` in frontend.yml. They
 * verify the actual node-postgres TLS behaviour, not just the policy logic.
 *
 * Required environment variables:
 * - PONTE_TLS_TEST_DATABASE_URL: connection string with sslmode=verify-full
 *   pointing at the TLS-enabled PostgreSQL (e.g.
 *   postgres://ponte:password@localhost:5434/ponte_test?sslmode=verify-full)
 * - PONTE_TLS_TEST_CA_PATH: path to the trusted CA certificate file
 *
 * When these are absent, the suite skips with an explicit reason.
 *
 * Tests:
 * 1. TLS is accepted with a trusted CA: the connection succeeds and a query
 *    returns the expected principal.
 * 2. An untrusted certificate is rejected: connecting with sslmode=verify-full
 *    but without the correct CA (system store only) fails the TLS handshake.
 *    The failure must be a TLS certificate-validation error (allowlisted code),
 *    not a connection refusal, timeout, or authentication error.
 * 3. A hostname that does not match the certificate SAN is rejected with
 *    ERR_TLS_CERT_ALTNAME_INVALID, while a valid hostname with the same
 *    trusted CA still succeeds.
 * 4. The TLS policy rejects a non-TLS connection string targeting the TLS server.
 */

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { safePool } from "./helpers/safe-pool";
import {
  resolveRewrapWorkerConnectionConfig,
  RewrapWorkerError,
} from "../src/server/rewrap/worker";

/**
 * TLS certificate-validation failure codes surfaced by Node's `tls` module
 * (OpenSSL 3.x, the runtime used by the pinned Node 24) when
 * `rejectUnauthorized: true` and certificate verification fails. These are
 * the only error codes that indicate the TLS handshake was rejected for a
 * certificate reason.
 *
 * Connection refusal (ECONNREFUSED), timeouts (ETIMEDOUT), authentication
 * failures (28P01, 3D000, SASL_*) and any other unrelated error carry a
 * code that is NOT in this set, so they cannot satisfy a certificate-
 * validation assertion.
 */
const TLS_CERT_VALIDATION_FAILURE_CODES = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

const tlsUrl = process.env.PONTE_TLS_TEST_DATABASE_URL;
const caPath = process.env.PONTE_TLS_TEST_CA_PATH;
const provisioned = Boolean(tlsUrl) && Boolean(caPath);

let pool: Pool | undefined;

const skipReason = !provisioned
  ? "PONTE_TLS_TEST_DATABASE_URL or PONTE_TLS_TEST_CA_PATH not set (TLS integration cluster required)"
  : false;

before(async () => {
  if (!provisioned || !tlsUrl || !caPath) return;

  // Build the TLS-enforced Pool config from the connection string. The
  // sslrootcert parameter is appended so the policy loads the trusted CA.
  const urlWithCa = `${tlsUrl}&sslrootcert=${encodeURIComponent(caPath)}`;
  const config = resolveRewrapWorkerConnectionConfig(urlWithCa);

  pool = safePool({
    ...config,
    max: 1,
    connectionTimeoutMillis: 5000,
  });
});

after(async () => {
  await pool?.end().catch(() => {});
  pool = undefined;
});

describe("rewrap worker TLS integration", { skip: skipReason }, () => {
  test("TLS is accepted with a trusted CA and the connection succeeds", async () => {
    if (!pool) throw new Error("pool not initialized");

    const result = await pool.query(
      "SELECT current_user AS current_user, session_user AS session_user",
    );
    const row = result.rows[0] as {
      current_user: string;
      session_user: string;
    };
    assert.equal(row.current_user, "ponte");
    assert.equal(row.session_user, "ponte");
  });

  test("an untrusted certificate is rejected by the TLS handshake", async () => {
    if (!tlsUrl) throw new Error("TLS URL not set");

    // Build a connection string with sslmode=verify-full but NO sslrootcert.
    // The system default CA store does not trust the self-signed test CA,
    // so the TLS handshake must fail.
    const urlWithoutCa = tlsUrl;
    const config = resolveRewrapWorkerConnectionConfig(urlWithoutCa);

    const badPool = safePool({
      ...config,
      max: 1,
      connectionTimeoutMillis: 5000,
    });
    try {
      await assert.rejects(
        () => badPool.query("SELECT 1"),
        (error: unknown) => {
          // Only a TLS certificate-validation failure satisfies this
          // assertion. Connection refusal, timeouts, authentication errors
          // and unrelated failures have a code outside the allowlist and
          // must NOT pass.
          const code = (error as { code?: string })?.code ?? "";
          return TLS_CERT_VALIDATION_FAILURE_CODES.has(code);
        },
      );
    } finally {
      await badPool.end().catch(() => {});
    }
  });

  test("a hostname that does not match the certificate SAN is rejected", async () => {
    if (!tlsUrl || !caPath) throw new Error("TLS URL/CA not set");

    const ca = encodeURIComponent(caPath);

    // Positive control: the trusted CA plus a hostname present in the
    // certificate SAN succeeds, proving the certificate chain is trusted.
    const validUrl = `${tlsUrl}&sslrootcert=${ca}`;
    const validPool = safePool({
      ...resolveRewrapWorkerConnectionConfig(validUrl),
      max: 1,
      connectionTimeoutMillis: 5000,
    });
    try {
      const ok = await validPool.query("SELECT 1");
      assert.equal(ok.rows.length, 1);
    } finally {
      await validPool.end().catch(() => {});
    }

    // Negative: connect to the SAME server via an IP that is NOT in the
    // certificate SAN. The chain is still trusted (same CA), so the
    // handshake passes certificate verification and fails specifically on
    // hostname validation. This proves hostname validation rejects the
    // connection independently of chain trust.
    const mismatchUrl =
      tlsUrl.replace("@localhost:", "@127.0.0.1:") + `&sslrootcert=${ca}`;
    const mismatchPool = safePool({
      ...resolveRewrapWorkerConnectionConfig(mismatchUrl),
      max: 1,
      connectionTimeoutMillis: 5000,
    });
    try {
      await assert.rejects(
        () => mismatchPool.query("SELECT 1"),
        (error: unknown) => {
          const code = (error as { code?: string })?.code ?? "";
          return code === "ERR_TLS_CERT_ALTNAME_INVALID";
        },
      );
    } finally {
      await mismatchPool.end().catch(() => {});
    }
  });

  test("the TLS policy rejects a non-TLS connection string", () => {
    if (!tlsUrl) throw new Error("TLS URL not set");

    // Remove the sslmode parameter to produce a non-TLS connection string.
    const nonTlsUrl = tlsUrl.replace(/[?&]sslmode=[^&]*/, "");
    assert.throws(
      () => resolveRewrapWorkerConnectionConfig(nonTlsUrl),
      (error: unknown) =>
        error instanceof RewrapWorkerError && error.code === "TLS_REQUIRED",
    );
  });

  test("the TLS policy rejects sslmode=disable", () => {
    if (!tlsUrl) throw new Error("TLS URL not set");

    const disableUrl = tlsUrl.replace(/sslmode=verify-full/, "sslmode=disable");
    assert.throws(
      () => resolveRewrapWorkerConnectionConfig(disableUrl),
      (error: unknown) =>
        error instanceof RewrapWorkerError && error.code === "TLS_REQUIRED",
    );
  });
});
