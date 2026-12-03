import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  APPROVED_REF,
  DATABASE_OPERATIONS,
  isReadOnlyOperation,
  MUTATING_OPERATIONS,
  expectedConfirmation,
  guardFailureText,
  guardOperation,
  type GuardInput,
} from "../scripts/deployment-workflow-guards";

/**
 * Two layers are tested here:
 *
 * 1. The dispatch policy (`guardOperation`), which is the rule set the CLI
 *    re-applies on every run.
 * 2. The workflow YAML itself, parsed and asserted structurally: dispatch-only
 *    trigger, least privilege, no forbidden npm script anywhere, and a guard
 *    step that runs before the secret is placed in the environment.
 *
 * Neither layer needs GitHub or a database.
 */

const WORKFLOW_PATH = ".github/workflows/manual-database-operations.yml";
const workflowSource = readFileSync(WORKFLOW_PATH, "utf8");
const require = createRequire(import.meta.url);
const yaml = require("js-yaml") as {
  load: (source: string) => Record<string, unknown>;
};
const workflow = yaml.load(workflowSource) as {
  name: string;
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  concurrency: { group: string; "cancel-in-progress": boolean };
  jobs: Record<
    string,
    {
      if: string;
      "timeout-minutes": number;
      "runs-on": string;
      steps: Array<{
        name?: string;
        run?: string;
        env?: Record<string, string>;
        uses?: string;
        with?: Record<string, unknown>;
        if?: string;
      }>;
    }
  >;
};

const tenantId = "8a1f3d62-6c4b-4c1e-9f3d-2b7c5a0e4d18";
const otherTenantId = "c73f9a10-2b64-4f8e-8a51-6d0c9e2b7f34";
const administratorId = "1d2e3f40-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const demoId = "5b0c7d84-9e21-4f3a-8c6d-1a2b3c4d5e6f";
const otherDemoId = "9f4e2d10-6b8c-4a7e-b3d1-0c2e5f7a9b13";

const base = (overrides: Partial<GuardInput> = {}): GuardInput => ({
  eventName: "workflow_dispatch",
  ref: APPROVED_REF,
  actor: "octocat",
  operatorAllowlist: "octocat, review-bot",
  operation: "verify",
  businessId: "",
  businessName: "",
  confirmation: "",
  administratorBusinessId: administratorId,
  demoBusinessId: undefined,
  ...overrides,
});

const reason = (overrides: Partial<GuardInput>) => {
  const result = guardOperation(base(overrides));
  assert.equal(result.ok, false, "expected the guard to refuse");
  return (result as { ok: false; failure: string }).failure;
};

/**
 * Per-operation tenant inputs. The two bootstraps and `demo-verify` name a
 * tenant; `verify` and `migrate` do not.
 */
const tenantInput = (operation: string) =>
  operation === "business-bootstrap"
    ? { businessId: administratorId, businessName: "Acme Comércio Ltda" }
    : operation === "demo-bootstrap" || operation === "demo-verify"
      ? { businessId: demoId, businessName: "PONTE Public Demo" }
      : { businessId: "", businessName: "" };

test("every operation is accepted under the documented rules", () => {
  assert.deepEqual(
    [...DATABASE_OPERATIONS],
    [
      "verify",
      "provision-roles-phase-1",
      "migrate",
      "provision-roles-phase-2",
      "business-bootstrap",
      "demo-bootstrap",
      "demo-verify",
    ],
  );
  assert.deepEqual(
    [...MUTATING_OPERATIONS],
    [
      "provision-roles-phase-1",
      "migrate",
      "provision-roles-phase-2",
      "business-bootstrap",
      "demo-bootstrap",
    ],
  );
  for (const operation of DATABASE_OPERATIONS) {
    const readOnly = isReadOnlyOperation(operation);
    const result = guardOperation(
      base({
        operation,
        ...tenantInput(operation),
        confirmation: readOnly ? "" : expectedConfirmation(operation),
      }),
    );
    assert.equal(result.ok, true, `${operation} should be accepted`);
    if (!result.ok) continue;
    assert.equal(result.operation.operation, operation);
    assert.equal(result.operation.readOnly, readOnly);
  }
});

test("the documented private bootstrap succeeds with the matching UUID", () => {
  // This is the sequence the runbook prescribes: set PONTE_AUTH_BUSINESS_ID to
  // the private UUID, then bootstrap exactly that UUID.
  const result = guardOperation(
    base({
      operation: "business-bootstrap",
      businessId: administratorId,
      businessName: "Acme Comércio Ltda",
      confirmation: "APPLY business-bootstrap",
    }),
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.operation.businessId, administratorId);
  // The result is echoed back upper/lower-normalized, so an operator who pasted
  // an upper-case UUID still targets the same row.
  const upper = guardOperation(
    base({
      operation: "business-bootstrap",
      businessId: administratorId.toUpperCase(),
      businessName: "Acme Comércio Ltda",
      confirmation: "APPLY business-bootstrap",
    }),
  );
  assert.equal(upper.ok, true);
  if (upper.ok) assert.equal(upper.operation.businessId, administratorId);
});

test("a private bootstrap that does not match PONTE_AUTH_BUSINESS_ID is refused", () => {
  assert.equal(
    reason({
      operation: "business-bootstrap",
      businessId: tenantId,
      businessName: "Acme Comércio Ltda",
      confirmation: "APPLY business-bootstrap",
    }),
    "BUSINESS_ID_DOES_NOT_MATCH_ADMIN",
  );
  // A malformed configured value is a configuration error, not a permission to
  // create an arbitrary tenant.
  assert.equal(
    reason({
      operation: "business-bootstrap",
      businessId: tenantId,
      businessName: "Acme Comércio Ltda",
      confirmation: "APPLY business-bootstrap",
      administratorBusinessId: "not-a-uuid",
    }),
    "ADMIN_BUSINESS_INVALID",
  );
  // With nothing configured the row is created first and the variable set
  // afterwards; that is allowed, and flagged so the caller can print a warning.
  const unconfigured = guardOperation(
    base({
      operation: "business-bootstrap",
      businessId: tenantId,
      businessName: "Acme Comércio Ltda",
      confirmation: "APPLY business-bootstrap",
      administratorBusinessId: undefined,
    }),
  );
  assert.equal(unconfigured.ok, true);
  if (unconfigured.ok)
    assert.equal(unconfigured.operation.administratorUnconfigured, true);
});

