/**
 * PR-C: trusted confirmation persistence boundary — database tests.
 *
 * These tests prove the SQL authorization boundary of
 * `ponte_anchor_confirm(...)` (migration 018) from the outside:
 *
 * - the function's catalogue shape (owner, SECURITY DEFINER, exact pinned
 *   search_path, exact identity arguments, void result);
 * - the EXECUTE matrix — a genuine `ponte_anchor_confirmer` login can call
 *   it, while the application identities, the anchor operator, the anchor
 *   transition role, the function-owner's own caller identity and PUBLIC
 *   cannot;
 * - the confirmer's zero-table-privilege wall: no direct UPDATE/INSERT/
 *   DELETE/TRUNCATE, no SELECT on any column (protected or not), no
 *   SET ROLE into any privileged role;
 * - the function owner's exact column-level privileges and the exact
 *   membership graph, including transitive SET ROLE reachability with
 *   SET TRUE on every hop;
 * - the positive confirmation write (metadata persisted, failure metadata
 *   cleared, artifacts and evidence untouched, uint256-max block number
 *   stored without rounding) and the full negative matrix (every state,
 *   wrong transaction hash, wrong evidence id, wrong chain, invalid byte
 *   lengths, NULL byteas, invalid numeric block values, invalid
 *   timestamps, missing row, repeated confirmation, concurrent calls);
 * - the confirmation store's fail-closed configuration contract
 *   (`PONTE_ANCHOR_CONFIRMATION_DATABASE_URL` only, principal-pinned URL,
 *   repository TLS policy).
 *
 * What these tests are NOT: they do not verify chain truth, they do not
 * exercise the trusted-reader pipeline (no manifest exists), and they are
 * not end-to-end confirmation coverage — they prove the database boundary
 * and its configuration, deliberately. The confirmer connects genuinely
 * (real `session_user`), and every assertion reads the actual catalogue or
 * the actual row state; nothing here fabricates a trusted verification
 * result.
 */

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { safePool } from "./helpers/safe-pool";
import {
  assertDisposableApplicationTarget,
  assertDisposableBootstrapTarget,
  guardedBootstrapClient,
  guardedBootstrapPool,
  verifyDisposableBootstrapServer,
  withPoolIdentityVerification,
} from "./helpers/bootstrap-target";
import { fixtures, fixturesRead, fixtureScopeAvailable } from "./helpers/fixtures";
import { readRolePasswordVerifier } from "./helpers/principal-pool";
import { pool } from "../src/server/repository";
import { quote } from "../src/lib/quotes";
import {
  KMS_PROVIDER,
  WRAPPED_DEK_ALGORITHM,
  WRAPPED_DEK_FORMAT,
} from "../src/server/evidence/kms";
import {
  ANCHOR_CONFIRM_FUNCTION,
  ANCHOR_CONFIRM_ROLE,
  ANCHOR_CONFIRMER_ROLE,
  ANCHOR_OPERATOR_ROLE,
  ANCHOR_SEARCH_PATH,
  ANCHOR_TRANSITION_ROLE,
  APP_LOGIN_ROLE,
  APP_ROLE,
  DEK_REWRAP_ROLE,
  MIGRATOR_ROLE,
  OWNER_ROLE,
  PONTE_SCHEMA,
  REWRAP_OPERATOR_ROLE,
  ROUTING_LOCK_ROLE,
} from "../src/server/database-provisioning";
import {
  AnchorConfirmationError,
  ANCHOR_CONFIRMATION_DATABASE_URL_VARIABLE,
  ANCHOR_CONFIRMATION_STATEMENT,
  createAnchorConfirmationStore,
  resolveAnchorConfirmationStore,
} from "../src/server/evidence/confirmation-store";

const bootstrapUrl = process.env.PONTE_BOOTSTRAP_DATABASE_URL;
const provisioned = Boolean(bootstrapUrl) && fixtureScopeAvailable();

const REGISTRY = "0x1111111111111111111111111111111111111111";
const ATTESTOR = "0x3333333333333333333333333333333333333333";
const TX_HASH = `0x${"cc".repeat(32)}`;
const BLOCK_HASH = `0x${"dd".repeat(32)}`;
const CONFIRMED_AT = new Date("2026-03-04T05:06:07.890Z");
/** Largest uint256 — proves the unconstrained numeric path stores 78 digits. */
const MAX_UINT256 =
  "115792089237316195423570985008687907853269984665640564039457584007913129639935";
const CONFIRM_FN = `${PONTE_SCHEMA}.ponte_anchor_confirm(uuid, bytea, bytea, timestamptz, numeric, bytea, bytea)`;

let bootstrap: Pool;
let confirmer: Pool;
let confirmerUrl: string;
/** Verifies the bootstrap server's identity immediately before a mutation. */
async function verifyBootstrap(): Promise<void> {
  await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
    bootstrap!.query(sql),
  );
}


function bytes32(value: number) {
  return Buffer.alloc(32, value);
}

/** Builds a URL for `user` from the app database URL, dropping parameters. */
function connectionUrlAs(base: string, user: string, password: string): string {
  const url = new URL(base);
  url.username = user;
  url.password = password;
  url.search = "";
  url.hash = "";
  return url.toString();
}

type Seeded = {
  evidenceId: string;
  outboxId: string;
  publicEvidenceId: Buffer;
  payloadHash: Buffer;
};

/**
 * The synthetic invoice document. The invoices table derives six NOT NULL
 * columns from `data` (supplier, wallet, description, due date, funding
 * and settlement currency), so every insert of an invoice — seeding and
 * the wrong-chain transaction alike — must carry the full document.
 */
function invoiceDocument(invoiceId: string) {
  const fundingMinor = "2500001";
  return {
    id: invoiceId,
    reference: `ANCHOR-${invoiceId}`,
    supplier: "Anchor boundary test supplier",
    wallet: `0x${"b".repeat(40)}`,
    amount: 25000.01,
    fundingMinor,
    fundingCurrency: "BRL",
    settlementCurrency: "USDG",
    due: "2027-12-20",
    description: "Synthetic anchor boundary test only",
    status: "Funded",
    created: "2026-11-16",
    quote: quote({ fundingMinor }),
  };
}

