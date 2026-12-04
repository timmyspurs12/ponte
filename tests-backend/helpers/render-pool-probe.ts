/**
 * Disposable probe spawned by `render-lazy-database-pool.test.ts`.
 *
 * Each scenario runs in its own Node process with a crafted environment, so
 * the module registry and `process.env` are fresh and nothing leaks into the
 * shared backend test process (which imports the pool module early through
 * other suites and loads `.env.local`).
 *
 * The static import of the pool module below *is* the import-safety test: if
 * importing `src/server/database` required database configuration, this
 * process would fail before printing anything.
 *
 * Output is one `KEY=value` line per result; the test parses it.
 */
import { pool } from "../../src/server/database";

const scenario = process.argv[2];

function line(key: string, value: string): void {
  process.stdout.write(`${key}=${value}\n`);
}

async function main(): Promise<void> {
  line("IMPORT_OK", "true");

  const globalDb = globalThis as unknown as { pontePool?: unknown };
  line("INIT_AT_IMPORT", String(globalDb.pontePool !== undefined));

  if (scenario === "import") {
    // The /api/health/ready module chain must load with no database
    // configuration at all.
    await import("../../src/server/health");
    await import("../../src/server/repository");
    line("IMPORT_CHAIN", "ok");
  } else if (scenario === "query") {
    // The first actual database operation: a misconfigured hosted runtime must
    // fail closed with the safe reason-code message.
    try {
      await pool.query("SELECT 1");
      line("QUERY_RESULT", "ok");
    } catch (error) {
      line(
        "QUERY_ERROR",
        error instanceof Error ? error.message.replace(/\n/g, " ") : String(error),
      );
    }
  } else if (scenario === "inspect") {
    // Trigger lazy initialisation through a property read (no connection is
    // opened) and report a sanitized view of the constructed pool options.
    // User/password values are never printed; only their presence is reported.
    const options = pool.options as unknown as Record<string, unknown>;
    line(
      "OPTIONS_JSON",
      JSON.stringify({
        ssl: options.ssl,
        host: options.host,
        port: options.port,
        database: options.database,
        max: options.max,
        application_name: options.application_name,
        hasConnectionString: "connectionString" in options,
        connectionStringMatchesEnv:
          options.connectionString === process.env.DATABASE_URL,
        hasUser: "user" in options,
        hasPassword: "password" in options,
      }),
    );
    line("ERROR_LISTENERS", String(pool.listenerCount("error")));
    const again = pool.options as unknown as Record<string, unknown>;
    line("SINGLETON", String(again === options));
  } else {
    throw new Error(`unknown probe scenario: ${String(scenario)}`);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
