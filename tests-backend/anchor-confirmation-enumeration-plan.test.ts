import { test } from "node:test";
import assert from "node:assert/strict";
import { safePool } from "./helpers/safe-pool";

/**
 * P5 query-plan evidence. The benchmark uses a disposable temporary clone of
 * the real evidence_outbox definition, including its indexes and constraints.
 * It seeds a representative 100k-row state distribution, captures the exact
 * submitted-ID query plan before the new partial index, then repeats after
 * adding that index to the temporary relation.
 *
 * The CI application-quality matrix runs this file on PostgreSQL 16 and 18.
 * The temporary table and its data are rolled back; no application rows or
 * persistent schema objects are changed.
 */

const BOOTSTRAP_URL = process.env.PONTE_BOOTSTRAP_DATABASE_URL;

type PlanNode = {
  "Node Type": string;
  "Index Name"?: string;
  "Relation Name"?: string;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
  "Plan Rows"?: number;
  "Local Hit Blocks"?: number;
  "Local Read Blocks"?: number;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  Plans?: PlanNode[];
};

type ExplainDocument = {
  Plan: PlanNode;
  "Planning Time": number;
  "Execution Time": number;
};

function planNodes(root: PlanNode): PlanNode[] {
  return [root, ...(root.Plans ?? []).flatMap(planNodes)];
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function summarizePlan(document: ExplainDocument) {
  const nodes = planNodes(document.Plan);
  return {
    planningMs: document["Planning Time"],
    executionMs: document["Execution Time"],
    rootActualRows: document.Plan["Actual Rows"] ?? null,
    rootNode: document.Plan["Node Type"],
    indexes: nodes
      .filter((node) => node["Index Name"])
      .map((node) => ({
        name: node["Index Name"],
        node: node["Node Type"],
        actualRows: node["Actual Rows"] ?? null,
        loops: node["Actual Loops"] ?? null,
      })),
    sorts: nodes.filter((node) => node["Node Type"] === "Sort").length,
    localHitBlocks: document.Plan["Local Hit Blocks"] ?? 0,
    localReadBlocks: document.Plan["Local Read Blocks"] ?? 0,
    sharedHitBlocks: document.Plan["Shared Hit Blocks"] ?? 0,
    sharedReadBlocks: document.Plan["Shared Read Blocks"] ?? 0,
  };
}

async function explainSubmittedIds(
  client: { query: (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> },
): Promise<ExplainDocument> {
  const result = await client.query(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
     SELECT id
       FROM evidence_outbox
      WHERE submission_state = 'submitted'
      ORDER BY id ASC
      LIMIT $1`,
    [25],
  );
  const raw = result.rows[0]?.["QUERY PLAN"] as ExplainDocument[] | undefined;
  assert.ok(Array.isArray(raw) && raw.length === 1, "PostgreSQL must return one JSON plan");
  return raw[0];
}

test(
  "P5 submitted-ID enumeration uses the partial ordered index on PostgreSQL 16/18",
  { skip: BOOTSTRAP_URL ? false : "PONTE_BOOTSTRAP_DATABASE_URL is required for the disposable EXPLAIN fixture" },
  async () => {
    const database = safePool({ connectionString: BOOTSTRAP_URL!, max: 1 });
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL search_path = pg_temp, public");

      // INCLUDING INDEXES copies the actual production table's current
      // primary key, ready/lease indexes, and P5 partial index. Constraints
      // and defaults keep the benchmark relation structurally representative;
      // foreign keys and triggers are not needed for a read-plan experiment.
      await client.query(`
        CREATE TEMP TABLE evidence_outbox
        (LIKE public.evidence_outbox
          INCLUDING DEFAULTS
          INCLUDING CONSTRAINTS
          INCLUDING INDEXES)
      `);

      const copiedPartialIndexes = await client.query<{ index_name: string }>(`
        SELECT idx.relname AS index_name
          FROM pg_index i
          JOIN pg_class idx ON idx.oid = i.indexrelid
         WHERE i.indrelid = 'pg_temp.evidence_outbox'::regclass
           AND i.indpred IS NOT NULL
           AND pg_get_expr(i.indpred, i.indrelid) =
               '(submission_state = ''submitted''::text)'
      `);
      assert.equal(
        copiedPartialIndexes.rows.length,
        1,
        "the cloned relation must include exactly one copy of the P5 submitted partial index",
      );

      // Remove the P5 copy to capture the pre-index plan while retaining the
      // real table's existing primary key, ready index and lease index.
      await client.query(
        `DROP INDEX pg_temp.${quoteIdentifier(copiedPartialIndexes.rows[0].index_name)}`,
      );

      await client.query(`
        INSERT INTO evidence_outbox(id, evidence_record_id, submission_state)
        SELECT
          (
            '00000000-0000-4000-8000-' || lpad(n::text, 12, '0')
          )::uuid,
          (
            '10000000-0000-4000-8000-' || lpad(n::text, 12, '0')
          )::uuid,
          CASE
            WHEN n % 1000 = 0 THEN 'submitted'
            WHEN n % 8 = 0 THEN 'retryable'
            WHEN n % 7 = 0 THEN 'pending'
            WHEN n % 13 = 0 THEN 'failed'
            ELSE 'confirmed'
          END
        FROM generate_series(1, 100000) AS series(n)
      `);

      await client.query("ANALYZE evidence_outbox");

      const counts = await client.query<{ total: string; submitted: string }>(`
        SELECT count(*)::text AS total,
               count(*) FILTER (WHERE submission_state = 'submitted')::text AS submitted
          FROM evidence_outbox
      `);
      assert.deepEqual(counts.rows[0], { total: "100000", submitted: "100" });

      const server = await client.query<{ version: string; version_num: string }>(`
        SELECT current_setting('server_version') AS version,
               current_setting('server_version_num') AS version_num
      `);
      const baseline = summarizePlan(await explainSubmittedIds(client));

      // Add the exact partial index to the temporary clone, not to the
      // database's public schema. The production migration adds the same
      // index to public.evidence_outbox.
      await client.query(`
        CREATE INDEX p5_evidence_outbox_submitted_id_idx
          ON evidence_outbox (id)
          WHERE submission_state = 'submitted'
      `);
      await client.query("ANALYZE evidence_outbox");

      const indexedDocument = await explainSubmittedIds(client);
      const indexed = summarizePlan(indexedDocument);
      const indexedNames = indexed.indexes.map((item) => item.name);
      const indexedNodes = planNodes(indexedDocument.Plan);

      assert.ok(
        indexedNames.includes("p5_evidence_outbox_submitted_id_idx"),
        `expected the P5 partial index in the execution plan; got ${JSON.stringify(indexed)}`,
      );
      assert.equal(
        indexed.sorts,
        0,
        "the P5 partial index must supply id ordering without a Sort node",
      );
      assert.equal(
        indexed.rootActualRows,
        25,
        "the indexed query must stop after the requested bounded page",
      );

      // The detailed plans are retained in CI logs for both supported major
      // versions. Timing is reported, not thresholded, to avoid flaky CI.
      console.log(
        "[P5 EXPLAIN evidence]",
        JSON.stringify(
          {
            serverVersion: server.rows[0],
            fixture: { totalRows: 100000, submittedRows: 100, limit: 25 },
            baseline,
            indexed,
          },
          null,
          2,
        ),
      );
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
      await database.end();
    }
  },
);