test("a demo bootstrap targeting the private business is rejected", () => {
  assert.equal(
    reason({
      operation: "demo-bootstrap",
      businessId: administratorId,
      businessName: "PONTE Public Demo",
      confirmation: "APPLY demo-bootstrap",
    }),
    "BUSINESS_ID_MATCHES_ADMIN",
  );
  // `demo-verify` is read-only, but the same refusal applies: verifying the
  // private tenant as if it were the demo would be misleading, not harmless.
  assert.equal(
    reason({
      operation: "demo-verify",
      businessId: administratorId,
      businessName: "PONTE Public Demo",
    }),
    "BUSINESS_ID_MATCHES_ADMIN",
  );
  assert.equal(
    guardOperation(
      base({
        operation: "demo-bootstrap",
        businessId: demoId,
        businessName: "PONTE Public Demo",
        confirmation: "APPLY demo-bootstrap",
      }),
    ).ok,
    true,
  );
});

test("a configured demo UUID must match the dispatched one", () => {
  for (const operation of ["demo-bootstrap", "demo-verify"] as const) {
    const confirmation =
      operation === "demo-bootstrap" ? "APPLY demo-bootstrap" : "";
    assert.equal(
      reason({
        operation,
        businessId: demoId,
        businessName: "PONTE Public Demo",
        confirmation,
        demoBusinessId: otherDemoId,
      }),
      "DEMO_BUSINESS_ID_MISMATCH",
      operation,
    );
    assert.equal(
      reason({
        operation,
        businessId: demoId,
        businessName: "PONTE Public Demo",
        confirmation,
        demoBusinessId: "not-a-uuid",
      }),
      "DEMO_BUSINESS_ID_MISMATCH",
      operation,
    );
    // Matching values are accepted, and the "unconfigured" note disappears.
    const matched = guardOperation(
      base({
        operation,
        businessId: demoId,
        businessName: "PONTE Public Demo",
        confirmation,
        demoBusinessId: demoId,
      }),
    );
    assert.equal(matched.ok, true, operation);
    if (matched.ok)
      assert.equal(matched.operation.demoBusinessIdUnconfigured, undefined);
    // No repository variable yet: the dispatch input is the only source.
    const unset = guardOperation(
      base({
        operation,
        businessId: demoId,
        businessName: "PONTE Public Demo",
        confirmation,
      }),
    );
    assert.equal(unset.ok, true, operation);
    if (unset.ok)
      assert.equal(unset.operation.demoBusinessIdUnconfigured, true);
  }
});

test("demo-verify is read-only and takes no mutation confirmation", () => {
  assert.equal(
    reason({
      operation: "demo-verify",
      businessId: demoId,
      businessName: "PONTE Public Demo",
      confirmation: "APPLY demo-verify",
    }),
    "UNEXPECTED_INPUT",
  );
  assert.equal(
    reason({ operation: "demo-verify", businessId: "", businessName: "" }),
    "INVALID_BUSINESS_ID",
  );
  assert.equal(
    reason({
      operation: "demo-verify",
      businessId: demoId,
      businessName: "",
    }),
    "INVALID_BUSINESS_NAME",
  );
  // It works whether or not the demo flag is on: the flag is not a guard input.
  const enabled = guardOperation(
    base({
      operation: "demo-verify",
      businessId: demoId,
      businessName: "PONTE Public Demo",
      demoBusinessId: demoId,
    }),
  );
  assert.equal(enabled.ok, true);
  if (enabled.ok) assert.equal(enabled.operation.readOnly, true);
});

test("only a main-branch manual dispatch is accepted", () => {
  assert.equal(reason({ eventName: "push" }), "UNEXPECTED_EVENT");
  assert.equal(reason({ eventName: "schedule" }), "UNEXPECTED_EVENT");
  assert.equal(reason({ eventName: "workflow_run" }), "UNEXPECTED_EVENT");
  assert.equal(reason({ eventName: "" }), "UNEXPECTED_EVENT");
  assert.equal(
    reason({ ref: "refs/heads/arena/40fa34c0-ponte" }),
    "UNAPPROVED_REF",
  );
  assert.equal(reason({ ref: "refs/pull/1/merge" }), "UNAPPROVED_REF");
  assert.equal(reason({ ref: "refs/tags/v1.3.9" }), "UNAPPROVED_REF");
  assert.equal(reason({ ref: "" }), "UNAPPROVED_REF");
});

test("the operator allow-list is matching, not advisory", () => {
  assert.equal(reason({ actor: "someone-else" }), "UNAPPROVED_ACTOR");
  assert.equal(reason({ actor: "" }), "UNAPPROVED_ACTOR");
  assert.equal(
    reason({ operatorAllowlist: undefined }),
    "OPERATOR_ALLOWLIST_INVALID",
  );
  assert.equal(reason({ operatorAllowlist: "" }), "OPERATOR_ALLOWLIST_INVALID");
  assert.equal(
    reason({ operatorAllowlist: " , , " }),
    "OPERATOR_ALLOWLIST_INVALID",
  );
  assert.equal(
    reason({ operatorAllowlist: "octocat,not a login" }),
    "OPERATOR_ALLOWLIST_INVALID",
  );
  // Case-insensitive, whitespace-tolerant, and never a prefix match.
  assert.equal(guardOperation(base({ actor: "OctoCat " })).ok, true);
  assert.equal(reason({ actor: "octocat2" }), "UNAPPROVED_ACTOR");
});