/**
 * Seeds one outbox row (plus its evidence and tenant scaffolding) in the
 * requested state. Non-`pending` states carry the complete four-column
 * artifact set (the migration-017 all-or-nothing rule) with
 * `attempt_count = 0`, exactly like the established `markSubmitted`
 * fixture; `failureMetadata` primes `last_failure_*` so a confirmation
 * must clear it.
 */
async function seedRow(
  state:
    | "pending"
    | "retryable"
    | "submitted"
    | "failed"
    | "reconciliation_required",
  options: { failureMetadata?: boolean } = {},
): Promise<Seeded> {
  const businessId = randomUUID();
  const userId = randomUUID();
  const invoiceId = randomUUID();
  const quoteId = randomUUID();
  const evidenceId = randomUUID();
  const outboxId = randomUUID();
  const publicEvidenceId = randomBytes(32);
  const payloadHash = bytes32(0xbb);
  const registryAddress = Buffer.from(REGISTRY.slice(2), "hex");
  const invoice = invoiceDocument(invoiceId);

  await fixtures("INSERT INTO businesses(id,name) VALUES($1,$2)", [
    businessId,
    "Anchor boundary test business",
  ]);
  await fixtures("INSERT INTO users(id,email) VALUES($1,$2)", [
    userId,
    `${userId}@example.invalid`,
  ]);
  await fixtures(
    "INSERT INTO memberships(business_id,user_id,role,status) VALUES($1,$2,'admin','active')",
    [businessId, userId],
  );
  await pool.query(
    "INSERT INTO invoices(id,business_id,reference,funding_minor,status,data) VALUES($1,$2,$3,$4,$5,$6)",
    [
      invoiceId,
      businessId,
      invoice.reference,
      invoice.fundingMinor,
      invoice.status,
      JSON.stringify(invoice),
    ],
  );
  await pool.query(
    "INSERT INTO quotes(id,business_id,invoice_id,source,simulated,data,expires_at) VALUES($1,$2,$3,'simulation-fixed-525',true,$4,$5)",
    [
      quoteId,
      businessId,
      invoiceId,
      JSON.stringify(invoice.quote),
      new Date("2027-12-20T00:00:00.123Z"),
    ],
  );
  await pool.query(
    "INSERT INTO route_decision_evidence(id,business_id,invoice_id,quote_id,created_by_user_id,routing_correlation_id,public_evidence_id,evidence_schema_version,quote_schema_version,chain_id,registry_address,sequence,evidence_kind,selected_route_code,quote_snapshot_hash,previous_payload_hash,payload_hash,envelope_version,content_algorithm,ciphertext,nonce,authentication_tag,wrapped_dek,kms_provider,wrapped_dek_algorithm,wrapped_dek_format,kms_key_reference,kms_key_version,aad_version) VALUES($1,$2,$3,$4,$5,$6,$7,1,1,'421614',$8,'1',1,2,$9,$10,$11,1,'AES-256-GCM',$12,$13,$14,$15,$16,$17,$18,'local-test-only/tests/evidence','local-test-only/tests/v1',1)",
    [
      evidenceId,
      businessId,
      invoiceId,
      quoteId,
      userId,
      randomUUID(),
      publicEvidenceId,
      registryAddress,
      bytes32(0x03),
      Buffer.alloc(32),
      payloadHash,
      Buffer.alloc(24, 5),
      Buffer.alloc(12, 6),
      Buffer.alloc(16, 7),
      Buffer.alloc(48, 8),
      KMS_PROVIDER.LOCAL_TEST_ONLY,
      WRAPPED_DEK_ALGORITHM.LOCAL_TEST_RANDOM_BYTES_V1,
      WRAPPED_DEK_FORMAT.LOCAL_TEST_RANDOM_BYTES_V1,
    ],
  );
  await fixtures("INSERT INTO evidence_outbox(id,evidence_record_id) VALUES($1,$2)", [
    outboxId,
    evidenceId,
  ]);

  if (state !== "pending") {
    const submittedAt = state === "submitted" ? new Date() : null;
    await fixtures(
      `UPDATE evidence_outbox
          SET submission_state=$2,
              transaction_nonce=1,
              calldata_hash=$4,
              transaction_hash=$3,
              signed_transaction=$5,
              submitted_at=$6,
              last_failure_class=$7,
              last_failure_at=$8
        WHERE id=$1`,
      [
        outboxId,
        state,
        Buffer.from(TX_HASH.slice(2), "hex"),
        Buffer.from("ab".repeat(32), "hex"),
        Buffer.from("deadbeef".repeat(4), "hex"),
        submittedAt,
        options.failureMetadata ? "rpc_unavailable" : null,
        options.failureMetadata ? new Date() : null,
      ],
    );
  }

  return { evidenceId, outboxId, publicEvidenceId, payloadHash };
}

type ConfirmArgs = {
  outboxId: string;
  evidencePublicId: Buffer;
  transactionHash: Buffer;
  confirmedAt: Date;
  confirmedBlockNumber: string;
  confirmedBlockHash: Buffer;
  attestorAddress: Buffer;
};

function confirmArgs(
  outboxId: string,
  publicEvidenceId: Buffer,
  overrides: Partial<ConfirmArgs> = {},
): ConfirmArgs {
  return {
    outboxId,
    evidencePublicId: publicEvidenceId,
    transactionHash: Buffer.from(TX_HASH.slice(2), "hex"),
    confirmedAt: CONFIRMED_AT,
    confirmedBlockNumber: "9876543",
    confirmedBlockHash: Buffer.from(BLOCK_HASH.slice(2), "hex"),
    attestorAddress: Buffer.from(ATTESTOR.slice(2), "hex"),
    ...overrides,
  };
}

function paramList(args: ConfirmArgs): unknown[] {
  return [
    args.outboxId,
    args.evidencePublicId,
    args.transactionHash,
    args.confirmedAt,
    args.confirmedBlockNumber,
    args.confirmedBlockHash,
    args.attestorAddress,
  ];
}

/**
 * Every direct invocation in this suite runs the confirmation store's own
 * statement — the same schema-qualified `public.ponte_anchor_confirm(...)`
 * call the store issues — so the tests exercise exactly the qualified
 * function, never an unqualified name that `search_path` could redirect.
 */
function confirmSql(): string {
  return ANCHOR_CONFIRMATION_STATEMENT.confirm;
}

