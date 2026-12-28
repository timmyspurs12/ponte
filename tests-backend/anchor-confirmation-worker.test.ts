import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";

const SCRIPT = [
  "--import",
  "./scripts/server-only-cli-stub.mjs",
  "--import",
  "tsx",
  "scripts/anchor-confirmation-worker.ts",
];

test("confirmation worker refuses without its dedicated confirmer URL (the approval gate refuses first)", () => {
  const result = spawnSync(process.execPath, SCRIPT, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      // Preserve DATABASE_URL from CI when present; it must not be a fallback.
      PONTE_ANCHOR_CONFIRMATION_DATABASE_URL: "",
    },
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, "");
  // The P1 registry approval gate (review finding M-3) runs before the confirmer store is
  // resolved, so the worker refuses on the pending approval and never reads the URL. The
  // missing-URL refusal itself, with no DATABASE_URL fallback, is asserted directly against
  // the store resolver in anchor-confirmation-boundary.test.ts.
  assert.deepEqual(JSON.parse(result.stdout.trim()), {
    event: "confirmation_worker_refused",
    reason: "CONFIG_APPROVAL_PENDING",
  });
});

test("confirmation worker treats extra arguments as a usage error", () => {
  const result = spawnSync(process.execPath, [...SCRIPT, "--enable"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PONTE_ANCHOR_CONFIRMATION_DATABASE_URL: "",
    },
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout.trim()), {
    event: "confirmation_worker_refused",
    reason: "USAGE_NO_ARGUMENTS",
  });
});
