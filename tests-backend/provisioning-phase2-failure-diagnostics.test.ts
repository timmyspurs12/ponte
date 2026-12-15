import { test } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";

import { runDatabaseOperation } from "../scripts/database-operation-runner";
import {
  ANCHOR_CONFIRM_FUNCTION,
  ANCHOR_FUNCTIONS,
  AUDIT_DIGEST_FUNCTION,
  DEK_WRAPPING_FUNCTIONS,
  ROUTING_LOCK_FUNCTIONS,
  TRIGGER_FUNCTIONS,
  applyProvisioningPhase2,
  provisioningPlanPhase2,
  ProvisioningObjectsMissingError,
} from "../src/server/database-provisioning";
import type { ProvisioningReport } from "../src/server/database-provisioning";
import {
  PROVISIONING_FAILURE_MESSAGE_MAX_CHARS,
  PROVISIONING_PREFLIGHT_STAGE,
  PROVISIONING_REPORT_STAGE,
  ProvisioningFailureError,
  provisioningFailureText,
  sanitizeProvisioningFailureMessage,
} from "../src/server/provisioning-failure";

/**
 * Regression suite for Phase 2 provisioning failure diagnostics.
 *
 * Everything here is fakes-only: no pool ever reaches PostgreSQL, no
 * statement is ever executed against a database, and no migration or
 * provisioning plan runs for real. The suite proves that a failed Phase 2
 * step identifies its exact step id and SQLSTATE, that the preflight and
 * the report read-back are attributed separately, that displayed messages
 * are sanitized and bounded to 400 characters, and that credentials, SQL
 * text, SQL parameters and driver detail/hint/context/stack traces are
 * never part of any output — while success lines and the pre-existing
 * untyped failure line stay byte-for-byte unchanged.
 */

const PHASE2_OPTIONS = {
  allowScratchSchemaCreates: false,
  database: "probe",
} as const;

const PHASE2_TAIL =
  "Object privileges may be partially applied; re-running is safe (every statement no-ops or corrects).";

type QueryResult = { rows: unknown[] };

/** A driver-shaped error carrying a SQLSTATE, without any driver-only fields. */
function pgError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

/** Rows for one of the exact-signature function checks in the preflight. */
function functionRows(
  functions: readonly { name: string; args: string; result: string }[],
): QueryResult {
  return {
    rows: functions.map((fn) => ({
      proname: fn.name,
      args: fn.args,
      result: fn.result,
    })),
  };
}

/**
 * Answers every `verifyExpectedObjects` query as if all expected objects
 * exist. Returns `undefined` for anything that is not a preflight query.
 */
function scriptedVerify(sql: string): QueryResult | undefined {
  if (sql.includes("to_regclass")) {
    return { rows: [{ rel: "public.businesses" }] };
  }
  if (sql.includes("proname || '()'")) {
    return {
      rows: TRIGGER_FUNCTIONS.map((fn) => ({
        proname: fn.replace("()", ""),
      })),
    };
  }
  if (sql.includes("pg_get_function_identity_arguments")) {
    if (sql.includes(`= '${ANCHOR_CONFIRM_FUNCTION.name}'`)) {
      return functionRows([ANCHOR_CONFIRM_FUNCTION]);
    }
    if (sql.includes(ROUTING_LOCK_FUNCTIONS[0].name)) {
      return functionRows(ROUTING_LOCK_FUNCTIONS);
    }
    if (sql.includes(DEK_WRAPPING_FUNCTIONS[0].name)) {
      return functionRows(DEK_WRAPPING_FUNCTIONS);
    }
    if (sql.includes(ANCHOR_FUNCTIONS[0].name)) {
      return functionRows(ANCHOR_FUNCTIONS);
    }
    // PR-E1 (migration 019): the digest helper is preflighted by exact
    // signature; answer it as present so the diagnostics cases below reach
    // the step/report failures they actually exercise.
    if (sql.includes(`= '${AUDIT_DIGEST_FUNCTION.name}'`)) {
      return functionRows([
        {
          name: AUDIT_DIGEST_FUNCTION.name,
          args: AUDIT_DIGEST_FUNCTION.args,
          result: "bytea",
        },
      ]);
    }
  }
  return undefined;
}

/** Runs `operation` expecting it to fail; returns the thrown error. */
async function captureFailure(
  run: () => Promise<unknown>,
): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  assert.fail("expected the operation to fail");
}

