import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyMigrations,
  databaseOperationFailureText,
  listMigrationFiles,
  MIGRATION_COMMIT_STAGE,
  MIGRATION_FAILURE_MESSAGE_MAX_CHARS,
  MIGRATION_PREFLIGHT_STAGE,
  MigrationRunError,
  sanitizeMigrationFailureMessage,
} from "../scripts/migrate";
import type { Pool } from "pg";

/**
 * Failure-diagnostics regression tests for the migration runner.
 *
 * `applyMigrations()` wraps every error that escapes its single transaction
 * in `MigrationRunError`, which records the stage that was executing (the
 * migration filename, `migration-runner-preflight`, or
 * `migration-runner-commit`) plus the PostgreSQL SQLSTATE, and exposes a
 * sanitized message only for SQLSTATE P0001. `databaseOperationFailureText()`
 * is the single line the CLI entry points print.
 *
 * Nothing in this file connects to PostgreSQL: the pool-shaped fake below
 * never reaches the network, mirroring `manual-database-operations.test.ts`.
 * The tests pin four properties the production `migrate` attempt depends on:
 *
 *   1. attribution — a failure names the migration file being executed, or
 *      `migration-runner-preflight` when it fails before the loop;
 *   2. sanitization — P0001 display text can never contain connection
 *      strings, credentials, or opaque blobs, and is length-bounded;
 *   3. rollback — a failed attempt still ends in ROLLBACK, never COMMIT,
 *      and the single-transaction design is untouched;
 *   4. boundary — non-P0001 driver messages are never displayed at all.
 */

/** Minimal `Pool` stand-in that records statements and can fail on demand. */
function scriptedPool(
  failWhen: (sql: string) => boolean,
  cause: unknown,
): { pool: Pool; statements: string[] } {
  const statements: string[] = [];
  const client = {
    query: async (text: string | { text: string }) => {
      const sql = typeof text === "string" ? text : text.text;
      statements.push(sql);
      if (failWhen(sql)) throw cause;
      return { rows: [], rowCount: 0 };
    },
    release: () => {},
  };
  return {
    statements,
    pool: { connect: async () => client } as unknown as Pool,
  };
}

/** The exact two `RAISE EXCEPTION` texts `applyMigrations` preflight emits. */
const PREFLIGHT_ADMIN_OPTION_MESSAGE =
  "Unsupported migration identity: current_user (avnadmin) lacks ADMIN OPTION " +
  "on ponte_dek_rewrap. Migrations 008/009 require the connecting identity to " +
  "be a superuser or an approved non-superuser administrator with ADMIN " +
  "OPTION on ponte_dek_rewrap. ponte_migrator is the application bootstrap " +
  "role and does not qualify.";

test("stage labels and the display bound are pinned", () => {
  assert.equal(MIGRATION_PREFLIGHT_STAGE, "migration-runner-preflight");
  assert.equal(MIGRATION_COMMIT_STAGE, "migration-runner-commit");
  // The bound keeps both real preflight messages whole (322 and ~275
  // characters with substituted values) while hard-capping any log line.
  assert.equal(MIGRATION_FAILURE_MESSAGE_MAX_CHARS, 400);
});

test("a preflight failure is attributed to migration-runner-preflight and rolls back", async () => {
  const cause = Object.assign(new Error(PREFLIGHT_ADMIN_OPTION_MESSAGE), {
    code: "P0001",
  });
  const { pool, statements } = scriptedPool(
    (sql) => sql.includes("Unsupported migration identity"),
    cause,
  );

  let caught: unknown;
  try {
    await applyMigrations(pool);
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof MigrationRunError, "error must be wrapped");
  assert.equal(caught.stage, MIGRATION_PREFLIGHT_STAGE);
  assert.equal(caught.code, "P0001");
  assert.equal(caught.safeMessage, sanitizeMigrationFailureMessage(PREFLIGHT_ADMIN_OPTION_MESSAGE));
  // `message` keeps the raise text (sanitized) so existing assertions on
  // error.message continue to work.
  assert.ok(caught.message.includes("ADMIN OPTION on ponte_dek_rewrap"));

  // Guaranteed rollback: the transaction ends with ROLLBACK, never COMMIT.
  assert.equal(statements.at(-1), "ROLLBACK");
  assert.equal(statements.includes("COMMIT"), false);
  // No migration file body ran: the preflight executes before the loop.
  assert.equal(
    statements.some((sql) => sql.includes("CREATE TABLE payment_intents")),
    false,
    "no migration file may execute before the preflight passes",
  );

  // The displayed line names the stage, the SQLSTATE, and the message.
  const text = databaseOperationFailureText(caught);
  assert.ok(
    text.startsWith(
      "Database operation failed [P0001] during migration-runner-preflight: ",
    ),
    text,
  );
  assert.ok(text.includes("ADMIN OPTION on ponte_dek_rewrap"));
});

