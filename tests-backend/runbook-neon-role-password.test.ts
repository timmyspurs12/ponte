import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/**
 * Phase 1.3.15: the runbook's §20a records the owner's STOP decision on the
 * Neon bootstrap-password design. These structural assertions pin the
 * BLOCKED / DO NOT EXECUTE decision so a later edit cannot silently
 * reintroduce the bootstrap procedure as an approved route, drop the
 * statement-logging exposure, or hide the credential-provisioning blocker.
 *
 * The investigation behind the decision was grounded in Neon's first-party
 * SDK (neondatabase/neon-pkgs, role-access.ts / roles.ts) and the open
 * provider issues neondatabase/neon#12984 and #12986; no Neon project was
 * touched. The bootstrap-reset-login sequence itself is NOT APPROVED and NOT
 * TO BE EXECUTED — it is documented in §20a only as a rejected alternative.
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

test("section 20a documents the verified blocker for the provider-managed role password on Neon", () => {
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

test("section 20a explicitly records the owner's STOP decision as BLOCKED / DO NOT EXECUTE", () => {
  assert.match(
    section,
    /BLOCKED: DO NOT EXECUTE/,
    "the section heading must mark the section BLOCKED / DO NOT EXECUTE",
  );
  assert.match(
    section,
    /OWNER DECISION \(Phase 1\.3\.15\)\s+[—-]\s+STOP/,
    "the owner STOP decision must be recorded explicitly",
  );
  assert.match(
    section,
    /NOT APPROVED/,
    "the bootstrap design must be labelled NOT APPROVED",
  );
  assert.match(
    section,
    /NOT TO BE EXECUTED/,
    "the bootstrap design must be labelled NOT TO BE EXECUTED",
  );
});

test("section 20a documents the statement-logging exposure that causes the rejection", () => {
  assert.match(
    section,
    /may be recorded by Neon statement logging/,
    "the statement-logging exposure of the bootstrap value must be documented",
  );
  assert.match(
    section,
    /violates the owner's standing security boundary/,
    "the violation of the no-password-in-SQL/logs boundary must be explicit",
  );
  assert.match(
    section,
    /does \*\*not\*\* treat a\s+temporary NOLOGIN bootstrap password as an acceptable exception/,
    "the temporary NOLOGIN bootstrap password must not be treated as an exception",
  );
});

test("section 20a makes the credential-provisioning blocker and the FINDING 1 → FINDING 2 dependency explicit", () => {
  assert.match(
    section,
    /FINDING 1 remains blocked by FINDING 2/,
    "the dependency of FINDING 1 on FINDING 2 must be explicit",
  );
  assert.match(
    section,
    /Stage A credential provisioning must not proceed/,
    "the provisioning blocker must be explicit",
  );
  assert.match(
    section,
    /No sufficiently documented, compliant alternative is currently available/,
    "the absence of a compliant alternative must be explicit",
  );
});

test("section 20a presents the SDK bootstrap sequence only as a rejected, NOT APPROVED alternative", () => {
  // The sequence is documented (to record the investigation) but must be
  // unmistakably labelled as rejected, not as a supported route.
  assert.match(
    section,
    /Rejected alternative — NOT APPROVED, NOT TO BE EXECUTED/,
    "the bootstrap sequence must be introduced as a rejected alternative",
  );
  assert.match(
    section,
    /CREATE ROLE <name> NOLOGIN PASSWORD '<bootstrap>'/,
    "the NOLOGIN bootstrap creation must be documented as the rejected sequence",
  );
  assert.match(
    section,
    /ALTER ROLE <name> LOGIN/,
    "the post-reset LOGIN step must be documented as part of the rejected sequence",
  );
  assert.match(
    section,
    /NOT APPROVED and NOT TO\s+BE EXECUTED/,
    "the rejected sequence must be labelled NOT APPROVED and NOT TO BE EXECUTED",
  );
});

test("section 20a contains no operational instructions recommending the rejected bootstrap design", () => {
  // The bootstrap procedure must not be presented as an endorsed, supported,
  // or safe route to follow. These phrases marked the previous approved
  // framing and must not reappear.
  assert.doesNotMatch(
    section,
    /The supported pattern/,
    "the section must not present the bootstrap sequence as a supported pattern",
  );
  assert.doesNotMatch(
    section,
    /safe supported route/,
    "the section must not present the bootstrap sequence as a safe supported route",
  );
  assert.doesNotMatch(
    section,
    /Applying this to `ponte_app_login`/,
    "the section must not give operational apply-instructions for the bootstrap design",
  );
  assert.doesNotMatch(
    section,
    /Read-only verification after the sequence/,
    "the section must not give post-sequence verification steps for the rejected design",
  );
});

test("section 20a forbids substituting a Console/API-created role", () => {
  assert.match(
    section,
    /Do \*\*not\*\*\s+substitute a Console\/API-created role/,
    "the neon_superuser substitution must be explicitly forbidden",
  );
  assert.match(
    section,
    /neon_superuser/,
    "the neon_superuser membership of Console/API-created roles must be named",
  );
});