test("a mutating operation requires its exact confirmation phrase", () => {
  assert.equal(reason({ operation: "migrate" }), "CONFIRMATION_MISSING");
  assert.equal(
    reason({ operation: "migrate", confirmation: "apply migrate" }),
    "CONFIRMATION_MISMATCH",
  );
  assert.equal(
    reason({ operation: "migrate", confirmation: "APPLY demo-bootstrap" }),
    "CONFIRMATION_MISMATCH",
  );
  assert.equal(
    guardOperation(
      base({ operation: "migrate", confirmation: "APPLY migrate" }),
    ).ok,
    true,
  );
});

test("role provisioning phases are mutating, confirmable, and take no tenant inputs", () => {
  for (const operation of [
    "provision-roles-phase-1",
    "provision-roles-phase-2",
  ] as const) {
    // Both phases mutate roles/privileges and require the exact phrase.
    assert.equal(reason({ operation }), "CONFIRMATION_MISSING");
    assert.equal(
      reason({ operation, confirmation: `apply ${operation}` }),
      "CONFIRMATION_MISMATCH",
    );
    assert.equal(
      reason({ operation, confirmation: "APPLY migrate" }),
      "CONFIRMATION_MISMATCH",
    );
    const accepted = guardOperation(
      base({ operation, confirmation: `APPLY ${operation}` }),
    );
    assert.equal(accepted.ok, true, `${operation} should be accepted`);
    if (accepted.ok) {
      assert.equal(accepted.operation.readOnly, false);
    }
    // They are schema/role operations: tenant identifiers are misplaced.
    assert.equal(
      reason({
        operation,
        confirmation: `APPLY ${operation}`,
        businessId: tenantId,
        businessName: "Acme",
      }),
      "UNEXPECTED_INPUT",
    );
  }
  // The documented order is verify → phase 1 → migrate → phase 2 → …
  assert.deepEqual([...DATABASE_OPERATIONS].slice(0, 4), [
    "verify",
    "provision-roles-phase-1",
    "migrate",
    "provision-roles-phase-2",
  ]);
});

test("unknown operations and misplaced inputs are refused", () => {
  assert.equal(reason({ operation: "reset" }), "UNKNOWN_OPERATION");
  assert.equal(reason({ operation: "seed" }), "UNKNOWN_OPERATION");
  assert.equal(reason({ operation: "fixtures" }), "UNKNOWN_OPERATION");
  assert.equal(reason({ operation: "" }), "UNKNOWN_OPERATION");
  // `verify` is read-only and must carry no tenant inputs at all.
  assert.equal(
    reason({ operation: "verify", businessId: tenantId }),
    "UNEXPECTED_INPUT",
  );
  assert.equal(
    reason({ operation: "verify", businessName: "Acme" }),
    "UNEXPECTED_INPUT",
  );
  assert.equal(
    reason({ operation: "verify", confirmation: "APPLY verify" }),
    "UNEXPECTED_INPUT",
  );
  // `migrate` changes schema only.
  assert.equal(
    reason({
      operation: "migrate",
      confirmation: "APPLY migrate",
      businessId: tenantId,
    }),
    "UNEXPECTED_INPUT",
  );
});

test("tenant identifiers are validated before any database work", () => {
  const confirmed = (overrides: Partial<GuardInput>) =>
    reason({
      operation: "business-bootstrap",
      confirmation: "APPLY business-bootstrap",
      businessName: "Acme Comércio Ltda",
      ...overrides,
    });
  assert.equal(confirmed({ businessId: "not-a-uuid" }), "INVALID_BUSINESS_ID");
  assert.equal(confirmed({ businessId: "" }), "INVALID_BUSINESS_ID");
  // The private tenant is now the *expected* value, so a different UUID is the
  // refused case.
  assert.equal(
    confirmed({ businessId: tenantId }),
    "BUSINESS_ID_DOES_NOT_MATCH_ADMIN",
  );
  // With nothing configured, the same UUID is accepted (the variable is set
  // after the first run) and the caller is told to do so.
  const unconfigured = guardOperation(
    base({
      operation: "business-bootstrap",
      confirmation: "APPLY business-bootstrap",
      businessId: administratorId,
      businessName: "Acme Comércio Ltda",
      administratorBusinessId: undefined,
    }),
  );
  assert.equal(unconfigured.ok, true);
  if (unconfigured.ok)
    assert.equal(unconfigured.operation.administratorUnconfigured, true);
  // The local seed / documentation placeholders are refused outright.
  assert.equal(
    confirmed({ businessId: "00000000-0000-4000-8000-000000000001" }),
    "BUSINESS_ID_IN_RESERVED_RANGE",
  );
  assert.equal(
    confirmed({ businessId: "00000000-0000-4000-8000-000000000002" }),
    "BUSINESS_ID_IN_RESERVED_RANGE",
  );
  // A derived (v5) UUID is not a legitimate new tenant identifier.
  assert.equal(
    confirmed({
      businessId: "8bd1f0f2-4c3a-5f6e-9b57-2f5f1a7c9d01",
      businessName: "Acme Comércio Ltda",
    }),
    "INVALID_BUSINESS_ID",
  );
  // `demo-bootstrap` may use a deterministic UUIDv5 tenant identifier; the
  // server-side demo guards, not the UUID version, keep it distinct.
  const demo = guardOperation(
    base({
      operation: "demo-bootstrap",
      confirmation: "APPLY demo-bootstrap",
      businessId: "8bd1f0f2-4c3a-5f6e-9b57-2f5f1a7c9d01",
      businessName: "PONTE Public Demo",
    }),
  );
  assert.equal(demo.ok, true);
});