test("a mid-chain failure is attributed to the executing migration filename", async () => {
  const cause = Object.assign(
    new Error("anchor_artifact_clearance_one_pending index missing"),
    { code: "P0001" },
  );
  // "Webhook events are append only" first appears in migration 010, so the
  // fake fails while 010 is the file being executed.
  const { pool, statements } = scriptedPool(
    (sql) => sql.includes("Webhook events are append only"),
    cause,
  );

  let caught: unknown;
  try {
    await applyMigrations(pool);
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof MigrationRunError, "error must be wrapped");
  assert.equal(caught.stage, "010_payment_provider_sandbox.sql");
  assert.equal(caught.code, "P0001");
  // The benign raise text is preserved exactly (it fits the bound and
  // triggers no redaction rule).
  assert.equal(
    caught.message,
    "anchor_artifact_clearance_one_pending index missing",
  );

  // Guaranteed rollback even deep into the batch.
  assert.equal(statements.at(-1), "ROLLBACK");
  assert.equal(statements.includes("COMMIT"), false);
  // The failing file's SQL did reach the database (it is what failed).
  assert.ok(
    statements.some((sql) => sql.includes("Webhook events are append only")),
  );

  const text = databaseOperationFailureText(caught);
  assert.ok(
    text.startsWith("Database operation failed [P0001] during "),
    text,
  );
  assert.ok(text.includes("010_payment_provider_sandbox.sql"));
  assert.ok(text.includes("anchor_artifact_clearance_one_pending index missing"));
});

test("a connection failure before the transaction is attributed to the preflight stage", async () => {
  const pool = {
    connect: async () => {
      throw Object.assign(new Error("connection refused"), {
        code: "ECONNREFUSED",
      });
    },
  } as unknown as Pool;

  let caught: unknown;
  try {
    await applyMigrations(pool);
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof MigrationRunError, "error must be wrapped");
  assert.equal(caught.stage, MIGRATION_PREFLIGHT_STAGE);
  assert.equal(caught.code, "ECONNREFUSED");
  // No client was obtained, so no message may be shown and no transaction
  // exists to roll back — the line carries only stage and code.
  assert.equal(caught.safeMessage, "");
  assert.equal(
    databaseOperationFailureText(caught),
    "Database operation failed [ECONNREFUSED] during migration-runner-preflight.",
  );
});

test("post-loop failures are attributed to migration-runner-commit", async () => {
  // P0001 raised by the runner after the migration loop, while issuing the
  // role reset that precedes the final COMMIT. Unlike the previous
  // direct-construction version, this exercises the real stage transition
  // inside applyMigrations().
  const cause = Object.assign(
    new Error(
      "simulated post-loop raise\nRESET refused for postgres://admin:sekrit@db.example.internal:5432/ponte",
    ),
    { code: "P0001" },
  );
  const { pool, statements } = scriptedPool(
    (sql) => sql.startsWith("RESET ROLE"),
    cause,
  );

  let caught: unknown;
  try {
    await applyMigrations(pool);
  } catch (error) {
    caught = error;
  }

  // The runner's wrapper carries the stage, the SQLSTATE, and the
  // sanitized message.
  assert.ok(caught instanceof MigrationRunError, "error must be wrapped");
  assert.equal(caught.stage, MIGRATION_COMMIT_STAGE);
  assert.equal(caught.stage, "migration-runner-commit");
  assert.equal(caught.code, "P0001");
  const expected = sanitizeMigrationFailureMessage(cause.message);
  assert.equal(caught.safeMessage, expected);
  assert.equal(caught.message, expected);
  assert.equal(caught.safeMessage.includes("sekrit"), false);
  assert.equal(caught.safeMessage.includes("\n"), false);
  assert.ok(caught.safeMessage.length <= MIGRATION_FAILURE_MESSAGE_MAX_CHARS);

  // The failure happened strictly after the loop: every migration file was
  // applied and recorded before the role reset was attempted.
  const files = await listMigrationFiles();
  const ledgerInserts = statements.filter((sql) =>
    sql.startsWith("INSERT INTO schema_migrations"),
  ).length;
  assert.equal(ledgerInserts, files.length);

  // ROLLBACK is attempted after the failure and COMMIT never completes.
  assert.equal(statements.at(-1), "ROLLBACK");
  assert.equal(statements.includes("COMMIT"), false);

  // The displayed line names the stage, the SQLSTATE, and the message.
  assert.equal(
    databaseOperationFailureText(caught),
    `Database operation failed [P0001] during migration-runner-commit: ${expected}`,
  );
});

