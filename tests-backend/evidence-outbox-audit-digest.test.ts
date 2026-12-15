/**
 * PR-E1 — `PONTE_EVIDENCE_OUTBOX_AUDIT_V1` digest vectors: the SQL
 * implementation itself must pass them, byte-for-byte against the independent
 * TypeScript oracle (`helpers/audit-digest.ts`), on every supported
 * PostgreSQL version (this suite runs in both CI matrix legs, PostgreSQL 16
 * and 18).
 *
 * The vectors are the D4 design-gate vectors (V1–V6), reproduced here as
 * self-contained literals: the production digest lives in PostgreSQL
 * (`ponte_evidence_outbox_digest`, migration 019) and is called over the app
 * identity — which also proves the digest EXECUTE grant the capture trigger
 * relies on. The oracle never reads the SQL body; agreement is by construction
 * of the canonical spec, not by shared code.
 *
 * Coverage: all-present state, all-NULL state, NULL vs empty string,
 * empty bytea (present, zero-length) versus NULL,
 * state distinctness, numeric scale invariance (1000 == 1000.00, 0 == 0.00),
 * one-microsecond timestamp sensitivity, pre-epoch timestamps, UTC-offset
 * equivalence, negative zero, non-finite / malformed inputs rejected on both
 * sides, and non-object states rejected on both sides.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "pg";
import {
  auditDigest,
  auditDigestFrame,
  AuditDigestError,
  AUDIT_DIGEST_DOMAIN,
} from "./helpers/audit-digest";
import { testDatabaseIdentities } from "./helpers/database-identities";

const { appUrl } = testDatabaseIdentities();

/** V1 — every protected field present. */
const V1 = {
  submission_state: "confirmed",
  transaction_hash: `\\x${"11".repeat(32)}`,
  confirmed_at: "2026-12-05T01:02:03.123456Z",
  confirmed_block_number: 12345678,
  confirmed_block_hash: `\\x${"22".repeat(32)}`,
  attestor_address: `\\x${"33".repeat(20)}`,
  last_failure_class: null,
  last_failure_at: null,
} as const;

const V1_DIGEST =
  "3b74ecdd1ea3133ec9a7923428dfb5282e36fcba010bdfa6d553ec1db7b0654e";
const V2_DIGEST =
  "9fbddee27832a8bc59c158f01b494122ac22835d9f0d39c281c9c03327f78a54";
const V3_EMPTY_DIGEST =
  "d1fc19326389f869483cf205922a0b54e2b711deee3b6b0b0bb7242e04de7a6f";
const V4_SUBMITTED_DIGEST =
  "521e2e0d93dad9599fecc877e3e4b41f92729935ee5e0f212550522327895236";
const V5_PLAIN_DIGEST =
  "a56e2711ba6446a42426bdd280b472c726a74585f3eaa08d35e6f1e7a37423f6";
const V5_ZERO_DIGEST =
  "d8a4a68bf501fae4d687244eb8b916d5b49d4fd7c2f7b6aee75cbedc73911f37";
const V5_OTHER_DIGEST =
  "a78f5c0e5b0effc2f6086dc5990268610202dca13abbf3a081bd6d078b1099ee";
const V6_PLUS_ONE_MICRO_DIGEST =
  "4befb2e5dd98ead01e55dcb1a8b3fa477949a519403890181c49a6f25b9c59f9";

/** F4 follow-up vector: empty bytea (the runtime hex form is backslash-x,
 * written "\\x" in TypeScript source) framed as present and zero-length. */
const V7_EMPTY_BYTEA_DIGEST =
  "256a4e84df72073848536079f62d97fae1507c46a66b7c9a64cfb3703e742cb1";

type State = Parameters<typeof auditDigest>[0];

/** All-NULL state (V2): every protected field explicitly null. */
const V2_ALL_NULL: State = {
  submission_state: null,
  transaction_hash: null,
  confirmed_at: null,
  confirmed_block_number: null,
  confirmed_block_hash: null,
  attestor_address: null,
  last_failure_class: null,
  last_failure_at: null,
};

/** Calls the production SQL digest over the application identity. */
async function sqlDigest(client: Client, state: State): Promise<string> {
  const result = await client.query<{ digest: Buffer }>(
    "SELECT ponte_evidence_outbox_digest($1::jsonb) AS digest",
    [JSON.stringify(state)],
  );
  return result.rows[0].digest.toString("hex");
}