test("business names are restricted to a safe, human-readable charset", () => {
  const name = (businessName: string) =>
    reason({
      operation: "business-bootstrap",
      confirmation: "APPLY business-bootstrap",
      businessId: administratorId,
      businessName,
    });
  assert.equal(name("A"), "INVALID_BUSINESS_NAME");
  assert.equal(name("x".repeat(81)), "INVALID_BUSINESS_NAME");
  assert.equal(name(" Acme Ltda"), "INVALID_BUSINESS_NAME");
  assert.equal(name("Acme Ltda "), "INVALID_BUSINESS_NAME");
  // Shell metacharacters and control characters must never reach a command.
  for (const hostile of [
    "Acme; rm -rf /",
    "Acme $(whoami)",
    "Acme `id`",
    "Acme && echo",
    "Acme | cat /etc/passwd",
    "Acme\nAPPLY migrate",
    "Acme\u0000Ltda",
    'Acme "quoted"',
    "Acme && rm -rf /",
    "Acme || true",
    "Acme ${HOME}",
  ]) {
    assert.equal(name(hostile), "INVALID_BUSINESS_NAME", hostile);
  }
  for (const accepted of [
    "Acme Comércio Ltda",
    "Silva & Filhos",
    "O'Reilly Distribuidora",
    "Norte-Sul (Matriz)",
    "Rede A/B",
    "Empresa 42",
  ]) {
    for (const operation of ["business-bootstrap", "demo-bootstrap"] as const) {
      const result = guardOperation(
        base({
          operation,
          confirmation: expectedConfirmation(operation),
          businessId:
            operation === "business-bootstrap" ? administratorId : demoId,
          businessName: accepted,
        }),
      );
      assert.equal(result.ok, true, `${operation}: ${accepted}`);
    }
  }
});

test("every guard failure has an actionable, secret-free sentence", () => {
  for (const [failure, text] of Object.entries(guardFailureText)) {
    assert.ok(text.length > 25, `${failure} needs an operator sentence`);
    assert.equal(/postgres:\/\/|pooler|password/i.test(text), false, failure);
  }
});

test("the workflow is dispatch-only, least-privilege, and serialized", () => {
  // js-yaml keeps the key `on` as a normal property here (YAML 1.1 boolean
  // coercion applies only to unquoted keys nested in a mapping value).
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.equal(workflow.concurrency.group, "ponte-manual-database-operations");
  assert.equal(workflow.concurrency["cancel-in-progress"], false);
  // Inputs are a closed choice list plus opaque strings; no free-form command.
  const inputs = (
    workflow.on.workflow_dispatch as {
      inputs: Record<string, { type: string; options?: string[] }>;
    }
  ).inputs;
  assert.deepEqual(inputs.operation.options, [...DATABASE_OPERATIONS]);
  assert.equal(inputs.operation.type, "choice");
  for (const name of ["business_id", "business_name", "confirmation"]) {
    assert.equal(inputs[name].type, "string");
  }
});

test("the workflow job cannot run without a dispatch event and a main ref", () => {
  const job = workflow.jobs.operate;
  assert.equal(job["runs-on"], "ubuntu-24.04");
  assert.ok(job["timeout-minutes"] <= 30);
  assert.match(job.if, /github\.event_name == 'workflow_dispatch'/);
  const guardStep = job.steps.find((step) =>
    step.name?.startsWith("Refuse anything except"),
  );
  assert.ok(guardStep?.run, "a dispatch guard step must exist");
  assert.match(guardStep.run, /refs\/heads\/main/);
  assert.match(guardStep.run, /PONTE_DB_OPERATORS/);
  // Node is pinned from the same file Render reads.
  const setup = job.steps.find((step) =>
    step.uses?.startsWith("actions/setup-node"),
  );
  assert.deepEqual(setup?.with, {
    "node-version-file": ".node-version",
    cache: "npm",
  });
});

