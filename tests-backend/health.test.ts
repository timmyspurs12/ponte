import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  GET as liveness,
  runtime as livenessRuntime,
} from "../src/app/api/health/live/route";
import {
  GET as readiness,
  runtime as readinessRuntime,
} from "../src/app/api/health/ready/route";
import {
  DATABASE_READINESS_TIMEOUT_MS,
  databaseReadinessResponse,
} from "../src/server/health";
import { pool } from "../src/server/repository";

after(async () => {
  await pool.end();
});

test("health handlers and the committed runtime pin declare the tested Node path", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { engines?: { node?: unknown } };
  const nodeVersion = readFileSync(
    new URL("../.node-version", import.meta.url),
    "utf8",
  ).trim();

  assert.equal(livenessRuntime, "nodejs");
  assert.equal(readinessRuntime, "nodejs");
  assert.equal(nodeVersion, "24.22.1");
  assert.equal(manifest.engines?.node, ">=24.22.1 <25");
});

test("liveness is a generic Node.js process response without database work", async () => {
  assert.equal(livenessRuntime, "nodejs");
  const response = await liveness();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("readiness deadline is 2.5 seconds, below Render's five-second probe limit", () => {
  assert.equal(DATABASE_READINESS_TIMEOUT_MS, 2_500);
});

test("readiness uses the Node.js runtime and succeeds after a minimal database query", async () => {
  assert.equal(readinessRuntime, "nodejs");
  const response = await readiness();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { status: "ready" });
});

test("readiness returns a bounded 503 and logs a structured timeout for a stalled probe", async () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (message?: unknown) => {
    warnings.push(String(message));
  };

  const startedAt = Date.now();
  try {
    const response = await databaseReadinessResponse(
      async () => new Promise<void>(() => {}),
      25,
    );
    const elapsedMs = Date.now() - startedAt;

    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { status: "unavailable" });
    assert.ok(elapsedMs >= 15 && elapsedMs < 1_000);

    assert.equal(warnings.length, 1);
    const event = JSON.parse(warnings[0]) as Record<string, unknown>;
    assert.equal(event.event, "health.database_readiness");
    assert.equal(event.outcome, "unavailable");
    assert.equal(event.reason, "probe_timeout");
    assert.equal(event.timeout_ms, 25);
    assert.equal(typeof event.duration_ms, "number");
  } finally {
    console.warn = originalWarn;
  }
});

test("readiness reports database failure without leaking the driver error", async () => {
  const sensitiveDiagnostic =
    "postgresql://private-user:private-password@private-db.internal:5432/ponte";
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (message?: unknown) => {
    warnings.push(String(message));
  };

  let response: Response;
  try {
    response = await databaseReadinessResponse(async () => {
      throw new Error(sensitiveDiagnostic);
    });
  } finally {
    console.warn = originalWarn;
  }

  const body = await response.text();
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(body, '{"status":"unavailable"}');
  assert.doesNotMatch(body, /postgres|private|password|internal/i);

  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /postgres|private|password|internal/i);
  const event = JSON.parse(warnings[0]) as Record<string, unknown>;
  assert.equal(event.event, "health.database_readiness");
  assert.equal(event.outcome, "unavailable");
  assert.equal(event.reason, "probe_failed");
  assert.equal(event.timeout_ms, DATABASE_READINESS_TIMEOUT_MS);
  assert.equal(typeof event.duration_ms, "number");
});