/** Minimal `Pool` stand-in; the `to_regclass` gate reads as migrated. */
function fakePool(
  respond: (text: string) => { rows?: unknown[] } = () => ({}),
): Pool {
  return {
    connect: async () => {
      throw new Error("connect must not run in these tests");
    },
    query: async (text: string | { text: string }) => {
      const sql = typeof text === "string" ? text : text.text;
      if (sql.includes("to_regclass")) return { rows: [{ present: true }] };
      const result = respond(sql);
      return { rows: result.rows ?? [] };
    },
  } as unknown as Pool;
}

/** A structural provisioning report shaped like the real catalogue read-back. */
function fakeProvisioningReport(
  phase: "phase1" | "phase2",
): ProvisioningReport {
  return {
    phase,
    serverVersionNum: 160000,
    roles: {
      ponte_owner: {
        exists: true,
        canLogin: false,
        superuser: false,
        createdb: false,
        createrole: false,
        replication: false,
        bypassrls: false,
      },
      ponte_app_login: {
        exists: true,
        canLogin: true,
        superuser: false,
        createdb: false,
        createrole: false,
        replication: false,
        bypassrls: false,
      },
    },
    stepsApplied: [1, 2, 3],
  } as unknown as ProvisioningReport;
}

/** Verification stub: no pending migrations, ledger present. */
async function verifyCurrent() {
  return {
    recorded: ["001_foundation"],
    pending: [] as string[],
    ledgerPresent: true,
  };
}

test("diagnostic bounds and stage labels are pinned", () => {
  assert.equal(PROVISIONING_FAILURE_MESSAGE_MAX_CHARS, 400);
  assert.equal(PROVISIONING_PREFLIGHT_STAGE, "verifyExpectedObjects");
  assert.equal(PROVISIONING_REPORT_STAGE, "readProvisioningReport");
});

test("a failed Phase 2 step identifies its exact step id, SQLSTATE and sanitized message", async () => {
  const plan = provisioningPlanPhase2(PHASE2_OPTIONS);
  assert.ok(plan.length > 2, "expected a multi-step Phase 2 plan");
  const target = plan[Math.floor(plan.length / 2)];
  const cause = pgError("42501", "permission denied for schema public");
  // Driver-only fields: reading any of them would leak server internals.
  Object.assign(cause, {
    detail: "DETAIL: role ponte_app_login has no usage on schema public",
    hint: "HINT: GRANT USAGE ON SCHEMA public TO ponte_app_login",
    context: "CONTEXT: PL/pgSQL function inline_code_block line 4",
  });
  cause.stack = "STACK_TOKEN_PHASE2: at Object.query (pg/lib/index.js)";

  const client = {
    query: async (sql: string): Promise<QueryResult> => {
      if (sql === target.sql) throw cause;
      const scripted = scriptedVerify(sql);
      if (scripted) return scripted;
      return { rows: [] };
    },
  };

  const error = await captureFailure(() =>
    applyProvisioningPhase2(client, PHASE2_OPTIONS),
  );
  assert.ok(
    error instanceof ProvisioningFailureError,
    `expected ProvisioningFailureError, got ${String(error)}`,
  );
  assert.equal(error.phase, "phase2");
  assert.equal(error.stage, target.id);
  assert.equal(error.stepId, target.id);
  assert.equal(error.code, "42501");
  assert.equal(error.safeMessage, "permission denied for schema public");
  assert.equal(error.message, error.safeMessage, "message is the safe one");

  const line = provisioningFailureText(error, "phase2");
  assert.equal(
    line,
    `Role provisioning phase 2 failed during ${target.id} [42501]: permission denied for schema public. ${PHASE2_TAIL}`,
  );
  // Never the full statement, SQL parameters, or driver-only fields.
  assert.equal(line.includes(target.sql), false, "no full SQL statement");
  assert.equal(line.includes("DETAIL:"), false, "no driver detail");
  assert.equal(line.includes("HINT:"), false, "no driver hint");
  assert.equal(line.includes("CONTEXT:"), false, "no driver context");
  assert.equal(line.includes("STACK_TOKEN_PHASE2"), false, "no stack trace");
});