test("validation runs before the database secret is in scope", () => {
  const job = workflow.jobs.operate;
  const validateIndex = job.steps.findIndex((step) =>
    step.run?.includes("db:ops:validate"),
  );
  const operateIndex = job.steps.findIndex((step) =>
    step.run?.includes("db:ops:run"),
  );
  assert.ok(validateIndex > 0, "a validation step must exist");
  assert.ok(
    operateIndex > validateIndex,
    "validation must precede the operation",
  );

  const validateStep = job.steps[validateIndex];
  const operateStep = job.steps[operateIndex];
  const validateEnv = validateStep.env ?? {};
  const operateEnv = operateStep.env ?? {};

  // The direct-endpoint secret appears exactly once, on the operating step.
  assert.equal(
    (workflowSource.match(/secrets\.PONTE_DATABASE_URL_DIRECT/g) ?? []).length,
    1,
  );
  assert.equal(validateEnv.DATABASE_URL, undefined);
  assert.equal(validateEnv.PONTE_ADMIN_DATABASE_URL, undefined);
  // The operating step receives the admin URL through the explicit
  // PONTE_ADMIN_DATABASE_URL variable. DATABASE_URL is supplied separately
  // as the runtime endpoint for aiven-direct endpoint matching — it is
  // never used as an administrative credential.
  assert.equal(
    operateEnv.DATABASE_URL,
    "${{ secrets.PONTE_DATABASE_URL }}",
  );
  assert.equal(
    operateEnv.PONTE_ADMIN_DATABASE_URL,
    "${{ secrets.PONTE_DATABASE_URL_DIRECT }}",
  );
  // The runtime and admin secrets are distinct — the admin credential is
  // never reused as the runtime credential.
  assert.notEqual(
    operateEnv.DATABASE_URL,
    operateEnv.PONTE_ADMIN_DATABASE_URL,
  );
  // The provider mode is selected from the repository variable, defaulting
  // to neon-pooler when unset. This matches the deployed runtime
  // configuration.
  assert.equal(
    operateEnv.PONTE_DATABASE_POOLING,
    "${{ vars.PONTE_DATABASE_POOLING || 'neon-pooler' }}",
  );
  // The CA certificate path is NOT overridden on the operating step. The
  // CA-writing step exported it via $GITHUB_ENV, which the runner injects
  // into every subsequent step automatically. Overriding it with
  // ${{ env.PONTE_DATABASE_CA_CERT_PATH }} would clobber the inherited
  // value with an empty string at step-parse time.
  assert.equal(operateEnv.PONTE_DATABASE_CA_CERT_PATH, undefined);
  // Inputs reach the shell only as environment variables.
  for (const step of [validateStep, operateStep]) {
    for (const value of Object.values(step.env ?? {})) {
      assert.equal(/\$\{\{\s*github\.event\.inputs/.test(value), false);
    }
  }
  for (const name of [
    "PONTE_DB_OPS_OPERATION",
    "PONTE_DB_OPS_BUSINESS_ID",
    "PONTE_DB_OPS_BUSINESS_NAME",
    "PONTE_DB_OPS_CONFIRMATION",
  ]) {
    assert.ok(
      operateEnv[name],
      `${name} must be passed as an environment variable`,
    );
  }
});

test("forbidden database commands never appear in the workflow", () => {
  for (const script of ["db:reset", "db:seed", "db:fixtures"]) {
    assert.equal(
      workflowSource.includes(script),
      false,
      `${script} must not appear`,
    );
  }
  for (const statement of ["TRUNCATE", "DROP TABLE", "DELETE FROM"]) {
    assert.equal(
      workflowSource.toUpperCase().includes(statement),
      false,
      `${statement} must not appear`,
    );
  }
  // The only `run:` commands are: guard, install, validate, CA-write,
  // operate, CA-cleanup, report. (checkout and setup-node use `uses:`.)
  const runs = workflow.jobs.operate.steps
    .map((step) => step.run)
    .filter((value): value is string => typeof value === "string");
  assert.equal(runs.length, 7);
});

test("the operating step runs as production with the demo mirror variables", () => {
  const job = workflow.jobs.operate;
  const operateStep = job.steps.find((step) =>
    step.run?.includes("db:ops:run"),
  );
  assert.ok(operateStep);
  const env = operateStep.env ?? {};
  // NODE_ENV is set explicitly: the provisioning modules refuse a non-production
  // runtime, and the GitHub path must exercise those same preflights.
  assert.equal(env.NODE_ENV, "production");
  // The demo state is an operator mirror of the host's environment. GitHub
  // cannot read Render's variables, so this is configuration, not a probe.
  assert.equal(
    env.PONTE_PUBLIC_DEMO_READ_ONLY,
    "${{ vars.PONTE_PUBLIC_DEMO_READ_ONLY }}",
  );
  assert.equal(
    env.PONTE_PUBLIC_DEMO_BUSINESS_ID,
    "${{ vars.PONTE_PUBLIC_DEMO_BUSINESS_ID }}",
  );
  // The workflow never writes the flag; it only reads it.
  assert.equal(/PONTE_PUBLIC_DEMO_READ_ONLY\s*=/.test(workflowSource), false);
  // Both tenant operations are in the closed choice list, in the documented
  // order, and the read-only one is last.
  const options = (
    workflow.on.workflow_dispatch as {
      inputs: Record<string, { options?: string[] }>;
    }
  ).inputs.operation.options;
  assert.deepEqual(options, [
    "verify",
    "provision-roles-phase-1",
    "migrate",
    "provision-roles-phase-2",
    "business-bootstrap",
    "demo-bootstrap",
    "demo-verify",
  ]);
});

test("the operating step applies the provisioning preflights before a pool", () => {
  const source = readFileSync("scripts/manual-database-operations.ts", "utf8");
  const preflightCall = source.indexOf("await preflight(");
  const poolCall = source.indexOf("new Pool(");
  assert.ok(preflightCall > 0, "a preflight call must exist");
  assert.ok(
    preflightCall < poolCall,
    "the preflight must run before the pool is created",
  );
  // Both provisioning modules' own environment guards are used, not re-invented.
  assert.match(source, /assertProductionBusinessBootstrapEnvironment/);
  assert.match(source, /assertPublicDemoBootstrapEnvironment/);
  // `demo-verify` must be able to run after the demo is enabled, so the demo
  // preflight receives verifyOnly for it.
  assert.match(source, /verifyOnly/);
  // The guard still runs first, and the admin transport is resolved only
  // after both preflights. The script passes process.env to
  // resolveAdminTransport, which reads PONTE_ADMIN_DATABASE_URL explicitly
  // — never silently falling back to DATABASE_URL for remote endpoints.
  assert.ok(source.indexOf("guardOperation(readInputs") < preflightCall);
  assert.ok(
    source.indexOf("resolveAdminTransport(process.env)") > preflightCall,
    "admin transport must be resolved after the preflight",
  );
  // The script must not read DATABASE_URL directly for admin operations.
  assert.equal(
    /process\.env\.DATABASE_URL/.test(source),
    false,
    "the script must not read DATABASE_URL directly",
  );
});

test("the workflow never enables the public demo and never edits env on Render", () => {
  // Enabling the demo is an operator decision made in the Render dashboard
  // after verification, not a side effect of a database command.
  assert.equal(workflowSource.includes("PONTE_PUBLIC_DEMO_READ_ONLY="), false);
  assert.equal(/render\.com\/v1\/services/.test(workflowSource), false);
  assert.equal(/curl\s/.test(workflowSource), false);
});

/* -------------------------------------------------------------------------- *
 * Supply chain: every `uses:` is an immutable commit, from the official repo
 * -------------------------------------------------------------------------- */

/**
 * Verified at review time by resolving each tag through the GitHub API
 * (`repos/<owner>/<repo>/git/ref/tags/<tag>` -> `.object.sha`) and confirming the
 * commit exists in the same repository. A tag is mutable; a commit is not, so a
 * reviewed workflow must not execute whatever a tag points at later.
 */
const PINNED_ACTIONS: Record<
  string,
  { sha: string; release: string; repository: string }
> = {
  "actions/checkout": {
    sha: "fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09",
    release: "v5.1.0",
    repository: "https://github.com/actions/checkout",
  },
  "actions/setup-node": {
    sha: "a0853c24544627f65ddf259abe73b1d18a591444",
    release: "v5.0.0",
    repository: "https://github.com/actions/setup-node",
  },
};

test("every external action is pinned to a full commit SHA", () => {
  const used = workflowSource.match(/uses:\s*\S+/g) ?? [];
  assert.ok(
    used.length >= 2,
    "the workflow must use at least checkout and setup-node",
  );
  for (const statement of used) {
    const reference = statement.replace(/uses:\s*/, "").trim();
    // owner/repo@<40 hex characters>; a tag, branch, or short SHA fails this.
    assert.match(
      reference,
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/,
      `${reference} must be pinned to a full commit SHA`,
    );
  }
});

test("each pin is the intended release of the official action", () => {
  for (const [action, pin] of Object.entries(PINNED_ACTIONS)) {
    assert.ok(
      workflowSource.includes(`uses: ${action}@${pin.sha}`),
      `${action} must be pinned to ${pin.sha}`,
    );
    // A nearby comment names the release, so the pin is reviewable.
    assert.ok(
      workflowSource.includes(`${action} ${pin.release}`),
      `${action} must carry a "// ${pin.release}" style comment`,
    );
    // The repository must be the upstream one, never a fork.
    assert.match(pin.repository, /^https:\/\/github\.com\/actions\//);
  }
  // No floating tag may survive anywhere in the file.
  assert.equal(/uses:\s*\S+@v\d/.test(workflowSource), false);
  assert.equal(/uses:\s*\S+@(?:main|master)\b/.test(workflowSource), false);
});

test("the pinned SHAs match the pins already used elsewhere in this repo", () => {
  // Independent corroboration: these workflows predate this phase and pin the
  // same commits, so a transcription error here would be visible immediately.
  const testnet = readFileSync(
    ".github/workflows/stylus-testnet-artifact.yml",
    "utf8",
  );
  for (const pin of Object.values(PINNED_ACTIONS)) {
    assert.ok(
      testnet.includes(pin.sha),
      `${pin.sha} should also appear in stylus-testnet-artifact.yml`,
    );
  }
});

test("pinning changed neither the inputs nor the privileges", () => {
  const job = workflow.jobs.operate;
  const checkout = job.steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  const setup = job.steps.find((step) =>
    step.uses?.startsWith("actions/setup-node@"),
  );
  assert.ok(checkout && setup);
  // `checkout` still takes no inputs beyond its defaults; `setup-node` still
  // takes exactly the two it took before.
  assert.equal(checkout.with, undefined);
  assert.deepEqual(setup.with, {
    "node-version-file": ".node-version",
    cache: "npm",
  });
  assert.deepEqual(workflow.permissions, { contents: "read" });
});

test("the secret is out of scope for checkout, install and validation", () => {
  const job = workflow.jobs.operate;
  const secret = "secrets.PONTE_DATABASE_URL_DIRECT";
  const operateIndex = job.steps.findIndex((step) =>
    step.run?.includes("db:ops:run"),
  );
  const validateIndex = job.steps.findIndex((step) =>
    step.run?.includes("db:ops:validate"),
  );
  assert.ok(operateIndex > 0 && validateIndex > 0);
  assert.ok(validateIndex < operateIndex);

  // The secret is referenced exactly once in the entire file...
  assert.equal((workflowSource.match(new RegExp(secret, "g")) ?? []).length, 1);
  // ...and every step before the operating step is free of it, both in its
  // `env:` block and anywhere in the raw YAML text of that step.
  for (const step of job.steps.slice(0, operateIndex)) {
    const rendered: string = JSON.stringify(step);
    assert.equal(
      rendered.includes(secret),
      false,
      `${step.name ?? step.uses} must not see the secret`,
    );
  }
  // Checkout and setup-node take no secrets at all.
  for (const step of job.steps.filter((step) => step.uses)) {
    assert.equal(JSON.stringify(step).includes("secrets."), false, step.uses);
  }
  // The install and validation steps must not receive a connection string.
  // They are found by content, not by position, because the CA-writing step
  // now sits between validation and the operation.
  const install = job.steps.find((step) => step.run?.includes("npm ci"));
  assert.ok(install);
  assert.equal(install.env, undefined);
  const validate = job.steps.find((step) =>
    step.run?.includes("db:ops:validate"),
  );
  assert.ok(validate);
  assert.equal((validate.env ?? {}).DATABASE_URL, undefined);
  assert.equal((validate.env ?? {}).PONTE_ADMIN_DATABASE_URL, undefined);
  assert.equal(JSON.stringify(validate).includes(secret), false);
});

/* -------------------------------------------------------------------------- *
 * CA certificate delivery: writing, propagation, cleanup
 * -------------------------------------------------------------------------- */

test("the CA-writing step writes the PEM to the runner temp directory", () => {
  const job = workflow.jobs.operate;
  const caStep = job.steps.find((step) =>
    step.run?.includes("AIVEN_CA_CERT"),
  );
  assert.ok(caStep, "a CA-writing step must exist");
  // The CA-writing step is conditional on aiven-direct mode. In neon-pooler
  // mode (the default), this step is skipped entirely because Neon uses
  // system roots and no Aiven project CA is required.
  assert.equal(
    caStep.if,
    "${{ vars.PONTE_DATABASE_POOLING == 'aiven-direct' }}",
    "CA-writing must be conditional on aiven-direct mode",
  );
  // The CA secret is read from the workflow secret, not from a variable.
  assert.equal(
    caStep.env?.AIVEN_CA_CERT,
    "${{ secrets.AIVEN_CA_CERT }}",
  );
  // The run script uses $RUNNER_TEMP and writes with restrictive permissions.
  assert.match(caStep.run ?? "", /RUNNER_TEMP/);
  assert.match(caStep.run ?? "", /umask 077/);
  // The PEM contents are never echoed or printed.
  assert.equal(
    /echo\s+["']?\$\{?AIVEN_CA_CERT/.test(caStep.run ?? ""),
    false,
    "CA secret must not be echoed",
  );
  // A missing CA secret fails the step before the operation.
  assert.match(caStep.run ?? "", /AIVEN_CA_CERT secret is not set/);
});

test("the CA path is propagated to the operation step via GITHUB_ENV", () => {
  const job = workflow.jobs.operate;
  const caStep = job.steps.find((step) =>
    step.run?.includes("AIVEN_CA_CERT"),
  );
  const operateStep = job.steps.find((step) =>
    step.run?.includes("db:ops:run"),
  );
  assert.ok(caStep && operateStep);
  // The CA-writing step exports the path to GITHUB_ENV.
  assert.match(caStep.run ?? "", /GITHUB_ENV/);
  assert.match(caStep.run ?? "", /PONTE_DATABASE_CA_CERT_PATH=\$\{CA_FILE\}/);
  // The operation step must NOT override the CA path. The runner injects
  // the GITHUB_ENV value into every subsequent step's environment
  // automatically. Setting PONTE_DATABASE_CA_CERT_PATH to
  // ${{ env.PONTE_DATABASE_CA_CERT_PATH }} would resolve to the empty
  // string at step-parse time and clobber the inherited value.
  assert.equal(
    operateStep.env?.PONTE_DATABASE_CA_CERT_PATH,
    undefined,
    "the operation step must not override the CA path inherited from GITHUB_ENV",
  );
  // The operation step selects the provider mode from the repository
  // variable, defaulting to neon-pooler.
  assert.equal(
    operateStep.env?.PONTE_DATABASE_POOLING,
    "${{ vars.PONTE_DATABASE_POOLING || 'neon-pooler' }}",
  );
  // The CA-writing step must run before the operation step.
  const caIndex = job.steps.findIndex((step) =>
    step.run?.includes("AIVEN_CA_CERT"),
  );
  const opIndex = job.steps.findIndex((step) =>
    step.run?.includes("db:ops:run"),
  );
  assert.ok(caIndex < opIndex, "CA must be written before the operation");
});

test("the operation step supplies the runtime endpoint for provider matching", () => {
  const job = workflow.jobs.operate;
  const operateStep = job.steps.find((step) =>
    step.run?.includes("db:ops:run"),
  );
  assert.ok(operateStep);

  // The operating step must supply DATABASE_URL so that the
  // aiven-direct endpoint-matching check can validate the admin URL
  // against the deployed runtime service.
  assert.equal(
    operateStep.env?.DATABASE_URL,
    "${{ secrets.PONTE_DATABASE_URL }}",
  );

  // The runtime URL must come from a distinct secret, never reused from
  // the administrative credential.
  assert.notEqual(
    operateStep.env?.DATABASE_URL,
    operateStep.env?.PONTE_ADMIN_DATABASE_URL,
    "the runtime URL must not reuse the administrative credential",
  );

  // The provider mode on the operating step is selected from the repository
  // variable, defaulting to neon-pooler. This ensures the endpoint-matching
  // policy (Aiven: strict matching; Neon: pooled/direct relationship)
  // matches the deployed runtime configuration.
  assert.equal(
    operateStep.env?.PONTE_DATABASE_POOLING,
    "${{ vars.PONTE_DATABASE_POOLING || 'neon-pooler' }}",
  );

  // The runtime URL secret must appear exactly once in the workflow —
  // only on the operating step, never on validation or earlier steps.
  assert.equal(
    (workflowSource.match(/secrets\.PONTE_DATABASE_URL\b/g) ?? []).length,
    1,
  );

  // Validation step must not receive the runtime URL.
  const validateStep = job.steps.find((step) =>
    step.run?.includes("db:ops:validate"),
  );
  assert.ok(validateStep);
  assert.equal((validateStep.env ?? {}).DATABASE_URL, undefined);
});

test("the temporary CA file is deleted in an always() cleanup step", () => {
  const job = workflow.jobs.operate;
  const cleanupStep = job.steps.find(
    (step) => step.run?.includes("aiven-ca.pem") && !step.run?.includes("AIVEN_CA_CERT"),
  );
  assert.ok(cleanupStep, "a CA cleanup step must exist");
  // The cleanup runs regardless of the operation's outcome.
  assert.equal(cleanupStep.if, "${{ always() }}");
  // The cleanup removes the temp file.
  assert.match(cleanupStep.run ?? "", /rm\s+-f\s+.*aiven-ca\.pem/);
  // The cleanup step must not print the CA contents.
  assert.equal(
    /cat\s+.*aiven-ca/.test(cleanupStep.run ?? ""),
    false,
    "cleanup must not print CA contents",
  );
  // The cleanup step runs after the operation.
  const opIndex = job.steps.findIndex((step) =>
    step.run?.includes("db:ops:run"),
  );
  const cleanupIndex = job.steps.findIndex(
    (step) =>
      step.run?.includes("aiven-ca.pem") &&
      !step.run?.includes("AIVEN_CA_CERT"),
  );
  assert.ok(cleanupIndex > opIndex, "cleanup must run after the operation");
});

test("the CA secret is never printed in any step", () => {
  for (const step of workflow.jobs.operate.steps) {
    if (!step.run) continue;
    // No step may echo, cat, or otherwise print the AIVEN_CA_CERT value.
    assert.equal(
      /echo\s+["']?\$\{?AIVEN_CA_CERT/.test(step.run),
      false,
      `step ${step.name ?? "(unnamed)"} must not print the CA secret`,
    );
    assert.equal(
      /cat\s+.*AIVEN_CA_CERT/.test(step.run),
      false,
      `step ${step.name ?? "(unnamed)"} must not cat the CA secret`,
    );
  }
});

/* -------------------------------------------------------------------------- *
 * Provider mode selection: conditional CA, Neon/Aiven both supported
 * -------------------------------------------------------------------------- */

test("the CA-writing step is skipped in neon-pooler mode", () => {
  // In neon-pooler mode (the default), Neon uses system roots and no Aiven
  // project CA is required. The CA-writing step must not run.
  const job = workflow.jobs.operate;
  const caStep = job.steps.find((step) =>
    step.run?.includes("AIVEN_CA_CERT"),
  );
  assert.ok(caStep, "a CA-writing step must exist");
  // The step condition restricts it to aiven-direct mode only.
  assert.equal(
    caStep.if,
    "${{ vars.PONTE_DATABASE_POOLING == 'aiven-direct' }}",
  );
  // The condition means the step is skipped when PONTE_DATABASE_POOLING is
  // unset (defaulting to neon-pooler) or explicitly set to neon-pooler.
  // There is no unconditional AIVEN_CA_CERT requirement.
});

test("neon-pooler mode does not require the AIVEN_CA_CERT secret", () => {
  // The workflow must not have an unconditional AIVEN_CA_CERT check. The
  // only reference to AIVEN_CA_CERT is inside the conditional CA-writing
  // step, which is skipped in neon-pooler mode.
  const aivenCaRefs = (workflowSource.match(/AIVEN_CA_CERT/g) ?? []).length;
  // The secret appears in the CA-writing step's env and run script, but the
  // step itself is conditional. There is no unconditional guard.
  const job = workflow.jobs.operate;
  const caStep = job.steps.find((step) =>
    step.run?.includes("AIVEN_CA_CERT"),
  );
  assert.ok(caStep);
  // The conditional `if` is present, so the step does not run unconditionally.
  assert.ok(caStep.if, "CA-writing step must have a conditional if");
  assert.equal(
    caStep.if,
    "${{ vars.PONTE_DATABASE_POOLING == 'aiven-direct' }}",
  );
  // The AIVEN_CA_CERT secret is not referenced in any other step's env.
  for (const step of job.steps) {
    if (step === caStep) continue;
    const rendered: string = JSON.stringify(step);
    assert.equal(
      rendered.includes("AIVEN_CA_CERT"),
      false,
      `step ${step.name ?? "(unnamed)"} must not reference AIVEN_CA_CERT`,
    );
  }
});

test("the workflow selects the provider mode from the variable, not hardcoded", () => {
  const job = workflow.jobs.operate;
  const operateStep = job.steps.find((step) =>
    step.run?.includes("db:ops:run"),
  );
  assert.ok(operateStep);
  // The provider mode must come from the repository variable with a
  // neon-pooler default — it must NOT be hardcoded to aiven-direct.
  assert.equal(
    operateStep.env?.PONTE_DATABASE_POOLING,
    "${{ vars.PONTE_DATABASE_POOLING || 'neon-pooler' }}",
    "provider mode must be selected from the variable, defaulting to neon-pooler",
  );
  // The workflow source must not contain a hardcoded aiven-direct assignment
  // in the operating step's env.
  assert.equal(
    /PONTE_DATABASE_POOLING:\s*aiven-direct/.test(workflowSource),
    false,
    "the workflow must not hardcode aiven-direct as the provider mode",
  );
});

test("the provider mode defaults to neon-pooler when the variable is unset", () => {
  // The GitHub Actions expression `vars.PONTE_DATABASE_POOLING || 'neon-pooler'`
  // resolves to 'neon-pooler' when the variable is unset or empty. This
  // ensures the existing Neon deployment works without any configuration
  // change.
  const job = workflow.jobs.operate;
  const operateStep = job.steps.find((step) =>
    step.run?.includes("db:ops:run"),
  );
  assert.ok(operateStep);
  assert.equal(
    operateStep.env?.PONTE_DATABASE_POOLING,
    "${{ vars.PONTE_DATABASE_POOLING || 'neon-pooler' }}",
  );
  // The default value in the expression is neon-pooler, not aiven-direct.
  assert.match(
    operateStep.env?.PONTE_DATABASE_POOLING ?? "",
    /\|\|\s*'neon-pooler'/,
  );
});

test("both provider modes preserve strict TLS verification", () => {
  // In both neon-pooler and aiven-direct modes, the Pool is built with
  // rejectUnauthorized: true. The workflow does not relax TLS for either
  // mode.
  const job = workflow.jobs.operate;
  // The operating step must not set any TLS-bypassing environment variable.
  const operateStep = job.steps.find((step) =>
    step.run?.includes("db:ops:run"),
  );
  assert.ok(operateStep);
  const env = operateStep.env ?? {};
  // No sslmode override, no SSL bypass flag.
  assert.equal(env.SSL_MODE, undefined);
  assert.equal(env.SSL, undefined);
  // The workflow source must not contain TLS bypass patterns.
  assert.equal(/rejectUnauthorized:\s*false/.test(workflowSource), false);
  assert.equal(/sslmode=require/.test(workflowSource), false);
  assert.equal(/sslmode=disable/.test(workflowSource), false);
});

test("neon pooled runtime plus direct admin relationship is valid in the workflow", () => {
  // The workflow must support the Neon pooled/direct relationship where the
  // runtime uses the pooled endpoint and the admin uses the direct endpoint.
  // In neon-pooler mode, checkRuntimeAdminMatch returns null (no matching
  // required), so different hostnames between runtime and admin are
  // accepted. The workflow supplies both URLs via distinct secrets.
  const job = workflow.jobs.operate;
  const operateStep = job.steps.find((step) =>
    step.run?.includes("db:ops:run"),
  );
  assert.ok(operateStep);
  // DATABASE_URL (runtime, pooled) and PONTE_ADMIN_DATABASE_URL (admin,
  // direct) are both supplied as distinct secrets.
  assert.ok(operateStep.env?.DATABASE_URL);
  assert.ok(operateStep.env?.PONTE_ADMIN_DATABASE_URL);
  assert.notEqual(
    operateStep.env?.DATABASE_URL,
    operateStep.env?.PONTE_ADMIN_DATABASE_URL,
  );
  // The provider mode expression allows neon-pooler, which preserves the
  // pooled/direct relationship without requiring hostname equality.
  assert.match(
    operateStep.env?.PONTE_DATABASE_POOLING ?? "",
    /neon-pooler/,
  );
});