test("sanitizer redacts connection strings and credentials", () => {
  const out = sanitizeMigrationFailureMessage(
    "connect failed for postgres://ponte_app:s3cr3t-pw@db.example.internal:5432/defaultdb while opening the pool",
  );
  assert.equal(out.includes("s3cr3t-pw"), false);
  assert.equal(out.includes("db.example.internal"), false);
  assert.ok(out.includes("[redacted-url]"));

  const cred = sanitizeMigrationFailureMessage(
    "authentication rejected: password=hunter2 for role ponte_app",
  );
  assert.equal(cred.includes("hunter2"), false);
  assert.ok(cred.includes("password=[redacted]"));

  const blob = "A".repeat(64);
  const opaque = sanitizeMigrationFailureMessage(`rejected key ${blob} here`);
  assert.equal(opaque.includes(blob), false);
  assert.ok(opaque.includes("[redacted-blob]"));
});

test("sanitizer collapses control characters and bounds the message", () => {
  const multiline = sanitizeMigrationFailureMessage(
    "first line\nsecond line\tend\u0000",
  );
  assert.equal(multiline.includes("\n"), false);
  assert.equal(multiline.includes("\t"), false);
  assert.equal(multiline.includes("\u0000"), false);
  assert.equal(multiline, "first line second line end");

  // Long but word-like: no token triggers the blob rule, so truncation
  // is what bounds it.
  const long = sanitizeMigrationFailureMessage("word ".repeat(400).trim());
  assert.ok(long.length <= MIGRATION_FAILURE_MESSAGE_MAX_CHARS);
  assert.ok(long.endsWith("…"));
});

test("sanitizer leaves repository raise messages intact", () => {
  assert.equal(
    sanitizeMigrationFailureMessage(PREFLIGHT_ADMIN_OPTION_MESSAGE),
    PREFLIGHT_ADMIN_OPTION_MESSAGE,
  );
  const schemaMessage =
    "Unsupported migration identity: current_user (avnadmin) lacks CREATE " +
    "WITH GRANT OPTION on schema public. Migrations 008/009 require the " +
    "connecting identity to be a superuser or an approved non-superuser " +
    "administrator with schema grant authority (database owner).";
  assert.equal(
    sanitizeMigrationFailureMessage(schemaMessage),
    schemaMessage,
  );
});

test("P0001 display text can never leak a connection string", () => {
  const leaky = Object.assign(
    new Error(
      "raise: node-postgres could not reach postgres://ponte_app:s3cr3t-pw@db.example.internal:5432/defaultdb password=s3cr3t-pw",
    ),
    { code: "P0001" },
  );
  const error = new MigrationRunError("017_anchor_submission_recovery.sql", leaky);
  const text = databaseOperationFailureText(error);

  assert.ok(text.includes("[P0001]"));
  assert.ok(text.includes("017_anchor_submission_recovery.sql"));
  assert.equal(text.includes("s3cr3t-pw"), false);
  assert.equal(text.includes("db.example.internal"), false);
  assert.ok(text.includes("[redacted-url]"));
  assert.ok(error.safeMessage.length <= MIGRATION_FAILURE_MESSAGE_MAX_CHARS);
});

test("non-P0001 failures display no message at all", () => {
  const error = new MigrationRunError(
    "010_payment_provider_sandbox.sql",
    Object.assign(
      new Error("permission denied for schema public password=supersecret"),
      { code: "42501" },
    ),
  );
  const text = databaseOperationFailureText(error);
  assert.equal(
    text,
    "Database operation failed [42501] during 010_payment_provider_sandbox.sql.",
  );
  assert.equal(text.includes("supersecret"), false);
  assert.equal(error.safeMessage, "");
  assert.equal(error.message, "");
});

test("plain driver errors keep the status-quo line", () => {
  assert.equal(
    databaseOperationFailureText(
      Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" }),
    ),
    "Database operation failed [ECONNREFUSED].",
  );
  assert.equal(
    databaseOperationFailureText(new Error("boom")),
    "Database operation failed.",
  );
});