test("a preflight query failure is attributed to verifyExpectedObjects", async () => {
  const cause = pgError("55000", "could not obtain lock on relation");
  const client = {
    query: async (sql: string): Promise<QueryResult> => {
      if (sql.includes("to_regclass")) throw cause;
      return scriptedVerify(sql) ?? { rows: [] };
    },
  };

  const error = await captureFailure(() =>
    applyProvisioningPhase2(client, PHASE2_OPTIONS),
  );
  assert.ok(error instanceof ProvisioningFailureError);
  assert.equal(error.phase, "phase2");
  assert.equal(error.stage, PROVISIONING_PREFLIGHT_STAGE);
  assert.equal(error.stepId, undefined, "no step failed");
  assert.equal(error.code, "55000");
  assert.equal(error.safeMessage, "could not obtain lock on relation");
  assert.equal(
    provisioningFailureText(error, "phase2"),
    `Role provisioning phase 2 failed during ${PROVISIONING_PREFLIGHT_STAGE} [55000]: could not obtain lock on relation. ${PHASE2_TAIL}`,
  );
});

test("the missing-objects verdict stays typed and is attributed to the preflight, with a bounded message", async () => {
  // Every preflight query reports the object as absent.
  const client = {
    query: async (sql: string): Promise<QueryResult> => {
      if (sql.includes("to_regclass")) return { rows: [{ rel: null }] };
      if (sql.includes("proname || '()'")) return { rows: [] };
      if (sql.includes("pg_get_function_identity_arguments")) {
        return { rows: [] };
      }
      return { rows: [] };
    },
  };

  const error = await captureFailure(() =>
    applyProvisioningPhase2(client, PHASE2_OPTIONS),
  );
  // The public contract keeps its own class, and it now also attributes.
  assert.ok(
    error instanceof ProvisioningObjectsMissingError,
    `expected ProvisioningObjectsMissingError, got ${String(error)}`,
  );
  assert.ok(error instanceof ProvisioningFailureError);
  assert.equal(error.phase, "phase2");
  assert.equal(error.stage, PROVISIONING_PREFLIGHT_STAGE);
  assert.equal(error.stepId, undefined);
  assert.equal(error.code, undefined, "no driver SQLSTATE for a verdict");
  assert.ok(error.missingTables.length > 0, "missing tables reported");
  assert.ok(error.missingFunctions.length > 0, "missing functions reported");
  assert.ok(
    error.safeMessage.startsWith(
      "Phase 2 object-privilege provisioning refused: expected objects are missing",
    ),
    "message text preserved",
  );
  assert.ok(
    error.safeMessage.length <= PROVISIONING_FAILURE_MESSAGE_MAX_CHARS,
    `bounded message, got ${error.safeMessage.length}`,
  );

  const line = provisioningFailureText(error, "phase2");
  assert.ok(
    line.startsWith(
      `Role provisioning phase 2 failed during ${PROVISIONING_PREFLIGHT_STAGE}: Phase 2 object-privilege provisioning refused`,
    ),
    line,
  );
  assert.ok(line.endsWith(PHASE2_TAIL), line);
  assert.equal(line.includes("to_regclass"), false, "no SQL text");
  assert.equal(line.includes("SELECT"), false, "no SQL text");
});

test("a catalogue read-back failure is attributed to readProvisioningReport, after every step ran", async () => {
  const plan = provisioningPlanPhase2(PHASE2_OPTIONS);
  const cause = pgError("08006", "server closed the connection unexpectedly");
  const seen: string[] = [];
  const client = {
    query: async (sql: string): Promise<QueryResult> => {
      seen.push(sql);
      if (sql.includes("current_setting('server_version_num')")) {
        throw cause;
      }
      const scripted = scriptedVerify(sql);
      if (scripted) return scripted;
      return { rows: [] };
    },
  };

  const error = await captureFailure(() =>
    applyProvisioningPhase2(client, PHASE2_OPTIONS),
  );
  assert.ok(error instanceof ProvisioningFailureError);
  assert.equal(error.phase, "phase2");
  assert.equal(error.stage, PROVISIONING_REPORT_STAGE);
  assert.equal(error.stepId, undefined);
  assert.equal(error.code, "08006");
  assert.equal(error.safeMessage, "server closed the connection unexpectedly");

  const reportIndex = seen.findIndex((sql) =>
    sql.includes("current_setting('server_version_num')"),
  );
  assert.ok(reportIndex !== -1, "the report read-back must have started");
  for (const step of plan) {
    const stepIndex = seen.indexOf(step.sql);
    assert.ok(stepIndex !== -1, `step ${step.id} never ran`);
    assert.ok(
      stepIndex < reportIndex,
      `step ${step.id} must run before the report`,
    );
  }
  assert.equal(
    provisioningFailureText(error, "phase2"),
    `Role provisioning phase 2 failed during ${PROVISIONING_REPORT_STAGE} [08006]: server closed the connection unexpectedly. ${PHASE2_TAIL}`,
  );
});