async function withAppClient<T>(run: (c: Client) => Promise<T>): Promise<T> {
  if (!appUrl) {
    throw new Error("DATABASE_URL is required for the digest vector suite");
  }
  const client = new Client({ connectionString: appUrl });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/** Oracle and SQL must agree on every vector, and both must hit the D4 hex. */
async function assertVector(
  client: Client,
  label: string,
  state: State,
  expectedHex: string,
): Promise<void> {
  const oracle = auditDigest(state);
  assert.equal(oracle, expectedHex, `${label}: TypeScript oracle vs D4 vector`);
  const sql = await sqlDigest(client, state);
  assert.equal(sql, expectedHex, `${label}: SQL digest vs D4 vector`);
  assert.equal(sql, oracle, `${label}: SQL/TS byte-for-byte parity`);
}

test("PONTE_EVIDENCE_OUTBOX_AUDIT_V1 vectors: SQL implementation passes all of them", async (t) => {
  await withAppClient(async (client) => {
    await t.test("V1: all eight fields present", async () => {
      await assertVector(client, "V1", V1, V1_DIGEST);
    });

    await t.test("V2: all fields NULL", async () => {
      await assertVector(client, "V2", V2_ALL_NULL, V2_DIGEST);
      // An empty object is equivalent to an all-NULL state (missing ≡ null).
      await assertVector(client, "V2-empty-object", {}, V2_DIGEST);
    });

    await t.test("V3: empty string is distinct from NULL", async () => {
      await assertVector(
        client,
        "V3-empty",
        { ...V1, last_failure_class: "" },
        V3_EMPTY_DIGEST,
      );
      await assertVector(
        client,
        "V3-null",
        { ...V1, last_failure_class: null },
        V1_DIGEST,
      );
      assert.notEqual(V3_EMPTY_DIGEST, V1_DIGEST);
    });

    await t.test("V4: state distinctness", async () => {
      await assertVector(
        client,
        "V4-confirmed",
        { ...V1, submission_state: "confirmed" },
        V1_DIGEST,
      );
      await assertVector(
        client,
        "V4-submitted",
        { ...V1, submission_state: "submitted" },
        V4_SUBMITTED_DIGEST,
      );
    });

    await t.test("V5: numeric scale invariance and distinctness", async () => {
      await assertVector(
        client,
        "V5-plain",
        { ...V1, confirmed_block_number: 1000 },
        V5_PLAIN_DIGEST,
      );
      // The SQL side receives the literal `1000.00` (scale preserved in the
      // JSON text) and must canonicalize to the same frame as `1000`.
      const scaled = await client.query<{ digest: Buffer }>(
        "SELECT ponte_evidence_outbox_digest($1::jsonb) AS digest",
        [
          JSON.stringify(V1).replace(
            '"confirmed_block_number":12345678',
            '"confirmed_block_number":1000.00',
          ),
        ],
      );
      assert.equal(
        scaled.rows[0].digest.toString("hex"),
        V5_PLAIN_DIGEST,
        "V5-scaled: SQL digest of1000.00",
      );
      await assertVector(
        client,
        "V5-zero",
        { ...V1, confirmed_block_number: 0 },
        V5_ZERO_DIGEST,
      );
      const zeroScaled = await client.query<{ digest: Buffer }>(
        "SELECT ponte_evidence_outbox_digest($1::jsonb) AS digest",
        [
          JSON.stringify(V1).replace(
            '"confirmed_block_number":12345678',
            '"confirmed_block_number":0.00',
          ),
        ],
      );
      assert.equal(
        zeroScaled.rows[0].digest.toString("hex"),
        V5_ZERO_DIGEST,
        "V5-zeroScaled: SQL digest of0.00",
      );
      await assertVector(
        client,
        "V5-other",
        { ...V1, confirmed_block_number: 1001 },
        V5_OTHER_DIGEST,
      );
      assert.notEqual(V5_PLAIN_DIGEST, V5_OTHER_DIGEST);
      assert.notEqual(V5_PLAIN_DIGEST, V5_ZERO_DIGEST);
    });

    await t.test("V6: one-microsecond timestamp sensitivity", async () => {
      await assertVector(
        client,
        "V6-base",
        { ...V1, confirmed_at: "2026-12-05T01:02:03.123456Z" },
        V1_DIGEST,
      );
      await assertVector(
        client,
        "V6-plus-one-micro",
        { ...V1, confirmed_at: "2026-12-05T01:02:03.123457Z" },
        V6_PLUS_ONE_MICRO_DIGEST,
      );
      assert.notEqual(V1_DIGEST, V6_PLUS_ONE_MICRO_DIGEST);
    });
  });
});

test("digest timestamps: pre-epoch, offsets and six-digit precision agree SQL vs TS", async (t) => {
  await withAppClient(async (client) => {
    const parity = async (label: string, state: State) => {
      const oracle = auditDigest(state);
      const sql = await sqlDigest(client, state);
      assert.equal(sql, oracle, label);
      return sql;
    };

    await t.test("pre-epoch timestamps with microsecond fraction", async () => {
      const pre = await parity("pre-epoch parity", {
        ...V1,
        confirmed_at: "1969-12-31T23:59:59.999999Z",
      });
      // The int64be microseconds value is negative: the frame must carry the
      // two's-complement encoding, not a truncated absolute value.
      const frameHex = auditDigestFrame({
        ...V1,
        confirmed_at: "1969-12-31T23:59:59.999999Z",
      }).toString("hex");
      assert.ok(
        frameHex.includes("ffffffffffff"),
        "pre-epoch frame must contain negative int64be bytes",
      );
      assert.notEqual(pre, V1_DIGEST);
      await parity("epoch-boundary parity", {
        ...V1,
        confirmed_at: "1970-01-01T00:00:00.000000Z",
      });
    });

    await t.test("UTC-offset spellings of one instant are identical", async () => {
      const z = await parity("Z spelling", {
        ...V1,
        confirmed_at: "2026-12-05T01:02:03.123456Z",
      });
      const colon = await parity("+00:00 spelling", {
        ...V1,
        confirmed_at: "2026-12-05T01:02:03.123456+00:00",
      });
      const bare = await parity("+00 spelling", {
        ...V1,
        confirmed_at: "2026-12-05T01:02:03.123456+00",
      });
      const west = await parity("-04:00 spelling", {
        ...V1,
        confirmed_at: "2026-12-05T05:02:03.123456+04:00",
      });
      assert.equal(z, colon);
      assert.equal(z, bare);
      assert.equal(z, west);
      assert.equal(z, V1_DIGEST);
    });

    await t.test("sub-microsecond precision is rejected on both sides", async () => {
      const state = { ...V1, confirmed_at: "2026-12-05T01:02:03.123456789Z" };
      assert.throws(() => auditDigest(state), AuditDigestError);
      await assert.rejects(sqlDigest(client, state));
    });

    await t.test("out-of-range UTC offsets are rejected on both sides", async () => {
      // The SQL digest validates the offset range like the TypeScript oracle
      // (hours 0-23, minutes 0-59) instead of letting the seconds
      // conversion silently accept garbage; rejection carries SQLSTATE
      // 22023 (invalid_parameter_value).
      for (const offset of ["+24:00", "+01:60", "+99:99"]) {
        const state = {
          ...V1,
          confirmed_at: `2026-12-05T01:02:03.123456${offset}`,
        };
        assert.throws(
          () => auditDigest(state),
          AuditDigestError,
          `oracle must reject ${offset}`,
        );
        await assert.rejects(
          () => sqlDigest(client, state),
          (error: unknown) =>
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            (error as { code?: string }).code === "22023",
          `SQL must reject ${offset} with SQLSTATE 22023`,
        );
      }
    });

    await t.test("malformed timestamps are rejected on both sides", async () => {
      for (const bad of [
        "not-a-date",
        "2026-13-45T99:99:99Z",
        "2026-12-05 01:02:03+00:00",
        "2026-12-05T01:02:03",
      ]) {
        const state = { ...V1, confirmed_at: bad };
        assert.throws(
          () => auditDigest(state),
          AuditDigestError,
          `oracle must reject ${bad}`,
        );
        await assert.rejects(
          sqlDigest(client, state),
          `SQL must reject ${bad}`,
        );
      }
    });

    await t.test("negative zero is normalized to zero on both sides", async () => {
      const negZero = await parity("SQL -0 vs oracle -0", {
        ...V1,
        confirmed_block_number: -0,
      });
      assert.equal(negZero, V5_ZERO_DIGEST, "-0 must digest as0");
      // Raw JSON `-0` through the SQL path must also canonicalize to `0`.
      const raw = await client.query<{ digest: Buffer }>(
        "SELECT ponte_evidence_outbox_digest($1::jsonb) AS digest",
        [
          JSON.stringify(V1).replace(
            '"confirmed_block_number":12345678',
            '"confirmed_block_number":-0',
          ),
        ],
      );
      assert.equal(
        raw.rows[0].digest.toString("hex"),
        V5_ZERO_DIGEST,
        "SQL raw -0 must canonicalize to0",
      );
    });

    // F4 follow-up: empty bytea is a present, zero-length byte sequence —
    // framed distinctly from SQL NULL on both implementations, and pinned to
    // an independently computed digest (the oracle never reads the SQL body).
    await t.test("V7: empty bytea is present and distinct from NULL", async () => {
      await assertVector(
        client,
        "V7-empty-bytea",
        { ...V1, transaction_hash: "\\x" },
        V7_EMPTY_BYTEA_DIGEST,
      );
      const nullHash = await sqlDigest(client, { ...V1, transaction_hash: null });
      assert.equal(
        nullHash,
        auditDigest({ ...V1, transaction_hash: null }),
        "NULL control must keep SQL/TS parity",
      );
      assert.notEqual(
        V7_EMPTY_BYTEA_DIGEST,
        nullHash,
        "empty bytea must frame differently from NULL",
      );
      assert.notEqual(
        V7_EMPTY_BYTEA_DIGEST,
        V1_DIGEST,
        "empty bytea must frame differently from a present 32-byte hash",
      );
    });
  });
});

test("digest rejects non-finite, wrong-typed and non-object states on both sides", async (t) => {
  await withAppClient(async (client) => {
    await t.test("non-finite numerics", async () => {
      assert.throws(
        () => auditDigest({ ...V1, confirmed_block_number: Number.NaN }),
        AuditDigestError,
      );
      assert.throws(
        () => auditDigest({ ...V1, confirmed_block_number: Number.POSITIVE_INFINITY }),
        AuditDigestError,
      );
      // A JSON state cannot carry NaN/Infinity as numbers; a string in the
      // numeric slot is wrong-typed and must fail on the SQL side too.
      await assert.rejects(
        sqlDigest(client, {
          ...V1,
          confirmed_block_number: "NaN" as unknown as number,
        }),
      );
    });

    await t.test("wrong-typed fields", async () => {
      await assert.rejects(
        sqlDigest(client, { ...V1, submission_state: 42 as unknown as string }),
      );
      assert.throws(
        () => auditDigest({ ...V1, submission_state: 42 as unknown as string }),
        AuditDigestError,
      );
      await assert.rejects(
        sqlDigest(client, {
          ...V1,
          transaction_hash: "deadbeef" as unknown as string,
        }),
      );
      assert.throws(
        () => auditDigest({
          ...V1,
          transaction_hash: "deadbeef" as unknown as string,
        }),
        AuditDigestError,
      );
      await assert.rejects(
        sqlDigest(client, {
          ...V1,
          confirmed_at: 1796432523123456 as unknown as string,
        }),
      );
    });

    // F4 follow-up: an odd number of hex digits after the backslash-x prefix
    // is malformed on both implementations (SQL raises 22023; the oracle
    // throws AuditDigestError). Written "\\xabc" in TypeScript source so the
    // runtime value is the single-backslash hex form.
    await t.test("odd-length bytea hex", async () => {
      assert.throws(
        () => auditDigest({ ...V1, transaction_hash: "\\xabc" }),
        AuditDigestError,
      );
      await assert.rejects(
        sqlDigest(client, { ...V1, transaction_hash: "\\xabc" }),
      );
    });

    await t.test("non-object states", async () => {
      await assert.rejects(
        client.query("SELECT ponte_evidence_outbox_digest($1::jsonb)", ["[]"]),
      );
      await assert.rejects(
        client.query("SELECT ponte_evidence_outbox_digest($1::jsonb)", ["null"]),
      );
      assert.throws(
        () => auditDigest([] as unknown as State),
        AuditDigestError,
      );
      assert.throws(
        () => auditDigest(null as unknown as State),
        AuditDigestError,
      );
    });

    await t.test("domain is framed first", () => {
      const frame = auditDigestFrame(V2_ALL_NULL);
      assert.equal(
        frame.subarray(0, AUDIT_DIGEST_DOMAIN.length).toString("utf8"),
        AUDIT_DIGEST_DOMAIN,
      );
      assert.equal(
        frame.length,
        AUDIT_DIGEST_DOMAIN.length + 8,
        "all-NULL frame = domain + eight0x00 tags",
      );
      assert.ok(frame.subarray(AUDIT_DIGEST_DOMAIN.length).every((b) => b === 0));
    });
  });
});