/** Asserts a fixed-text 22023 rejection from the confirmation function. */
async function expectConfirmRejection(
  promise: Promise<unknown>,
  classification: string,
): Promise<void> {
  await assert.rejects(promise, (error: { code?: string; message?: string }) => {
    assert.equal(error.code, "22023", `expected 22023 for ${classification}`);
    assert.equal(
      error.message,
      classification,
      `expected fixed classification ${classification}`,
    );
    return true;
  });
}

type OutboxState = {
  submission_state: string;
  transaction_hash: Buffer | null;
  transaction_nonce: string | null;
  calldata_hash: Buffer | null;
  signed_transaction: Buffer | null;
  submitted_at: Date | null;
  confirmed_at: Date | null;
  confirmed_block_number: string | null;
  confirmed_block_hash: Buffer | null;
  attestor_address: Buffer | null;
  last_failure_class: string | null;
  last_failure_at: Date | null;
};

async function stateOf(outboxId: string): Promise<OutboxState> {
  const result = await fixturesRead(
    `SELECT submission_state, transaction_hash, transaction_nonce, calldata_hash,
            signed_transaction, submitted_at, confirmed_at, confirmed_block_number,
            confirmed_block_hash, attestor_address, last_failure_class, last_failure_at
       FROM evidence_outbox WHERE id=$1`,
    [outboxId],
  );
  return result.rows[0] as OutboxState;
}

/** Runs `fn` with the bootstrap client presenting `role` as current_user. */
async function withRole<T>(
  role: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await bootstrap.connect();
  try {
    // Identity verified on this exact connection immediately before the
    // pinned SET ROLE session (mid-session verification observes
    // current_user, which the pin changes).
    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
      client.query(sql),
    );
    await client.query(`SET ROLE ${role}`);
    return await fn(client);
  } finally {
    await client.query("RESET ROLE").catch(() => {});
    client.release();
  }
}

async function hasExecute(grantee: string): Promise<boolean> {
  const result = await bootstrap.query<{ can: boolean }>(
    `SELECT has_function_privilege($1, $2::text, 'EXECUTE') AS can`,
    [grantee, CONFIRM_FN],
  );
  return result.rows[0]?.can === true;
}

before(async () => {
  if (!provisioned) return;
  // Fail closed before any connection exists: an unapproved bootstrap
  // target must be rejected before CREATE/DROP DATABASE can be reached.
  assertDisposableBootstrapTarget(bootstrapUrl);
  bootstrap = guardedBootstrapPool(bootstrapUrl, (config) =>
    safePool({ ...config, max: 2 }),
  );
  await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
    bootstrap.query(sql),
  );

  // Readiness: Phase 1 must have created both roles and migration 018 must
  // have created the function (the CI workflow and every provisioning suite
  // order them this way). A missing surface is an explicit failure with the
  // remedy, not a silent skip.
  const ready = await bootstrap.query(
    `SELECT to_regprocedure('${CONFIRM_FN}') IS NOT NULL AS fn,
            EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ANCHOR_CONFIRM_ROLE}') AS owner_role,
            EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ANCHOR_CONFIRMER_ROLE}') AS confirmer_role`,
  );
  assert.deepEqual(
    ready.rows[0],
    { fn: true, owner_role: true, confirmer_role: true },
    "the confirmation boundary is not provisioned: run db:provision --phase 1, then db:migrate, then db:provision --phase 2",
  );

  // A genuine confirmer login. The confirmer carries no provisioned
  // credential (hosted confirmation credentials are out of scope for PR-C),
  // so an ephemeral password is set for the suite and cleared afterwards —
  // the established anchor-operator CLI pattern.
  const password = randomUUID();
  await verifyBootstrap();
  await bootstrap.query(`ALTER ROLE ${ANCHOR_CONFIRMER_ROLE} PASSWORD '${password}'`);
  assert.ok(process.env.DATABASE_URL, "DATABASE_URL is required");
  assertDisposableApplicationTarget(process.env.DATABASE_URL);
  confirmerUrl = connectionUrlAs(
    process.env.DATABASE_URL,
    ANCHOR_CONFIRMER_ROLE,
    password,
  );
  confirmer = safePool(
    withPoolIdentityVerification(
      {
        connectionString: confirmerUrl,
        user: "ponte_anchor_confirmer",
        max: 6,
      },
      (query) =>
        verifyDisposableBootstrapServer(confirmerUrl, query, {
          expectedRole: "ponte_anchor_confirmer",
        }),
    ),
  );
});