test("the sanitizer redacts credentials, URLs and blobs and bounds the message to 400 characters", () => {
  const leaky =
    'role "ponte" failed via postgres://ponte:s3cr3t@db.internal:5432/ponte password=hunter2 token=abcdef and more';
  const sanitized = sanitizeProvisioningFailureMessage(leaky);
  assert.equal(sanitized.includes("s3cr3t"), false, "no URL credentials");
  assert.equal(sanitized.includes("hunter2"), false, "no password value");
  assert.equal(sanitized.includes("abcdef"), false, "no token value");
  assert.equal(sanitized.includes("postgres://"), false, "no URL");
  assert.equal(sanitized.includes("[redacted-url]"), true);
  assert.equal(sanitized.includes("password=[redacted]"), true);
  assert.equal(sanitized.includes("token=[redacted]"), true);

  const blob = "A".repeat(80);
  assert.equal(
    sanitizeProvisioningFailureMessage(`key ${blob}`).includes(blob),
    false,
    "long opaque blobs are redacted",
  );

  const withNewlines = sanitizeProvisioningFailureMessage("line1\nline2\ttab");
  assert.equal(withNewlines.includes("\n"), false, "no control characters");
  assert.equal(withNewlines.includes("\t"), false, "no control characters");

  const bounded = sanitizeProvisioningFailureMessage("word ".repeat(300));
  assert.equal(bounded.length, PROVISIONING_FAILURE_MESSAGE_MAX_CHARS);
  assert.ok(bounded.endsWith("…"), "truncated with an ellipsis");
});

