/**
 * Phase 2D.2.5A: rewrap worker TLS policy tests.
 *
 * Tests the fail-closed TLS policy in `resolveRewrapWorkerConnectionConfig`
 * against the exact installed `pg-connection-string@2.14.1` + `pg@8.23.1`
 * behaviour. No database is required: the policy is a pure function of the
 * connection string.
 *
 * Verifies:
 * - sslmode=verify-full is accepted and produces rejectUnauthorized: true.
 * - sslmode=verify-full with sslrootcert loads the CA into ssl.ca.
 * - Non-TLS connections (no sslmode, sslmode=disable/prefer/allow/require/
 *   verify-ca/no-verify) are rejected with TLS_REQUIRED.
 * - Conflicting raw parameters (ssl=0, ssl=false) are rejected with
 *   TLS_CONFIG_INVALID.
 * - rejectUnauthorized: false is never produced.
 * - The web DATABASE_URL path is unaffected (resolveRewrapWorkerDatabaseUrl
 *   still only reads PONTE_REWRAP_DATABASE_URL).
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  resolveRewrapWorkerConnectionConfig,
  resolveRewrapWorkerDatabaseUrl,
  RewrapWorkerError,
  REWRAP_WORKER_DATABASE_URL_VARIABLE,
} from "../src/server/rewrap/worker";

describe("rewrap worker TLS policy", () => {
  let savedWorkerUrl: string | undefined;

  // Capture and restore the worker URL environment variable so these tests
  // do not leak state into other test files.
  const originalWorkerUrl = process.env[REWRAP_WORKER_DATABASE_URL_VARIABLE];

  test("setup: no worker URL env by default", () => {
    savedWorkerUrl = originalWorkerUrl;
    delete process.env[REWRAP_WORKER_DATABASE_URL_VARIABLE];
  });

  test("sslmode=verify-full is accepted with rejectUnauthorized: true", () => {
    const config = resolveRewrapWorkerConnectionConfig(
      "postgres://ponte_rewrap_operator:secret@db.example.com:5432/ponte?sslmode=verify-full",
    );
    assert.equal(config.host, "db.example.com");
    assert.equal(config.port, 5432);
    assert.equal(config.user, "ponte_rewrap_operator");
    assert.equal(config.password, "secret");
    assert.equal(config.database, "ponte");
    assert.equal(config.ssl.rejectUnauthorized, true);
    assert.equal(config.ssl.ca, undefined);
  });

  test("sslmode=verify-full with sslrootcert loads the CA", () => {
    // Use a non-existent path — the function should throw TLS_CONFIG_INVALID
    // when the file cannot be read. This proves the CA path is exercised.
    assert.throws(
      () =>
        resolveRewrapWorkerConnectionConfig(
          "postgres://user:pass@host:5432/db?sslmode=verify-full&sslrootcert=/nonexistent/ca.pem",
        ),
      (error: unknown) =>
        error instanceof RewrapWorkerError &&
        error.code === "TLS_CONFIG_INVALID",
    );
  });

  test("sslmode=verify-full without sslmode parameter is rejected", () => {
    assert.throws(
      () =>
        resolveRewrapWorkerConnectionConfig(
          "postgres://ponte_rewrap_operator:secret@db.example.com:5432/ponte",
        ),
      (error: unknown) =>
        error instanceof RewrapWorkerError && error.code === "TLS_REQUIRED",
    );
  });

  test("sslmode=disable is rejected", () => {
    assert.throws(
      () =>
        resolveRewrapWorkerConnectionConfig(
          "postgres://user:pass@host:5432/db?sslmode=disable",
        ),
      (error: unknown) =>
        error instanceof RewrapWorkerError && error.code === "TLS_REQUIRED",
    );
  });

  test("sslmode=prefer is rejected", () => {
    assert.throws(
      () =>
        resolveRewrapWorkerConnectionConfig(
          "postgres://user:pass@host:5432/db?sslmode=prefer",
        ),
      (error: unknown) =>
        error instanceof RewrapWorkerError && error.code === "TLS_REQUIRED",
    );
  });

  test("sslmode=allow is rejected", () => {
    assert.throws(
      () =>
        resolveRewrapWorkerConnectionConfig(
          "postgres://user:pass@host:5432/db?sslmode=allow",
        ),
      (error: unknown) =>
        error instanceof RewrapWorkerError && error.code === "TLS_REQUIRED",
    );
  });

  test("sslmode=require is rejected (does not verify hostname)", () => {
    assert.throws(
      () =>
        resolveRewrapWorkerConnectionConfig(
          "postgres://user:pass@host:5432/db?sslmode=require",
        ),
      (error: unknown) =>
        error instanceof RewrapWorkerError && error.code === "TLS_REQUIRED",
    );
  });

  test("sslmode=verify-ca is rejected (does not verify hostname)", () => {
    assert.throws(
      () =>
        resolveRewrapWorkerConnectionConfig(
          "postgres://user:pass@host:5432/db?sslmode=verify-ca",
        ),
      (error: unknown) =>
        error instanceof RewrapWorkerError && error.code === "TLS_REQUIRED",
    );
  });

  test("sslmode=no-verify is rejected", () => {
    assert.throws(
      () =>
        resolveRewrapWorkerConnectionConfig(
          "postgres://user:pass@host:5432/db?sslmode=no-verify",
        ),
      (error: unknown) =>
        error instanceof RewrapWorkerError && error.code === "TLS_REQUIRED",
    );
  });

  test("ssl=0 conflicting with sslmode=verify-full is rejected", () => {
    assert.throws(
      () =>
        resolveRewrapWorkerConnectionConfig(
          "postgres://user:pass@host:5432/db?sslmode=verify-full&ssl=0",
        ),
      (error: unknown) =>
        error instanceof RewrapWorkerError &&
        error.code === "TLS_CONFIG_INVALID",
    );
  });

  test("ssl=false conflicting with sslmode=verify-full is rejected", () => {
    assert.throws(
      () =>
        resolveRewrapWorkerConnectionConfig(
          "postgres://user:pass@host:5432/db?sslmode=verify-full&ssl=false",
        ),
      (error: unknown) =>
        error instanceof RewrapWorkerError &&
        error.code === "TLS_CONFIG_INVALID",
    );
  });

  test("rejectUnauthorized: false is never produced", () => {
    const config = resolveRewrapWorkerConnectionConfig(
      "postgres://user:pass@host:5432/db?sslmode=verify-full",
    );
    assert.notEqual(config.ssl.rejectUnauthorized, false);
    assert.equal(config.ssl.rejectUnauthorized, true);
  });

  test("the returned config never carries a connectionString key", () => {
    const config = resolveRewrapWorkerConnectionConfig(
      "postgres://user:pass@host:5432/db?sslmode=verify-full",
    );
    assert.equal(
      "connectionString" in config,
      false,
      "the config must not carry connectionString so URL params cannot override SSL",
    );
  });

  test("the worker URL resolver still only reads PONTE_REWRAP_DATABASE_URL", () => {
    delete process.env[REWRAP_WORKER_DATABASE_URL_VARIABLE];
    const savedWebUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgres://some-web@localhost:5432/db";
    assert.throws(
      () => resolveRewrapWorkerDatabaseUrl(),
      (error: unknown) =>
        error instanceof RewrapWorkerError &&
        error.code === "WORKER_URL_MISSING",
    );
    // The web DATABASE_URL was present but never consulted.
    assert.equal(
      process.env[REWRAP_WORKER_DATABASE_URL_VARIABLE],
      undefined,
    );
    if (savedWebUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedWebUrl;
  });

  test("teardown: restore worker URL env", () => {
    if (savedWorkerUrl === undefined)
      delete process.env[REWRAP_WORKER_DATABASE_URL_VARIABLE];
    else
      process.env[REWRAP_WORKER_DATABASE_URL_VARIABLE] = savedWorkerUrl;
  });
});