after(async () => {
  await confirmer?.end().catch(() => {});
  await pool.end().catch(() => {});
  if (bootstrap) {
    await verifyBootstrap();
    await bootstrap
      .query(`ALTER ROLE ${ANCHOR_CONFIRMER_ROLE} PASSWORD NULL`)
      .catch(() => {});
    await bootstrap.end().catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// Confirmation store configuration (no database required)
// ---------------------------------------------------------------------------

describe("confirmation store configuration", () => {
  test("fails closed when PONTE_ANCHOR_CONFIRMATION_DATABASE_URL is absent, with no DATABASE_URL fallback", () => {
    assert.throws(
      () =>
        resolveAnchorConfirmationStore({
          DATABASE_URL: "postgres://ponte_app_login:secret@localhost:54329/ponte",
        }),
      (error: AnchorConfirmationError) =>
        error instanceof AnchorConfirmationError &&
        error.code === "CONFIRMATION_URL_MISSING",
      "the app database URL must never substitute for the confirmer URL",
    );
    assert.equal(
      ANCHOR_CONFIRMATION_DATABASE_URL_VARIABLE,
      "PONTE_ANCHOR_CONFIRMATION_DATABASE_URL",
    );
  });

  test("refuses a URL whose principal is not the confirmer, before any socket", () => {
    assert.throws(
      () =>
        createAnchorConfirmationStore(
          `postgres://${OWNER_ROLE}@localhost:54329/ponte`,
        ),
      (error: AnchorConfirmationError) =>
        error instanceof AnchorConfirmationError &&
        error.code === "CONFIRMATION_URL_IDENTITY",
    );
  });

  test("requires the repository TLS policy for remote endpoints", () => {
    assert.throws(
      () =>
        createAnchorConfirmationStore(
          `postgres://${ANCHOR_CONFIRMER_ROLE}@db.example.invalid:5432/ponte`,
        ),
      (error: AnchorConfirmationError) =>
        error instanceof AnchorConfirmationError &&
        error.code === "TLS_REQUIRED",
    );
    assert.throws(
      () =>
        createAnchorConfirmationStore(
          `postgres://${ANCHOR_CONFIRMER_ROLE}@db.example.invalid:5432/ponte?sslmode=require`,
        ),
      (error: AnchorConfirmationError) =>
        error instanceof AnchorConfirmationError &&
        error.code === "TLS_REQUIRED",
      "verify-full is the only acceptable remote sslmode",
    );
  });

  test("the confirmation statement remains schema-qualified to public", () => {
    // Regression: the store must call `public.ponte_anchor_confirm(...)`
    // explicitly. An unqualified name would resolve through the session
    // search_path, so any drift back to `SELECT ponte_anchor_confirm(...)`
    // (or to a different schema) fails here.
    assert.equal(
      ANCHOR_CONFIRMATION_STATEMENT.confirm,
      "SELECT public.ponte_anchor_confirm($1, $2, $3, $4, $5, $6, $7)",
      "the store's confirmation statement must be schema-qualified to public",
    );
  });
});

// ---------------------------------------------------------------------------
// The database boundary (requires the provisioned local/CI cluster)
// ---------------------------------------------------------------------------

describe(
  "anchor confirmation database boundary",
  { skip: !provisioned ? "PONTE_BOOTSTRAP_DATABASE_URL not set" : false },
  () => {
    describe("genuine confirmer identity", () => {
      test("session_user and current_user are ponte_anchor_confirmer on a real login", async () => {
        const client = await confirmer.connect();
        try {
          const result = await client.query<{
            session_user: string;
            current_user: string;
          }>("SELECT session_user, current_user");
          assert.equal(result.rows[0].session_user, ANCHOR_CONFIRMER_ROLE);
          assert.equal(result.rows[0].current_user, ANCHOR_CONFIRMER_ROLE);
        } finally {
          client.release();
        }
      });

      test("the confirmer cannot hold or assume any privileged role (SET ROLE walls)", async () => {
        for (const role of [
          ANCHOR_CONFIRM_ROLE,
          OWNER_ROLE,
          APP_ROLE,
          ANCHOR_OPERATOR_ROLE,
          ANCHOR_TRANSITION_ROLE,
        ]) {
          await assert.rejects(
            confirmer.query(`SET ROLE ${role}`),
            (error: { code?: string }) => error.code === "42501",
            `confirmer must not SET ROLE to ${role}`,
          );
        }
      });
    });

    describe("function catalogue shape", () => {
      test("owner, SECURITY DEFINER, exact pinned search_path, exact arguments, void result", async () => {
        const result = await bootstrap.query<{
          owner: string;
          prosecdef: boolean;
          proconfig: string[] | null;
          args: string;
          result: string;
          overloads: number;
        }>(
          `SELECT p.proowner::regrole::text AS owner,
                  p.prosecdef,
                  p.proconfig,
                  pg_get_function_identity_arguments(p.oid) AS args,
                  pg_get_function_result(p.oid) AS result,
                  (SELECT COUNT(*) FROM pg_proc p2
                     JOIN pg_namespace n2 ON n2.oid = p2.pronamespace
                    WHERE n2.nspname = '${PONTE_SCHEMA}'
                      AND p2.proname = '${ANCHOR_CONFIRM_FUNCTION.name}') AS overloads
             FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = '${PONTE_SCHEMA}'
              AND p.proname = '${ANCHOR_CONFIRM_FUNCTION.name}'`,
        );
        assert.equal(result.rows.length, 1);
        const row = result.rows[0];
        assert.equal(row.owner, ANCHOR_CONFIRM_ROLE);
        assert.equal(row.prosecdef, true);
        assert.deepEqual(row.proconfig, [ANCHOR_SEARCH_PATH]);
        assert.equal(row.args, ANCHOR_CONFIRM_FUNCTION.args);
        assert.equal(row.result, "void");
        assert.equal(Number(row.overloads), 1);
      });
    });

    describe("EXECUTE matrix", () => {
      test("only the confirmer (and the owner's implicit right) hold EXECUTE; PUBLIC and every other role are denied", async () => {
        assert.equal(await hasExecute(ANCHOR_CONFIRMER_ROLE), true);
        assert.equal(await hasExecute("public"), false);
        for (const role of [
          APP_ROLE,
          APP_LOGIN_ROLE,
          MIGRATOR_ROLE,
          OWNER_ROLE,
          ROUTING_LOCK_ROLE,
          DEK_REWRAP_ROLE,
          REWRAP_OPERATOR_ROLE,
          ANCHOR_OPERATOR_ROLE,
          ANCHOR_TRANSITION_ROLE,
        ]) {
          assert.equal(
            await hasExecute(role),
            false,
            `${role} must not hold EXECUTE on the confirmation function`,
          );
        }

        // The explicit ACL contains exactly the owner entry and the
        // confirmer's grant, both granted by the owner itself.
        const acl = await bootstrap.query<{
          grantee: string;
          grantor: string;
          privilege_type: string;
        }>(
          `SELECT a.grantee::regrole::text AS grantee,
                  a.grantor::regrole::text AS grantor,
                  a.privilege_type
             FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace,
             LATERAL aclexplode(p.proacl) a
            WHERE n.nspname = '${PONTE_SCHEMA}'
              AND p.proname = '${ANCHOR_CONFIRM_FUNCTION.name}'
            ORDER BY 1, 2, 3`,
        );
        assert.deepEqual(acl.rows, [
          {
            grantee: ANCHOR_CONFIRM_ROLE,
            grantor: ANCHOR_CONFIRM_ROLE,
            privilege_type: "EXECUTE",
          },
          {
            grantee: ANCHOR_CONFIRMER_ROLE,
            grantor: ANCHOR_CONFIRM_ROLE,
            privilege_type: "EXECUTE",
          },
        ]);
      });

      test("the application identity (genuine login) cannot invoke the function", async () => {
        const args = confirmArgs(randomUUID(), randomBytes(32));
        await assert.rejects(
          pool.query(confirmSql(), paramList(args)),
          (error: { code?: string }) => error.code === "42501",
        );
      });

      for (const [label, role] of [
        ["ponte_app", APP_ROLE],
        ["ponte_anchor_operator", ANCHOR_OPERATOR_ROLE],
        ["ponte_anchor_transition", ANCHOR_TRANSITION_ROLE],
        ["ponte_owner", OWNER_ROLE],
      ] as const) {
        test(`${label} (assumed identity) cannot invoke the function`, async () => {
          await withRole(role, async (client) => {
            const args = confirmArgs(randomUUID(), randomBytes(32));
            await assert.rejects(
              client.query(confirmSql(), paramList(args)),
              (error: { code?: string }) => error.code === "42501",
            );
          });
        });
      }
    });

    describe("confirmer table-access wall", () => {
      test("no direct UPDATE, INSERT, DELETE or TRUNCATE on lifecycle tables", async () => {
        const outboxId = randomUUID();
        const client = await confirmer.connect();
        try {
          await verifyDisposableBootstrapServer(
            confirmerUrl,
            (sql) => client.query(sql),
            { expectedRole: "ponte_anchor_confirmer" },
          );
          await assert.rejects(
            client.query(
              "UPDATE evidence_outbox SET submission_state='confirmed' WHERE id=$1",
              [outboxId],
            ),
            (error: { code?: string }) => error.code === "42501",
          );
          await assert.rejects(
            client.query(
              "INSERT INTO evidence_outbox(id, evidence_record_id) VALUES($1, $2)",
              [outboxId, randomUUID()],
            ),
            (error: { code?: string }) => error.code === "42501",
          );
          await assert.rejects(
            client.query("DELETE FROM evidence_outbox WHERE id=$1", [outboxId]),
            (error: { code?: string }) => error.code === "42501",
          );
          await assert.rejects(
            client.query("TRUNCATE evidence_outbox"),
            (error: { code?: string }) => error.code === "42501",
          );
          await assert.rejects(
            client.query(
              "UPDATE route_decision_evidence SET sequence='2' WHERE id=$1",
              [randomUUID()],
            ),
            (error: { code?: string }) => error.code === "42501",
          );
        } finally {
          client.release();
        }
      });

      test("no SELECT on any column — protected confirmation columns and plain columns alike", async () => {
        for (const statement of [
          "SELECT confirmed_at FROM evidence_outbox LIMIT 1",
          "SELECT submission_state FROM evidence_outbox LIMIT 1",
          "SELECT id FROM evidence_outbox LIMIT 1",
          "SELECT payload_hash FROM route_decision_evidence LIMIT 1",
        ]) {
          await assert.rejects(
            confirmer.query(statement),
            (error: { code?: string }) => error.code === "42501",
            `confirmer must not read: ${statement}`,
          );
        }
      });
    });

    describe("function-owner column privileges", () => {
      test("exactly the approved column matrix, nothing table-level, nothing elsewhere", async () => {
        const columns = await bootstrap.query<{
          relname: string;
          attname: string;
          privilege_type: string;
        }>(
          `SELECT c.relname, att.attname, acl.privilege_type
             FROM pg_attribute att
             JOIN pg_class c ON c.oid = att.attrelid
             JOIN pg_namespace ns ON ns.oid = c.relnamespace,
             LATERAL aclexplode(att.attacl) acl
            WHERE ns.nspname = '${PONTE_SCHEMA}'
              AND acl.grantee = to_regrole('${ANCHOR_CONFIRM_ROLE}')
            ORDER BY 1, 2, 3`,
        );
        assert.deepEqual(
          columns.rows.filter((r) => r.relname === "evidence_outbox"),
          [
            {
              relname: "evidence_outbox",
              attname: "attestor_address",
              privilege_type: "UPDATE",
            },
            {
              relname: "evidence_outbox",
              attname: "confirmed_at",
              privilege_type: "UPDATE",
            },
            {
              relname: "evidence_outbox",
              attname: "confirmed_block_hash",
              privilege_type: "UPDATE",
            },
            {
              relname: "evidence_outbox",
              attname: "confirmed_block_number",
              privilege_type: "UPDATE",
            },
            {
              relname: "evidence_outbox",
              attname: "evidence_record_id",
              privilege_type: "SELECT",
            },
            {
              relname: "evidence_outbox",
              attname: "id",
              privilege_type: "SELECT",
            },
            {
              relname: "evidence_outbox",
              attname: "last_failure_at",
              privilege_type: "UPDATE",
            },
            {
              relname: "evidence_outbox",
              attname: "last_failure_class",
              privilege_type: "UPDATE",
            },
            {
              relname: "evidence_outbox",
              attname: "submission_state",
              privilege_type: "SELECT",
            },
            {
              relname: "evidence_outbox",
              attname: "submission_state",
              privilege_type: "UPDATE",
            },
            {
              relname: "evidence_outbox",
              attname: "transaction_hash",
              privilege_type: "SELECT",
            },
          ],
        );
        assert.deepEqual(
          columns.rows.filter((r) => r.relname === "route_decision_evidence"),
          [
            {
              relname: "route_decision_evidence",
              attname: "chain_id",
              privilege_type: "SELECT",
            },
            {
              relname: "route_decision_evidence",
              attname: "id",
              privilege_type: "SELECT",
            },
            {
              relname: "route_decision_evidence",
              attname: "public_evidence_id",
              privilege_type: "SELECT",
            },
          ],
        );

        const tableLevel = await bootstrap.query<{ count: string }>(
          `SELECT COUNT(*) AS count
             FROM pg_class c
             JOIN pg_namespace ns ON ns.oid = c.relnamespace,
             LATERAL aclexplode(c.relacl) acl
            WHERE ns.nspname = '${PONTE_SCHEMA}'
              AND acl.grantee = to_regrole('${ANCHOR_CONFIRM_ROLE}')`,
        );
        assert.equal(tableLevel.rows[0].count, "0");

        const confirmerRelations = await bootstrap.query<{ count: string }>(
          `SELECT (
             (SELECT COUNT(*)
                FROM pg_class c
                JOIN pg_namespace ns ON ns.oid = c.relnamespace,
                LATERAL aclexplode(c.relacl) acl
               WHERE ns.nspname = '${PONTE_SCHEMA}'
                 AND acl.grantee = to_regrole('${ANCHOR_CONFIRMER_ROLE}'))
           + (SELECT COUNT(*)
                FROM pg_attribute att
                JOIN pg_class c ON c.oid = att.attrelid
                JOIN pg_namespace ns ON ns.oid = c.relnamespace,
                LATERAL aclexplode(att.attacl) acl
               WHERE ns.nspname = '${PONTE_SCHEMA}'
                 AND acl.grantee = to_regrole('${ANCHOR_CONFIRMER_ROLE}'))
           ) AS count`,
        );
        assert.equal(confirmerRelations.rows[0].count, "0");
      });
    });

    describe("membership graph and SET ROLE reachability", () => {
      test("the only administrative relationship is the owner-to-function-owner transfer membership", async () => {
        const rows = await bootstrap.query<{
          member: string;
          inherit_option: boolean;
          set_option: boolean;
          admin_option: boolean;
        }>(
          `SELECT am.member::regrole::text AS member,
                  am.inherit_option, am.set_option, am.admin_option
             FROM pg_auth_members am
            WHERE am.roleid = '${ANCHOR_CONFIRM_ROLE}'::regrole
            ORDER BY 1`,
        );
        const ownerRow = rows.rows.find((r) => r.member === OWNER_ROLE);
        assert.deepEqual(
          ownerRow,
          {
            member: OWNER_ROLE,
            inherit_option: false,
            set_option: true,
            admin_option: false,
          },
          "the transfer membership must be exactly INHERIT FALSE, SET TRUE, ADMIN FALSE",
        );
        for (const row of rows.rows) {
          if (row.member === OWNER_ROLE) continue;
          assert.ok(
            row.admin_option && !row.inherit_option && !row.set_option,
            `only an automatic ADMIN OPTION row may accompany the transfer membership, found ${row.member}`,
          );
        }
      });

      test("the confirmer is a leaf with no memberships in either direction", async () => {
        const rows = await bootstrap.query(
          `SELECT COUNT(*) AS count FROM pg_auth_members
            WHERE roleid = '${ANCHOR_CONFIRMER_ROLE}'::regrole
               OR member = '${ANCHOR_CONFIRMER_ROLE}'::regrole`,
        );
        assert.equal(rows.rows[0].count, "0");
      });

      test("transitive SET ROLE reachability holds with SET TRUE on every hop (migrator -> owner -> function owner)", async () => {
        // Genuine migrator session: SET ROLE capability derives from the
        // session user, so this chain (migrator ∈ owner ∈ confirm, both
        // hops SET TRUE) is proven from a real non-superuser login rather
        // than presented from a superuser session.
        assert.ok(
          process.env.PONTE_TEST_ADMIN_DATABASE_URL,
          "PONTE_TEST_ADMIN_DATABASE_URL (ponte_migrator) is required",
        );
        const migratorPool = safePool({
          connectionString: process.env.PONTE_TEST_ADMIN_DATABASE_URL,
          max: 1,
        });
        try {
          const client = await migratorPool.connect();
          try {
            const session = await client.query<{ session_user: string }>(
              "SELECT session_user",
            );
            assert.equal(session.rows[0].session_user, MIGRATOR_ROLE);
            await client.query(`SET ROLE ${OWNER_ROLE}`);
            await client.query(`SET ROLE ${ANCHOR_CONFIRM_ROLE}`);
            const who = await client.query<{ current_user: string }>(
              "SELECT current_user",
            );
            assert.equal(who.rows[0].current_user, ANCHOR_CONFIRM_ROLE);
          } finally {
            await client.query("RESET ROLE").catch(() => {});
            client.release();
          }
        } finally {
          await migratorPool.end().catch(() => {});
        }
      });

      test("the application identities cannot SET ROLE into either confirmation role", async () => {
        // ponte_app (NOLOGIN): a session authorization switch makes it the
        // real session user, which is what SET ROLE capability is checked
        // against — the wall must hold for the application role itself.
        {
          const client = await bootstrap.connect();
          try {
            await client.query(`SET SESSION AUTHORIZATION ${APP_ROLE}`);
            const session = await client.query<{ session_user: string }>(
              "SELECT session_user",
            );
            assert.equal(session.rows[0].session_user, APP_ROLE);
            for (const role of [ANCHOR_CONFIRM_ROLE, ANCHOR_CONFIRMER_ROLE]) {
              await assert.rejects(
                client.query(`SET ROLE ${role}`),
                (error: { code?: string }) => error.code === "42501",
              );
            }
          } finally {
            await client.query("RESET SESSION AUTHORIZATION").catch(() => {});
            await client.query("RESET ROLE").catch(() => {});
            client.release();
          }
        }

        // ponte_app_login (genuine login on the repository's app URL): the
        // same walls from a real session, no superuser anywhere in the
        // session's lineage.
        assert.ok(process.env.DATABASE_URL, "DATABASE_URL is required");
        const appPool = safePool({
          connectionString: process.env.DATABASE_URL,
          max: 2,
        });
        try {
          const client = await appPool.connect();
          try {
            const session = await client.query<{ session_user: string }>(
              "SELECT session_user",
            );
            assert.equal(session.rows[0].session_user, APP_LOGIN_ROLE);
            for (const role of [ANCHOR_CONFIRM_ROLE, ANCHOR_CONFIRMER_ROLE]) {
              await assert.rejects(
                client.query(`SET ROLE ${role}`),
                (error: { code?: string }) => error.code === "42501",
              );
            }
          } finally {
            client.release();
          }
        } finally {
          await appPool.end().catch(() => {});
        }
      });
    });

    describe("positive confirmation", () => {
      test("a correct submitted row becomes confirmed with full metadata, cleared failure metadata, and untouched artifacts/evidence", async () => {
        const seeded = await seedRow("submitted", { failureMetadata: true });
        const before = await stateOf(seeded.outboxId);
        assert.equal(before.submission_state, "submitted");
        assert.equal(before.last_failure_class, "rpc_unavailable");

        const args = confirmArgs(seeded.outboxId, seeded.publicEvidenceId, {
          confirmedBlockNumber: MAX_UINT256,
        });
        const client = await confirmer.connect();
        try {
          const result = await client.query(confirmSql(), paramList(args));
          assert.equal(result.rows.length, 1);
        } finally {
          client.release();
        }

        const after = await stateOf(seeded.outboxId);
        assert.equal(after.submission_state, "confirmed");
        assert.equal(after.confirmed_at?.getTime(), CONFIRMED_AT.getTime());
        assert.equal(
          after.confirmed_block_number,
          MAX_UINT256,
          "78 digits must persist without rounding",
        );
        assert.deepEqual(
          after.confirmed_block_hash,
          Buffer.from(BLOCK_HASH.slice(2), "hex"),
        );
        assert.deepEqual(
          after.attestor_address,
          Buffer.from(ATTESTOR.slice(2), "hex"),
        );
        assert.equal(after.last_failure_class, null);
        assert.equal(after.last_failure_at, null);
        // Artifacts and evidence identity are never written by the function.
        assert.equal(after.transaction_hash?.toString("hex"), TX_HASH.slice(2));
        assert.equal(after.transaction_nonce, before.transaction_nonce);
        assert.deepEqual(after.calldata_hash, before.calldata_hash);
        assert.deepEqual(after.signed_transaction, before.signed_transaction);
        assert.equal(
          after.submitted_at?.getTime(),
          before.submitted_at?.getTime(),
        );

        const evidence = await fixturesRead(
          "SELECT payload_hash, public_evidence_id FROM route_decision_evidence WHERE id=$1",
          [seeded.evidenceId],
        );
        assert.deepEqual(evidence.rows[0].payload_hash, seeded.payloadHash);
        assert.deepEqual(
          evidence.rows[0].public_evidence_id,
          seeded.publicEvidenceId,
        );
      });
    });

    describe("negative confirmations", () => {
      test("pending, retryable, failed and reconciliation_required rows are refused", async () => {
        for (const state of [
          "pending",
          "retryable",
          "failed",
          "reconciliation_required",
        ] as const) {
          const seeded = await seedRow(state);
          const args = confirmArgs(seeded.outboxId, seeded.publicEvidenceId);
          await expectConfirmRejection(
            confirmer.query(confirmSql(), paramList(args)),
            "confirm_state_not_submitted",
          );
          assert.equal((await stateOf(seeded.outboxId)).submission_state, state);
        }
      });

      test("a repeated confirmation of an already-confirmed row is refused and does not rewrite metadata", async () => {
        const seeded = await seedRow("submitted");
        const args = confirmArgs(seeded.outboxId, seeded.publicEvidenceId);
        await confirmer.query(confirmSql(), paramList(args));
        const first = await stateOf(seeded.outboxId);

        const later = new Date(CONFIRMED_AT.getTime() + 60_000);
        await expectConfirmRejection(
          confirmer.query(
            confirmSql(),
            paramList({ ...args, confirmedAt: later }),
          ),
          "confirm_state_not_submitted",
        );
        const again = await stateOf(seeded.outboxId);
        assert.equal(
          again.confirmed_at?.getTime(),
          first.confirmed_at?.getTime(),
        );
      });

      test("a transaction hash that differs from the persisted hash is refused", async () => {
        const seeded = await seedRow("submitted");
        const args = confirmArgs(seeded.outboxId, seeded.publicEvidenceId, {
          transactionHash: Buffer.from("ee".repeat(32), "hex"),
        });
        await expectConfirmRejection(
          confirmer.query(confirmSql(), paramList(args)),
          "confirm_transaction_hash_mismatch",
        );
        assert.equal((await stateOf(seeded.outboxId)).submission_state, "submitted");
      });

      test("an evidence public id that differs from the persisted id is refused", async () => {
        const seeded = await seedRow("submitted");
        const args = confirmArgs(seeded.outboxId, randomBytes(32));
        await expectConfirmRejection(
          confirmer.query(confirmSql(), paramList(args)),
          "confirm_evidence_public_id_mismatch",
        );
        assert.equal((await stateOf(seeded.outboxId)).submission_state, "submitted");
      });

      test("an evidence row whose chain is not 421614 is refused by the function's own re-read", async () => {
        // The table CHECK pins chain_id = 421614, so the wrong-chain path is
        // unreachable through any normal insert. The bad row is created
        // inside a transaction that drops the CHECK, runs the function as
        // the confirmer identity, and rolls everything back — the
        // constraint, the rows and the role switch all disappear together.
        const client = await bootstrap.connect();
        try {
          await client.query("BEGIN");
          const constraint = await client.query<{ conname: string }>(
            `SELECT conname FROM pg_constraint
              WHERE conrelid = 'route_decision_evidence'::regclass
                AND pg_get_constraintdef(oid) LIKE '%chain_id =%'`,
          );
          assert.ok(
            constraint.rows[0],
            "the chain CHECK must exist before the test",
          );
          await client.query(
            `ALTER TABLE route_decision_evidence DROP CONSTRAINT ${constraint.rows[0].conname}`,
          );

          const businessId = randomUUID();
          const userId = randomUUID();
          const invoiceId = randomUUID();
          const quoteId = randomUUID();
          const evidenceId = randomUUID();
          const outboxId = randomUUID();
          const publicEvidenceId = randomBytes(32);
          await client.query("INSERT INTO businesses(id,name) VALUES($1,$2)", [
            businessId,
            "Anchor boundary chain test business",
          ]);
          await client.query("INSERT INTO users(id,email) VALUES($1,$2)", [
            userId,
            `${userId}@example.invalid`,
          ]);
          await client.query(
            "INSERT INTO memberships(business_id,user_id,role,status) VALUES($1,$2,'admin','active')",
            [businessId, userId],
          );
          await client.query(
            "INSERT INTO invoices(id,business_id,reference,funding_minor,status,data) VALUES($1,$2,$3,$4,$5,$6)",
            [
              invoiceId,
              businessId,
              `ANCHOR-${invoiceId}`,
              "2500001",
              "Funded",
              JSON.stringify(invoiceDocument(invoiceId)),
            ],
          );
          await client.query(
            "INSERT INTO quotes(id,business_id,invoice_id,source,simulated,data,expires_at) VALUES($1,$2,$3,'simulation-fixed-525',true,$4,$5)",
            [
              quoteId,
              businessId,
              invoiceId,
              "{}",
              new Date("2027-12-20T00:00:00.123Z"),
            ],
          );
          await client.query(
            "INSERT INTO route_decision_evidence(id,business_id,invoice_id,quote_id,created_by_user_id,routing_correlation_id,public_evidence_id,evidence_schema_version,quote_schema_version,chain_id,registry_address,sequence,evidence_kind,selected_route_code,quote_snapshot_hash,previous_payload_hash,payload_hash,envelope_version,content_algorithm,ciphertext,nonce,authentication_tag,wrapped_dek,kms_provider,wrapped_dek_algorithm,wrapped_dek_format,kms_key_reference,kms_key_version,aad_version) VALUES($1,$2,$3,$4,$5,$6,$7,1,1,'999999',$8,'1',1,2,$9,$10,$11,1,'AES-256-GCM',$12,$13,$14,$15,$16,$17,$18,'local-test-only/tests/evidence','local-test-only/tests/v1',1)",
            [
              evidenceId,
              businessId,
              invoiceId,
              quoteId,
              userId,
              randomUUID(),
              publicEvidenceId,
              Buffer.from(REGISTRY.slice(2), "hex"),
              bytes32(0x03),
              Buffer.alloc(32),
              bytes32(0xbb),
              Buffer.alloc(24, 5),
              Buffer.alloc(12, 6),
              Buffer.alloc(16, 7),
              Buffer.alloc(48, 8),
              KMS_PROVIDER.LOCAL_TEST_ONLY,
              WRAPPED_DEK_ALGORITHM.LOCAL_TEST_RANDOM_BYTES_V1,
              WRAPPED_DEK_FORMAT.LOCAL_TEST_RANDOM_BYTES_V1,
            ],
          );
          // PR-E1: the audit capture trigger only accepts the four approved
          // writer identities as current_user, so the setup row is inserted
          // as ponte_owner (the bootstrap superuser may assume it) rather
          // than as the superuser itself.
          await client.query("SET LOCAL ROLE ponte_owner");
          await client.query(
            "INSERT INTO evidence_outbox(id,evidence_record_id) VALUES($1,$2)",
            [outboxId, evidenceId],
          );
          await client.query("RESET ROLE");

          await client.query(`SET LOCAL ROLE ${ANCHOR_CONFIRMER_ROLE}`);
          const who = await client.query<{
            current_user: string;
            session_user: string;
          }>("SELECT current_user, session_user");
          assert.equal(who.rows[0].current_user, ANCHOR_CONFIRMER_ROLE);
          await expectConfirmRejection(
            client.query(
              confirmSql(),
              paramList(confirmArgs(outboxId, publicEvidenceId)),
            ),
            "confirm_chain_mismatch",
          );
          await client.query("ROLLBACK");
        } finally {
          await client.query("ROLLBACK").catch(() => {});
          client.release();
        }
      });

      test("bytea parameters are NULL-checked and size-checked (32/32/32/20)", async () => {
        const seeded = await seedRow("submitted");
        const base = confirmArgs(seeded.outboxId, seeded.publicEvidenceId);
        const cases: Array<[string, Partial<ConfirmArgs>]> = [
          [
            "confirm_evidence_public_id_invalid",
            { evidencePublicId: null as unknown as Buffer },
          ],
          [
            "confirm_evidence_public_id_invalid",
            { evidencePublicId: randomBytes(31) },
          ],
          [
            "confirm_transaction_hash_invalid",
            { transactionHash: null as unknown as Buffer },
          ],
          [
            "confirm_transaction_hash_invalid",
            { transactionHash: randomBytes(33) },
          ],
          [
            "confirm_block_hash_invalid",
            { confirmedBlockHash: null as unknown as Buffer },
          ],
          [
            "confirm_block_hash_invalid",
            { confirmedBlockHash: randomBytes(31) },
          ],
          [
            "confirm_attestor_address_invalid",
            { attestorAddress: null as unknown as Buffer },
          ],
          [
            "confirm_attestor_address_invalid",
            { attestorAddress: randomBytes(19) },
          ],
        ];
        for (const [classification, overrides] of cases) {
          await expectConfirmRejection(
            confirmer.query(confirmSql(), paramList({ ...base, ...overrides })),
            classification,
          );
        }
        assert.equal((await stateOf(seeded.outboxId)).submission_state, "submitted");
      });

      test("the block number rejects NULL, NaN, infinities, negative, fractional and above-uint256 values", async () => {
        const seeded = await seedRow("submitted");
        const base = confirmArgs(seeded.outboxId, seeded.publicEvidenceId);
        for (const value of [
          null,
          "NaN",
          "Infinity",
          "-Infinity",
          "-1",
          "1.5",
          String(BigInt(MAX_UINT256) + 1n),
        ]) {
          await expectConfirmRejection(
            confirmer.query(
              confirmSql(),
              paramList({ ...base, confirmedBlockNumber: value as string }),
            ),
            "confirm_block_number_invalid",
          );
        }
        assert.equal((await stateOf(seeded.outboxId)).submission_state, "submitted");
      });

      test("the confirmation timestamp rejects NULL and both infinities", async () => {
        const seeded = await seedRow("submitted");
        const base = confirmArgs(seeded.outboxId, seeded.publicEvidenceId);
        for (const value of [null, "infinity", "-infinity"]) {
          await expectConfirmRejection(
            confirmer.query(
              confirmSql(),
              paramList({ ...base, confirmedAt: value as unknown as Date }),
            ),
            "confirm_timestamp_invalid",
          );
        }
        assert.equal((await stateOf(seeded.outboxId)).submission_state, "submitted");
      });

      test("a missing outbox row and a NULL outbox id are refused", async () => {
        const args = confirmArgs(randomUUID(), randomBytes(32));
        await expectConfirmRejection(
          confirmer.query(confirmSql(), paramList(args)),
          "confirm_outbox_not_found",
        );
        await expectConfirmRejection(
          confirmer.query(confirmSql(), [
            null,
            ...paramList(args).slice(1),
          ]),
          "confirm_outbox_id_required",
        );
      });
    });

    describe("concurrency", () => {
      test("two concurrent confirmations of the same row succeed at most once", async () => {
        const seeded = await seedRow("submitted");
        const args = confirmArgs(seeded.outboxId, seeded.publicEvidenceId);
        const results = await Promise.allSettled([
          confirmer.query(confirmSql(), paramList(args)),
          confirmer.query(confirmSql(), paramList(args)),
        ]);
        const fulfilled = results.filter((r) => r.status === "fulfilled");
        const rejected = results.filter((r) => r.status === "rejected");
        assert.equal(fulfilled.length, 1, "exactly one confirmation may succeed");
        assert.equal(rejected.length, 1, "the losing call must be refused");
        const error = (rejected[0] as PromiseRejectedResult).reason as {
          code?: string;
          message?: string;
        };
        assert.equal(error.code, "22023");
        assert.equal(error.message, "confirm_state_not_submitted");

        const state = await stateOf(seeded.outboxId);
        assert.equal(state.submission_state, "confirmed");
        assert.equal(state.confirmed_at?.getTime(), CONFIRMED_AT.getTime());
      });
    });
  },
);