test("runDatabaseOperation prints stage, SQLSTATE and the sanitized message for a typed Phase 2 failure", async () => {
  const stage = provisioningPlanPhase2(PHASE2_OPTIONS)[0].id;
  const result = await runDatabaseOperation(
    fakePool(),
    { operation: "provision-roles-phase-2" },
    {
      verifyMigrations: verifyCurrent,
      provisionRoles: async () => {
        throw new ProvisioningFailureError("phase2", stage, {
          stepId: stage,
          cause: pgError("42501", "permission denied for table schema_migrations"),
        });
      },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.lines.length, 1);
  assert.equal(
    result.lines[0],
    `Role provisioning phase 2 failed during ${stage} [42501]: permission denied for table schema_migrations. ${PHASE2_TAIL}`,
  );
  assert.equal(result.lines[0].includes("SELECT"), false, "no SQL text");
});

test("a typed Phase 2 failure never exposes credentials, SQL text or driver-only fields", async () => {
  const plan = provisioningPlanPhase2(PHASE2_OPTIONS);
  const target = plan[1];
  const leakyMessage =
    "permission denied for schema public via postgres://ponte:s3cr3t-hunter2@db.internal:5432/ponte password=sup3r-secret";
  const cause = pgError("42501", leakyMessage);
  Object.assign(cause, {
    detail: "DETAIL: internal relation state",
    hint: "HINT: internal hint",
    context: "CONTEXT: internal context",
  });
  cause.stack = "STACK_TOKEN_LEAK: at Object.query (pg/lib/index.js)";

  const result = await runDatabaseOperation(
    fakePool(),
    { operation: "provision-roles-phase-2" },
    {
      verifyMigrations: verifyCurrent,
      provisionRoles: async () => {
        throw new ProvisioningFailureError("phase2", target.id, {
          stepId: target.id,
          cause,
        });
      },
    },
  );
  assert.equal(result.ok, false);
  const line = result.lines[0];
  assert.ok(
    line.startsWith(`Role provisioning phase 2 failed during ${target.id} [42501]:`),
    line,
  );
  assert.ok(line.includes("[redacted-url]"), line);
  assert.ok(line.includes("password=[redacted]"), line);
  for (const forbidden of [
    "s3cr3t-hunter2",
    "sup3r-secret",
    "postgres://",
    "DETAIL:",
    "HINT:",
    "CONTEXT:",
    "STACK_TOKEN_LEAK",
    target.sql,
  ]) {
    assert.equal(line.includes(forbidden), false, `must not contain ${forbidden}`);
  }
  assert.ok(line.endsWith(PHASE2_TAIL), line);
});

test("an untyped Phase 2 failure keeps the pre-existing reason-tagged line and hides its message", async () => {
  const result = await runDatabaseOperation(
    fakePool(),
    { operation: "provision-roles-phase-2" },
    {
      verifyMigrations: verifyCurrent,
      provisionRoles: async () => {
        const error = new Error(
          'connection to host "db.neon.tech" refused: password authentication failed for user "ponte_app_login"',
        ) as Error & { reason?: string };
        error.reason = "PONTE_DATABASE_POOLING_INVALID";
        throw error;
      },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.lines.length, 1);
  assert.equal(
    result.lines[0],
    `Role provisioning phase 2 failed [PONTE_DATABASE_POOLING_INVALID]. ${PHASE2_TAIL}`,
  );
  assert.equal(result.lines[0].includes("password authentication"), false);
  assert.equal(result.lines[0].includes("db.neon.tech"), false);
});

test("an untyped Phase 2 failure without a reason reports its SQLSTATE and hides its message", async () => {
  const result = await runDatabaseOperation(
    fakePool(),
    { operation: "provision-roles-phase-2" },
    {
      verifyMigrations: verifyCurrent,
      provisionRoles: async () => {
        throw pgError("ECONNREFUSED", "connection refused to db.internal:5432");
      },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.lines.length, 1);
  assert.equal(
    result.lines[0],
    `Role provisioning phase 2 failed [ECONNREFUSED]. ${PHASE2_TAIL}`,
  );
  assert.equal(result.lines[0].includes("connection refused"), false);
  assert.equal(result.lines[0].includes("db.internal"), false);
});

test("a successful Phase 2 run keeps the existing structural output", async () => {
  const result = await runDatabaseOperation(
    fakePool(),
    { operation: "provision-roles-phase-2" },
    {
      verifyMigrations: verifyCurrent,
      provisionRoles: async () => fakeProvisioningReport("phase2"),
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.lines[0], "Role provisioning phase phase2 applied (3 statement(s)).");
  assert.match(result.lines[1], /ponte_owner: present/);
  assert.equal(result.lines[2], "Server version: 160000.");
  for (const line of result.lines) {
    assert.equal(line.includes("password"), false);
    assert.equal(line.includes("postgres://"), false);
  }
});

test("Phase 1 failure output is unchanged", async () => {
  const result = await runDatabaseOperation(
    fakePool(),
    { operation: "provision-roles-phase-1" },
    {
      verifyMigrations: verifyCurrent,
      provisionRoles: async () => {
        throw new Error("phase 1 must keep its own line format");
      },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(
    result.lines[0],
    "Role provisioning phase 1 failed. Roles, memberships and privileges may be partially applied; re-running is safe (every statement no-ops or corrects).",
  );
});

test("safe diagnostic tags are preserved verbatim in the bracket", async () => {
  for (const tag of [
    "PONTE_DATABASE_POOLING_INVALID",
    "42501",
    "ECONNREFUSED",
    "ok-Tag_9.9",
  ]) {
    const result = await runDatabaseOperation(
      fakePool(),
      { operation: "provision-roles-phase-2" },
      {
        verifyMigrations: verifyCurrent,
        provisionRoles: async () => {
          const error = new Error("driver detail") as Error & {
            reason?: string;
          };
          error.reason = tag;
          throw error;
        },
      },
    );
    assert.equal(result.ok, false);
    assert.equal(
      result.lines[0],
      `Role provisioning phase 2 failed [${tag}]. ${PHASE2_TAIL}`,
      `safe tag ${tag} must be preserved`,
    );

    const typed = new ProvisioningFailureError("phase2", "verify-role:probe", {
      stepId: "verify-role:probe",
      cause: pgError(tag, "boom"),
    });
    assert.equal(typed.code, tag, `typed code ${tag} must be preserved`);
    assert.ok(
      provisioningFailureText(typed, "phase2").includes(` [${tag}]`),
      `typed line must contain [${tag}]`,
    );
  }
});

test("a reason carrying newlines or control characters is omitted and cannot inject a line", async () => {
  const result = await runDatabaseOperation(
    fakePool(),
    { operation: "provision-roles-phase-2" },
    {
      verifyMigrations: verifyCurrent,
      provisionRoles: async () => {
        const error = new Error("driver detail") as Error & { reason?: string };
        error.reason = "PONTE_POOL_OK\nINJECTED second line\twith tab";
        throw error;
      },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.lines.length, 1, "no second log line may be injected");
  assert.equal(
    result.lines[0],
    `Role provisioning phase 2 failed. ${PHASE2_TAIL}`,
  );
  assert.equal(result.lines[0].includes("INJECTED"), false);
  assert.equal(result.lines[0].includes("\n"), false);
  assert.equal(result.lines[0].includes("\t"), false);
  assert.equal(result.lines[0].includes("driver detail"), false);
});

test("credentials or URLs embedded in a reason are omitted from the tag", async () => {
  const reasons = [
    "postgres://ponte:s3cr3t@db.internal:5432/ponte",
    "password=hunter2",
    "https://tokens.example/x-abc123",
  ];
  for (const reason of reasons) {
    const result = await runDatabaseOperation(
      fakePool(),
      { operation: "provision-roles-phase-2" },
      {
        verifyMigrations: verifyCurrent,
        provisionRoles: async () => {
          const error = new Error("x") as Error & { reason?: string };
          error.reason = reason;
          throw error;
        },
      },
    );
    assert.equal(result.ok, false);
    assert.equal(
      result.lines[0],
      `Role provisioning phase 2 failed. ${PHASE2_TAIL}`,
      `reason must be omitted: ${reason}`,
    );
    for (const secret of [
      "s3cr3t",
      "hunter2",
      "postgres://",
      "https://",
      "password=",
    ]) {
      assert.equal(
        result.lines[0].includes(secret),
        false,
        `${secret} must not appear for reason ${reason}`,
      );
    }
  }
});

test("oversized reason values are omitted while a 64-character tag is preserved", async () => {
  const run = async (reason: string): Promise<string> => {
    const result = await runDatabaseOperation(
      fakePool(),
      { operation: "provision-roles-phase-2" },
      {
        verifyMigrations: verifyCurrent,
        provisionRoles: async () => {
          const error = new Error("x") as Error & { reason?: string };
          error.reason = reason;
          throw error;
        },
      },
    );
    return result.lines[0];
  };

  const maxTag = "PONTE_OK".padEnd(64, "a");
  assert.equal(maxTag.length, 64);
  assert.equal(
    await run(maxTag),
    `Role provisioning phase 2 failed [${maxTag}]. ${PHASE2_TAIL}`,
    "a 64-character tag is within the bound",
  );

  const oversized = `${maxTag}x`;
  assert.equal(oversized.length, 65);
  assert.equal(
    await run(oversized),
    `Role provisioning phase 2 failed. ${PHASE2_TAIL}`,
    "a 65-character tag is oversized and omitted",
  );
});

test("malformed code values are never rendered as a diagnostic tag", async () => {
  // Typed path: a malformed code is dropped when the error is recorded.
  const cause = pgError("42501", "permission denied for schema public");
  cause.code = "42501; DROP TABLE schema_migrations";
  const typed = new ProvisioningFailureError("phase2", "verify-role:probe", {
    stepId: "verify-role:probe",
    cause,
  });
  assert.equal(typed.code, undefined, "malformed code dropped when recorded");
  const typedLine = provisioningFailureText(typed, "phase2");
  assert.equal(
    typedLine,
    `Role provisioning phase 2 failed during verify-role:probe: permission denied for schema public. ${PHASE2_TAIL}`,
  );
  assert.equal(typedLine.includes("["), false, "no bracketed tag is rendered");
  assert.equal(typedLine.includes("DROP TABLE"), false, "no tag injection");

  // A safely-shaped, non-five-character code survives (Node/network codes).
  const typedNetwork = new ProvisioningFailureError(
    "phase2",
    "verify-role:probe",
    {
      stepId: "verify-role:probe",
      cause: pgError("ECONNREFUSED", "connect ECONNREFUSED"),
    },
  );
  assert.equal(typedNetwork.code, "ECONNREFUSED");
  assert.ok(
    provisioningFailureText(typedNetwork, "phase2").includes(
      " during verify-role:probe [ECONNREFUSED]:",
    ),
  );

  // Untyped path: a malformed error.code is omitted from the line.
  const result = await runDatabaseOperation(
    fakePool(),
    { operation: "provision-roles-phase-2" },
    {
      verifyMigrations: verifyCurrent,
      provisionRoles: async () => {
        const error = new Error("x") as Error & { code?: string };
        error.code = "ECONNREFUSED\n../etc/passwd";
        throw error;
      },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(
    result.lines[0],
    `Role provisioning phase 2 failed. ${PHASE2_TAIL}`,
  );
  assert.equal(result.lines[0].includes("ECONNREFUSED"), false);
  assert.equal(result.lines[0].includes("etc/passwd"), false);
});
