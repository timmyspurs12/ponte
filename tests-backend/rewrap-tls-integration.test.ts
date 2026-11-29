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
 * 3. The TLS policy rejects a non-TLS connection string targeting the TLS server.
 */

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import {
  resolveRewrapWorkerConnectionConfig,
  RewrapWorkerError,
} from "../src/server/rewrap/worker";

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

  pool = new Pool({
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

    const badPool = new Pool({
      ...config,
      max: 1,
      connectionTimeoutMillis: 5000,
    });
    try {
      await assert.rejects(
        () => badPool.query("SELECT 1"),
        (error: unknown) => {
          // The TLS handshake should fail. pg surfaces TLS errors as
          // Error with a message containing "unable to verify" or
          // "certificate" or "self-signed" or "unable to get local".
          const message = (error as Error)?.message ?? "";
          return (
            message.includes("certificate") ||
            message.includes("self-signed") ||
            message.includes("unable to verify") ||
            message.includes("unable to get local") ||
            message.includes("DEPTH_ZERO_SELF_SIGNED") ||
            message.includes("UNABLE_TO_VERIFY") ||
            message.includes("ERR_TLS_CERT_ALTNAME_INVALID") ||
            message.includes("ssl") ||
            (error as { code?: string })?.code !== undefined
          );
        },
      );
    } finally {
      await badPool.end().catch(() => {});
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
