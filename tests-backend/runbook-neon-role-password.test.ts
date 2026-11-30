import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/**
 * Phase 1.3.13: the runbook's §20a is the deliverable of the
 * `ponte_app_login` first-password investigation. These structural
 * assertions pin the documented design so a later edit cannot silently
 * reintroduce the incorrect Console-reset assumption or drop the
 * secret-handling boundary.
 *
 * The design itself was verified against Neon's first-party SDK
 * (neondatabase/neon-pkgs, role-access.ts / roles.ts) and the open provider
 * issues neondatabase/neon#12984 and #12986; no Neon project was touched.
 */

const RUNBOOK_PATH = "docs/RENDER_STAGE_A_DEPLOYMENT_RUNBOOK.md";
const runbook = readFileSync(RUNBOOK_PATH, "utf8");

/** The §20a section, isolated for assertions that must not match elsewhere. */
function section20a(): string {
  const start = runbook.indexOf(
    "### 20a. Setting the `ponte_app_login` password",
  );
  assert.notEqual(start, -1, "runbook must contain section 20a");
  const end = runbook.indexOf("\n## 21.", start);
  assert.notEqual(end, -1, "section 20a must end before section 21");
  return runbook.slice(start, end);
}

const section = section20a();

test("section 20a documents the verified blocker for the passwordless SQL-created role", () => {
  // The Console/API reset refuses a role with no password — the exact
  // failure the previous runbook version assumed away.
  assert.match(
    section,
    /cannot update password for role without\s+password/,
    "the Console reset error must be documented",
  );
  assert.match(
    section,
    /The API refuses to reset the\s+password of a role that has none/,
    "the first-party SDK statement must be cited",
  );
  assert.match(
    section,
    /neondatabase\/neon#12984/,
    "the open provider issue must be referenced",
  );
  assert.match(
    section,
    /neondatabase\/neon#12986/,
    "the companion provider issue must be referenced",
  );
  assert.match(
    section,
    /XX000/,
    "the ALTER ROLE COMMIT failure must be documented",
  );
  assert.match(
    section,
    /That assumption is incorrect/,
    "the correction of the previous assumption must be explicit",
  );
});

test("section 20a documents the supported bootstrap-reset-login sequence", () => {
  // Neon's own SDK pattern: create NOLOGIN with a one-time bootstrap
  // password, reset through the API/Console, then enable LOGIN.
  assert.match(
    section,
    /CREATE ROLE <name> NOLOGIN PASSWORD '<bootstrap>'/,
    "the NOLOGIN bootstrap creation must be documented",
  );
  assert.match(
    section,
    /Reset the password through the API\/Console/,
    "the API/Console reset step must be documented",
  );
  assert.match(
    section,
    /ALTER ROLE <name> LOGIN/,
    "the post-reset LOGIN step must be documented",
  );
  assert.match(
    section,
    /the bootstrap value never works as a credential/,
    "the bootstrap-never-functional guarantee must be documented",
  );
});

test("section 20a documents the secret-handling boundary of the bootstrap value", () => {
  assert.match(
    section,
    /may be recorded by Neon statement logging/,
    "the statement-logging exposure of the bootstrap value must be documented",
  );
  assert.match(
    section,
    /store it \*\*only\*\* in\s+the approved secret manager/,
    "the final credential must be bound to the secret manager",
  );
  assert.match(
    section,
    /Never commit, echo, or paste any\s+password/,
    "the no-exposure rule must be documented",
  );
});

test("section 20a forbids substituting a Console/API-created role", () => {
  assert.match(
    section,
    /Do \*\*not\*\* substitute a Console\/API-created role/,
    "the neon_superuser substitution must be explicitly forbidden",
  );
  assert.match(
    section,
    /neon_superuser/,
    "the neon_superuser membership of Console/API-created roles must be named",
  );
});

test("section 20a documents the read-only verification of the final state", () => {
  assert.match(
    section,
    /pg_authid/,
    "the catalogue verification query must be documented",
  );
  assert.match(
    section,
    /rolpassword IS NOT NULL/,
    "the password-presence check must be documented",
  );
  assert.match(
    section,
    /branch-scoped/,
    "the branch scope of the reset must be documented",
  );
});
