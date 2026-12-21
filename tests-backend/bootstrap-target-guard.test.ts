/**
 * PR-E1 follow-up — fail-closed safety guard for `PONTE_BOOTSTRAP_DATABASE_URL`.
 *
 * Proves, without contacting any server:
 *
 *   1. only the repository's documented disposable profiles are approved —
 *      the CI profile (`GITHUB_ACTIONS=true`, `PONTE_TEST_DATABASE=1`,
 *      localhost:5432, database `ponte_test`, bootstrap role `ponte`) and
 *      the local-dev profile (`NODE_ENV` + `PONTE_DEV_AUTH=1`,
 *      localhost:54329, database `ponte`, role `ponte`);
 *   2. loopback URLs targeting an unapproved database, user, port, or a
 *      forwarded/unidentified profile are rejected — a loopback hostname
 *      alone is never accepted (it cannot rule out a local tunnel to a
 *      remote server);
 *   3. rejection happens before any pool/connection is created — and thus
 *      before any `CREATE DATABASE`/`DROP DATABASE` could be issued;
 *   4. server-side identity (role, database, peer address) is verified
 *      before a mutation and a rejected identity never reaches it;
 *   5. no error message ever contains the connection string, its host, its
 *      username or its password.
 *
 * No database is required; nothing here mutates anything.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { Pool, PoolConfig } from "pg";
import { classifyAdminEndpoint } from "../scripts/admin-transport";
import {
  assertDisposableApplicationTarget,
  assertDisposableBootstrapTarget,
  assertDisposableServerIdentity,
  assertDisposableTestAdminTarget,
  deriveDisposableDatabaseUrl,
  guardedBootstrapClient,
  guardedBootstrapPool,
  guardedDerivedBootstrapPool,
  guardedTestAdminClient,
  readServerIdentity,
  TEST_ADMIN_ROLE,
  UnapprovedBootstrapTargetError,
  verifyDerivedDisposableDatabase,
  verifyDisposableBootstrapServer,
} from "./helpers/bootstrap-target";

// ---------------------------------------------------------------------------
// Environment profile control — each case sets the exact documented marker
// set and restores the previous values afterwards.
// ---------------------------------------------------------------------------

const PROFILE_KEYS = [
  "GITHUB_ACTIONS",
  "PONTE_TEST_DATABASE",
  "PONTE_DEV_AUTH",
  "NODE_ENV",
  "PONTE_CI_POSTGRES_SERVER_ADDR",
  "PONTE_CI_ISOLATED_POSTGRES_SERVER_ADDR",
] as const;

function withProfileEnv(
  env: Partial<Record<(typeof PROFILE_KEYS)[number], string | undefined>>,
  fn: () => void,
): void {
  // NODE_ENV is typed read-only under the Next.js process.env typings, so
  // all profile-key writes go through a widened view.
  const writable = process.env as Record<string, string | undefined>;
  const saved: Record<string, string | undefined> = {};
  for (const key of PROFILE_KEYS) saved[key] = process.env[key];
  try {
    for (const key of PROFILE_KEYS) delete writable[key];
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete writable[key];
      else writable[key] = value;
    }
    fn();
  } finally {
    for (const key of PROFILE_KEYS) {
      if (saved[key] === undefined) delete writable[key];
      else writable[key] = saved[key];
    }
  }
}

/** Async variant: keeps the markers active until the awaited work settles. */
async function withProfileEnvAsync(
  env: Partial<Record<(typeof PROFILE_KEYS)[number], string | undefined>>,
  fn: () => Promise<void>,
): Promise<void> {
  const writable = process.env as Record<string, string | undefined>;
  const saved: Record<string, string | undefined> = {};
  for (const key of PROFILE_KEYS) saved[key] = process.env[key];
  try {
    for (const key of PROFILE_KEYS) delete writable[key];
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete writable[key];
      else writable[key] = value;
    }
    await fn();
  } finally {
    for (const key of PROFILE_KEYS) {
      if (saved[key] === undefined) delete writable[key];
      else writable[key] = saved[key];
    }
  }
}

const CI_ENV = { GITHUB_ACTIONS: "true", PONTE_TEST_DATABASE: "1" } as const;
const LOCAL_ENV = {
  NODE_ENV: "test",
  PONTE_DEV_AUTH: "1",
} as const;

/** A pool factory that records invocation and returns a stand-in. */
function spyFactory(): {
  factory: (config: PoolConfig) => Pool;
  calls: PoolConfig[];
} {
  const calls: PoolConfig[] = [];
  return {
    factory: (config) => {
      calls.push(config);
      return { __spy: true } as unknown as Pool;
    },
    calls,
  };
}

function expectRefusal(fn: () => unknown): UnapprovedBootstrapTargetError {
  assert.throws(
    fn,
    (err: unknown) => {
      assert.ok(
        err instanceof UnapprovedBootstrapTargetError,
        `expected UnapprovedBootstrapTargetError, got ${String(err)}`,
      );
      return true;
    },
  );
  try {
    fn();
    assert.fail("unreachable: the guard must throw");
  } catch (err) {
    return err as UnapprovedBootstrapTargetError;
  }
}

describe("disposable bootstrap target guard", () => {
  test("the documented CI profile is approved", () => {
    withProfileEnv(CI_ENV, () => {
      assert.doesNotThrow(() =>
        assertDisposableBootstrapTarget(
          "postgres://ponte:ci-only-password@localhost:5432/ponte_test",
        ),
      );
      const { factory, calls } = spyFactory();
      guardedBootstrapPool(
        "postgres://ponte:ci-only-password@localhost:5432/ponte_test",
        factory,
      );
      assert.equal(calls.length, 1, "the approved CI URL creates one pool");
    });
  });

  test("the documented local-dev profile is approved", () => {
    withProfileEnv(LOCAL_ENV, () => {
      assert.doesNotThrow(() =>
        assertDisposableBootstrapTarget(
          "postgres://ponte@localhost:54329/ponte",
        ),
      );
      const { factory, calls } = spyFactory();
      guardedBootstrapPool(
        "postgres://ponte@127.0.0.1:54329/ponte",
        factory,
      );
      assert.equal(calls.length, 1, "the approved local URL creates one pool");
    });
  });

  test("loopback URLs targeting an unapproved database are rejected", () => {
    // CI profile shape but the wrong database.
    withProfileEnv(CI_ENV, () => {
      for (const url of [
        "postgres://ponte@localhost:5432/postgres",
        "postgres://ponte@localhost:5432/ponte_prod",
      ]) {
        expectRefusal(() => assertDisposableBootstrapTarget(url));
      }
    });
    // Local-dev profile shape but the wrong database.
    withProfileEnv(LOCAL_ENV, () => {
      expectRefusal(() =>
        assertDisposableBootstrapTarget(
          "postgres://ponte@localhost:54329/ponte_test",
        ),
      );
      expectRefusal(() =>
        assertDisposableBootstrapTarget(
          "postgres://ponte@localhost:54329/postgres",
        ),
      );
    });
  });

  test("loopback URLs with an unapproved role are rejected", () => {
    withProfileEnv(CI_ENV, () => {
      for (const user of ["ponte_migrator", "postgres", "ponte_app_login"]) {
        expectRefusal(() =>
          assertDisposableBootstrapTarget(
            `postgres://${user}@localhost:5432/ponte_test`,
          ),
        );
      }
    });
    withProfileEnv(LOCAL_ENV, () => {
      expectRefusal(() =>
        assertDisposableBootstrapTarget(
          "postgres://ponte_migrator@localhost:54329/ponte",
        ),
      );
    });
  });

  test("loopback URLs with an unapproved port are rejected", () => {
    withProfileEnv(CI_ENV, () => {
      // Not the recognised CI ports (5432/5433) — e.g. a forwarded port.
      for (const port of ["6543", "15432", "54329"]) {
        expectRefusal(() =>
          assertDisposableBootstrapTarget(
            `postgres://ponte@localhost:${port}/ponte_test`,
          ),
        );
      }
    });
    withProfileEnv(LOCAL_ENV, () => {
      // Local-dev is pinned to the single documented port (54329).
      for (const port of ["5432", "5433", "15432"]) {
        expectRefusal(() =>
          assertDisposableBootstrapTarget(
            `postgres://ponte@localhost:${port}/ponte`,
          ),
        );
      }
    });
  });

  test("forwarded-remote and unidentified loopback profiles are rejected", () => {
    // A loopback forward on a non-profile port, even with every CI marker set.
    withProfileEnv(CI_ENV, () => {
      const err = expectRefusal(() =>
        assertDisposableBootstrapTarget(
          "postgres://ponte@localhost:15432/ponte_test",
        ),
      );
      assert.ok(
        err.message.includes("cannot rule out a local tunnel"),
        `the refusal must state the tunnel limitation, got: ${err.message}`,
      );
    });
    // The recognised CI endpoint WITHOUT the explicit markers identifies no
    // disposable profile at all.
    withProfileEnv({}, () => {
      const err = expectRefusal(() =>
        assertDisposableBootstrapTarget(
          "postgres://ponte@localhost:5432/ponte_test",
        ),
      );
      assert.ok(
        err.message.includes("cannot rule out a local tunnel"),
        `an unidentified loopback target must be refused with the tunnel caveat, got: ${err.message}`,
      );
    });
    // Markers without GitHub Actions (CI shape) identify no profile either.
    withProfileEnv({ PONTE_TEST_DATABASE: "1" }, () => {
      expectRefusal(() =>
        assertDisposableBootstrapTarget(
          "postgres://ponte@localhost:5432/ponte_test",
        ),
      );
    });
    // A genuinely remote host never passes, markers or not.
    withProfileEnv(CI_ENV, () => {
      expectRefusal(() =>
        assertDisposableBootstrapTarget(
          "postgres://ponte@db.example.com:5432/ponte_test",
        ),
      );
    });
  });

  test("missing, unparseable and wrong-scheme URLs are rejected", () => {
    withProfileEnv(CI_ENV, () => {
      expectRefusal(() => assertDisposableBootstrapTarget(undefined));
      expectRefusal(() => assertDisposableBootstrapTarget(""));
      expectRefusal(() => assertDisposableBootstrapTarget("not a url"));
      expectRefusal(() => assertDisposableBootstrapTarget("://missing-scheme"));
      expectRefusal(() =>
        assertDisposableBootstrapTarget("mysql://ponte@localhost:3306/ponte"),
      );
    });
  });

  test("refusal messages never contain the connection string or its parts", () => {
    withProfileEnv(CI_ENV, () => {
      const url =
        "postgres://ponte:super-secret-pw@evil-db.example.com:5432/ponte_prod";
      const err = expectRefusal(() => assertDisposableBootstrapTarget(url));
      for (const fragment of [
        url,
        "evil-db.example.com",
        "super-secret-pw",
        "ponte_prod",
        "postgres://",
        "5432",
      ]) {
        assert.ok(
          !err.message.includes(fragment),
          `message must not contain ${JSON.stringify(fragment)}`,
        );
      }
      assert.ok(
        err.message.includes("refused by the disposable-target guard"),
        `message must state the refusal, got: ${err.message}`,
      );
    });
  });

  test("an unapproved target is rejected before any pool/connection is created", () => {
    withProfileEnv(CI_ENV, () => {
      const { factory, calls } = spyFactory();
      expectRefusal(() =>
        guardedBootstrapPool(
          "postgres://ponte:pw@remote.example.com:5432/ponte_test",
          factory,
        ),
      );
      // Unapproved profile on loopback too — still no connection.
      expectRefusal(() =>
        guardedBootstrapPool(
          "postgres://ponte@localhost:15432/ponte_test",
          factory,
        ),
      );
      // Missing URL likewise never reaches the factory.
      expectRefusal(() => guardedBootstrapPool(undefined, factory));
      assert.equal(
        calls.length,
        0,
        "the pool factory must never run for a rejected URL — no connection, hence no CREATE/DROP DATABASE",
      );
    });
  });

  test("effective-endpoint validation: host, socket, port and database overrides are rejected before any pool", () => {
    // pg-connection-string lets query parameters override the URL authority,
    // so an otherwise approved localhost URL must not be able to redirect
    // the connection (Unix-socket path, remote host), retarget the port, or
    // disagree with the approved database. Every case must fail closed with
    // the pool factory never invoked.
    const cases: Array<{
      name: string;
      env: Partial<Record<(typeof PROFILE_KEYS)[number], string | undefined>>;
      url: string;
      /**
       * When set, assert this classification BEFORE the rejection to show
       * which layer accepts the authority and which layer refuses it.
       */
      expectProfile?: string;
    }> = [
      {
        name: "local URL with a Unix-socket host parameter",
        env: LOCAL_ENV,
        url: "postgres://ponte@localhost:54329/ponte?host=/var/run/postgresql",
      },
      {
        name: "local URL with a remote host parameter",
        env: LOCAL_ENV,
        url: "postgres://ponte@localhost:54329/ponte?host=remote.example.com",
      },
      {
        name: "local URL with a port override",
        env: LOCAL_ENV,
        url: "postgres://ponte@localhost:54329/ponte?port=6543",
      },
      {
        name: "local URL with a database that is not the approved one",
        env: LOCAL_ENV,
        url: "postgres://ponte@localhost:54329/ponte_test",
      },
      {
        name: "local URL with a multi-host parameter",
        env: LOCAL_ENV,
        url: "postgres://ponte@localhost:54329/ponte?host=localhost,remote.example.com",
      },
      {
        name: "CI URL with a Unix-socket host parameter",
        env: CI_ENV,
        url: "postgres://ponte@localhost:5432/ponte_test?host=/var/run/postgresql",
      },
      {
        name: "CI URL with a remote host parameter",
        env: CI_ENV,
        url: "postgres://ponte@localhost:5432/ponte_test?host=remote.example.com",
      },
      {
        name: "CI URL with a port override",
        env: CI_ENV,
        url: "postgres://ponte@localhost:5432/ponte_test?port=6543",
      },
      {
        name: "CI URL with a database that is not the approved one",
        env: CI_ENV,
        url: "postgres://ponte@localhost:5432/other_db",
      },
      {
        // Same-value overrides are still explicit overrides: the
        // approved-profile policy documents no query overrides at all, so
        // `?host=localhost` repeating the authority must be refused.
        name: "local URL with a same-value host parameter",
        env: LOCAL_ENV,
        url: "postgres://ponte@localhost:54329/ponte?host=localhost",
      },
      {
        name: "local URL with a same-value port parameter",
        env: LOCAL_ENV,
        url: "postgres://ponte@localhost:54329/ponte?port=54329",
      },
      {
        // Layer independence: the classification layer accepts the bracketed
        // IPv6 loopback authority as local-dev (asserted explicitly below),
        // so the rejection is independently the effective-endpoint layer
        // catching the remote query override.
        name: "local IPv6 URL with a remote host parameter",
        env: LOCAL_ENV,
        url: "postgres://ponte@[::1]:54329/ponte?host=remote.example.com",
        expectProfile: "local-dev",
      },
    ];
    for (const { name, env, url, expectProfile } of cases) {
      withProfileEnv(env, () => {
        if (expectProfile !== undefined) {
          assert.equal(
            classifyAdminEndpoint(url, process.env),
            expectProfile,
            `${name}: the classification layer must accept this authority before the effective-endpoint layer rejects the override`,
          );
        }
        expectRefusal(() => assertDisposableBootstrapTarget(url));
        const { factory, calls } = spyFactory();
        expectRefusal(() => guardedBootstrapPool(url, factory));
        assert.equal(
          calls.length,
          0,
          `${name}: the pool factory must never run — no connection, hence no CREATE/DROP DATABASE`,
        );
      });
    }
  });

  test("effective-endpoint validation: the approved local IPv6 loopback URL is accepted", () => {
    // WHATWG URL keeps brackets in `hostname` (`[::1]`) while
    // pg-connection-string reports the unwrapped host (`::1`). Both the
    // profile classification and the effective-endpoint comparison must
    // treat the bracketed authority as the same approved local endpoint,
    // so the documented local IPv6 URL passes under the local markers and
    // reaches the pool factory.
    const ipv6Url = "postgres://ponte@[::1]:54329/ponte";
    withProfileEnv(LOCAL_ENV, () => {
      assert.equal(
        classifyAdminEndpoint(ipv6Url, process.env),
        "local-dev",
        "the bracketed IPv6 loopback authority must classify as local-dev",
      );
      assert.doesNotThrow(() => assertDisposableBootstrapTarget(ipv6Url));
      const { factory, calls } = spyFactory();
      guardedBootstrapPool(ipv6Url, factory);
      assert.equal(
        calls.length,
        1,
        "the approved IPv6 URL must reach the pool factory exactly once",
      );
    });
  });

  test("effective-endpoint validation: unrelated connection parameters are preserved", () => {
    // The explicit host/port query rejection must not sweep up supported
    // connection parameters that do not override the authority: the
    // approved local URL with sslmode/application_name still passes and
    // still reaches the pool factory.
    const url =
      "postgres://ponte@localhost:54329/ponte?sslmode=disable&application_name=bootstrap-guard";
    withProfileEnv(LOCAL_ENV, () => {
      assert.doesNotThrow(() => assertDisposableBootstrapTarget(url));
      const { factory, calls } = spyFactory();
      guardedBootstrapPool(url, factory);
      assert.equal(
        calls.length,
        1,
        "a URL with unrelated connection parameters must reach the pool factory exactly once",
      );
    });
  });

  // -------------------------------------------------------------------------
  // Server-side identity (layer 3).
  // -------------------------------------------------------------------------

  const CI_URL = "postgres://ponte@localhost:5432/ponte_test";

  function identityQuery(identity: {
    role: string;
    database: string;
    addr: string | null;
  }): { query: (sql: string) => Promise<{ rows: Record<string, unknown>[] }>; calls: string[] } {
    const calls: string[] = [];
    return {
      query: async (sql: string) => {
        calls.push(sql);
        return { rows: [identity as Record<string, unknown>] };
      },
      calls,
    };
  }

  test("server-side identity: the approved identity passes", async () => {
    await verifyDisposableBootstrapServer(
      CI_URL,
      identityQuery({ role: "ponte", database: "ponte_test", addr: "127.0.0.1" }).query,
    );
    await verifyDisposableBootstrapServer(
      CI_URL,
      identityQuery({ role: "ponte", database: "ponte_test", addr: null }).query,
    );
    await verifyDisposableBootstrapServer(
      CI_URL,
      identityQuery({ role: "ponte", database: "ponte_test", addr: "::1" }).query,
    );
  });

  test("server-side identity: wrong role, wrong database and remote peer are rejected before any mutation", async () => {
    const cases = [
      { identity: { role: "ponte_migrator", database: "ponte_test", addr: "127.0.0.1" as string | null } },
      { identity: { role: "postgres", database: "ponte_test", addr: "127.0.0.1" as string | null } },
      { identity: { role: "ponte", database: "postgres", addr: "127.0.0.1" as string | null } },
      { identity: { role: "ponte", database: "ponte_test", addr: "10.1.2.3" as string | null } },
      { identity: { role: "ponte", database: "ponte_test", addr: "203.0.113.7" as string | null } },
    ];
    for (const { identity } of cases) {
      let mutated = false;
      const { query } = identityQuery(identity);
      await assert.rejects(
        (async () => {
          // Mirrors the suites' pre-mutation sequence: verify, then mutate.
          await verifyDisposableBootstrapServer(CI_URL, query);
          mutated = true; // stands in for CREATE/DROP DATABASE
        })(),
        (err: unknown) => {
          assert.ok(
            err instanceof UnapprovedBootstrapTargetError,
            `expected UnapprovedBootstrapTargetError, got ${String(err)}`,
          );
          return true;
        },
      );
      assert.equal(
        mutated,
        false,
        `a rejected identity must never reach the mutation (${JSON.stringify(identity)})`,
      );
    }
  });

  test("documented residual limitation: a far-side loopback-terminated tunnel is not distinguishable", async () => {
    // Regression pin for the exact inet_server_addr() policy documented in
    // helpers/bootstrap-target.ts: a far end that receives the forwarded
    // connection on its own loopback reports loopback and PASSES — that
    // shape cannot be distinguished, and URL classification is not claimed
    // to prevent tunnelling either. The complementary shape (far end on a
    // non-loopback address, as in the live tunnel verification) must keep
    // rejecting, so both directions of the documented policy stay pinned.
    await verifyDisposableBootstrapServer(
      CI_URL,
      identityQuery({ role: "ponte", database: "ponte_test", addr: "127.0.0.1" }).query,
    );
    await assert.rejects(
      verifyDisposableBootstrapServer(
        CI_URL,
        identityQuery({ role: "ponte", database: "ponte_test", addr: "169.254.0.21" }).query,
      ),
      (err: unknown) =>
        err instanceof UnapprovedBootstrapTargetError &&
        /not a unix socket or loopback peer/.test((err as Error).message),
    );
  });

  test("CI discovered-address policy: only the exact workflow-discovered address passes, only under the CI markers", async () => {
    // GitHub Actions reaches the PostgreSQL service container through its
    // published port, so inet_server_addr() reports the container's bridge
    // address. The workflow discovers that exact address with Docker
    // inspection and exports PONTE_CI_POSTGRES_SERVER_ADDR; the policy
    // accepts a non-loopback address only on exact equality with it, fails
    // closed when it is missing or malformed, never accepts a private range
    // wholesale, and never applies to local development.
    const CI_ADDR_ENV = {
      ...CI_ENV,
      PONTE_CI_POSTGRES_SERVER_ADDR: "172.17.0.2",
    };
    const identity = {
      role: "ponte",
      database: "ponte_test",
      addr: "172.17.0.2",
    };

    // The discovered address passes; the loopback allowances remain alongside it.
    await withProfileEnvAsync(CI_ADDR_ENV, async () => {
      await verifyDisposableBootstrapServer(
        CI_URL,
        identityQuery(identity).query,
      );
      await verifyDisposableBootstrapServer(
        CI_URL,
        identityQuery({ ...identity, addr: "127.0.0.1" }).query,
      );
      await verifyDisposableBootstrapServer(
        CI_URL,
        identityQuery({ ...identity, addr: null }).query,
      );
    });

    // Different addresses are rejected — including others inside the very
    // same 172.16.0.0/12 range the previous broad allowance covered.
    await withProfileEnvAsync(CI_ADDR_ENV, async () => {
      for (const addr of [
        "172.17.0.3",
        "172.31.255.254",
        "172.32.0.1",
        "10.0.0.1",
        "203.0.113.7",
      ]) {
        await assert.rejects(
          verifyDisposableBootstrapServer(
            CI_URL,
            identityQuery({ ...identity, addr }).query,
          ),
          (err: unknown) =>
            err instanceof UnapprovedBootstrapTargetError &&
            /does not match the discovered CI service-container address/.test(
              (err as Error).message,
            ),
          `address ${addr} must be rejected even under the CI markers`,
        );
      }
    });

    // Fail closed when the discovered address is missing or malformed —
    // while the pre-existing loopback allowance still holds.
    await withProfileEnvAsync(CI_ENV, async () => {
      await assert.rejects(
        verifyDisposableBootstrapServer(
          CI_URL,
          identityQuery(identity).query,
        ),
        (err: unknown) =>
          err instanceof UnapprovedBootstrapTargetError &&
          /missing or malformed/.test((err as Error).message),
        "a missing discovered address must fail closed for non-loopback peers",
      );
      await verifyDisposableBootstrapServer(
        CI_URL,
        identityQuery({ ...identity, addr: "127.0.0.1" }).query,
      );
    });
    for (const bad of [
      "",
      "not-an-ip",
      "172.17.0.2,10.0.0.1",
      "172.17.0.2:5433",
      "256.1.2.3",
      "999.999.999.999",
    ]) {
      await withProfileEnvAsync(
        { ...CI_ENV, PONTE_CI_POSTGRES_SERVER_ADDR: bad },
        async () => {
          await assert.rejects(
            verifyDisposableBootstrapServer(
              CI_URL,
              identityQuery(identity).query,
            ),
            (err: unknown) =>
              err instanceof UnapprovedBootstrapTargetError &&
              /missing or malformed/.test((err as Error).message),
            `malformed discovered address ${JSON.stringify(bad)} must fail closed`,
          );
          await verifyDisposableBootstrapServer(
            CI_URL,
            identityQuery({ ...identity, addr: "127.0.0.1" }).query,
          );
        },
      );
    }

    // Never applies to local development — even when the variable is set.
    await withProfileEnvAsync(
      { ...LOCAL_ENV, PONTE_CI_POSTGRES_SERVER_ADDR: "172.17.0.2" },
      async () => {
        await assert.rejects(
          verifyDisposableBootstrapServer(
            CI_URL,
            identityQuery(identity).query,
          ),
          (err: unknown) =>
            err instanceof UnapprovedBootstrapTargetError &&
            /not a unix socket or loopback peer/.test((err as Error).message),
          "local development must keep rejecting a non-loopback server address even with the variable set",
        );
      },
    );
  });

  test("server-side identity: a malformed identity response fails closed", async () => {
    await assert.rejects(
      verifyDisposableBootstrapServer(CI_URL, async () => ({ rows: [] })),
      (err: unknown) => err instanceof UnapprovedBootstrapTargetError,
    );
    await assert.rejects(
      verifyDisposableBootstrapServer(CI_URL, async () => {
        throw new Error("connection exploded");
      }),
      (err: unknown) => err instanceof Error,
    );
  });

  test("a rejected URL never even reaches the server-identity query", async () => {
    const writable = process.env as Record<string, string | undefined>;
    const saved: Record<string, string | undefined> = {};
    for (const key of PROFILE_KEYS) saved[key] = process.env[key];
    try {
      for (const key of PROFILE_KEYS) delete writable[key];
      writable.GITHUB_ACTIONS = "true";
      writable.PONTE_TEST_DATABASE = "1";

      const calls: string[] = [];
      const query = async (_sql: string) => {
        calls.push(_sql);
        return { rows: [] as Record<string, unknown>[] };
      };
      // The suites' order: profile gate first, identity query (then the
      // mutation) only after it passes.
      const sequence = async (url: string | undefined) => {
        assertDisposableBootstrapTarget(url);
        await query("SELECT current_user AS role");
      };
      await assert.rejects(
        sequence("postgres://ponte@localhost:15432/ponte_test"),
        (err: unknown) => err instanceof UnapprovedBootstrapTargetError,
      );
      assert.equal(
        calls.length,
        0,
        "no identity query (hence no connection, no mutation) may follow a rejected URL",
      );
    } finally {
      for (const key of PROFILE_KEYS) {
        if (saved[key] === undefined) delete writable[key];
        else writable[key] = saved[key];
      }
    }
  });

  test("readServerIdentity fails closed on missing fields", async () => {
    await assert.rejects(
      readServerIdentity(async () => ({
        rows: [{ role: "ponte", database: "ponte_test" }],
      })),
      (err: unknown) => err instanceof UnapprovedBootstrapTargetError,
    );
    assert.throws(
      () =>
        assertDisposableServerIdentity(
          { role: "ponte", database: "ponte_test", addr: "192.168.0.7" },
          "ponte_test",
        ),
      UnapprovedBootstrapTargetError,
    );
    assert.doesNotThrow(
      () =>
        assertDisposableServerIdentity(
          { role: "ponte", database: "ponte_test", addr: null },
          "ponte_test",
        ),
    );
  });

  // -------------------------------------------------------------------------
  // Round-8 regression coverage: the guarded client factory, the
  // role-specific expectedRole option (administrative identity), and the
  // separate exact-address policy for the isolated rewrap-auth cluster.
  // -------------------------------------------------------------------------

  test("a guarded client factory is never invoked for an unapproved URL", async () => {
    const calls: unknown[] = [];
    const factory = (config: unknown) => {
      calls.push(config);
      return { __spy: true } as never;
    };
    expectRefusal(() => guardedBootstrapClient(CI_URL.replace("5432", "5433"), factory));
    expectRefusal(() =>
      guardedBootstrapClient("postgres://ponte@db.example.com:5432/ponte_test", factory),
    );
    expectRefusal(() => guardedBootstrapClient(undefined, factory));
    assert.equal(calls.length, 0, "no client may exist for a refused URL");
    // The approved profile (under its documented CI markers) reaches the
    // factory exactly once.
    await withProfileEnvAsync(CI_ENV, async () => {
      const approved = guardedBootstrapClient(CI_URL, factory);
      assert.equal(calls.length, 1);
      assert.equal((approved as unknown as { __spy?: boolean }).__spy, true);
    });
  });

  test("server-side identity: expectedRole provides role-specific protection for non-bootstrap logins", async () => {
    // The administrative test identity (ponte_migrator) must not go through
    // the bootstrap profile gate (bound to `ponte`); its suites verify the
    // server with the expected role taken from the URL itself.
    const adminStyleUrl = "postgres://ponte_migrator@localhost:5432/ponte_test";
    const expectedRole = new URL(adminStyleUrl).username;
    assert.equal(expectedRole, "ponte_migrator");
    await verifyDisposableBootstrapServer(
      adminStyleUrl,
      identityQuery({ role: "ponte_migrator", database: "ponte_test", addr: "127.0.0.1" }).query,
      { expectedRole },
    );
    // Wrong role on the same server is still rejected before any mutation.
    let mutated = false;
    await assert.rejects(
      (async () => {
        await verifyDisposableBootstrapServer(
          adminStyleUrl,
          identityQuery({ role: "ponte", database: "ponte_test", addr: "127.0.0.1" }).query,
          { expectedRole },
        );
        mutated = true;
      })(),
      (err: unknown) => err instanceof UnapprovedBootstrapTargetError,
    );
    assert.equal(mutated, false);
    // And without expectedRole the bootstrap role gate still applies.
    await assert.rejects(
      verifyDisposableBootstrapServer(
        adminStyleUrl,
        identityQuery({ role: "ponte_migrator", database: "ponte_test", addr: "127.0.0.1" }).query,
      ),
      (err: unknown) => err instanceof UnapprovedBootstrapTargetError,
    );
  });

  test("separate exact-address policy: the isolated cluster requires its own discovered address", async () => {
    // PONTE_CI_ISOLATED_POSTGRES_SERVER_ADDR (host port 5433) is the only
    // proof of the isolated rewrap-auth cluster's identity; the main
    // service's discovered address is never accepted for it.
    const identity = { role: "ponte", database: "ponte_test", addr: "172.17.0.2" };
    const addressVariable = "PONTE_CI_ISOLATED_POSTGRES_SERVER_ADDR";

    // Main variable present, isolated variable missing → fail closed.
    await withProfileEnvAsync(
      { ...CI_ENV, PONTE_CI_POSTGRES_SERVER_ADDR: "172.17.0.2" },
      async () => {
        await assert.rejects(
          verifyDisposableBootstrapServer(
            CI_URL,
            identityQuery(identity).query,
            { addressVariable },
          ),
          (err: unknown) =>
            err instanceof UnapprovedBootstrapTargetError &&
            /discovered CI service-container address/.test((err as Error).message),
        );
      },
    );

    // Isolated variable malformed → fail closed.
    await withProfileEnvAsync(
      { ...CI_ENV, PONTE_CI_ISOLATED_POSTGRES_SERVER_ADDR: "not-an-ip" },
      async () => {
        await assert.rejects(
          verifyDisposableBootstrapServer(
            CI_URL,
            identityQuery(identity).query,
            { addressVariable },
          ),
          (err: unknown) => err instanceof UnapprovedBootstrapTargetError,
        );
      },
    );

    // Exact isolated value → passes (loopback allowances remain).
    await withProfileEnvAsync(
      { ...CI_ENV, PONTE_CI_ISOLATED_POSTGRES_SERVER_ADDR: "172.17.0.2" },
      async () => {
        await verifyDisposableBootstrapServer(
          CI_URL,
          identityQuery(identity).query,
          { addressVariable },
        );
        await verifyDisposableBootstrapServer(
          CI_URL,
          identityQuery({ ...identity, addr: "127.0.0.1" }).query,
          { addressVariable },
        );
      },
    );

    // A different isolated address → rejected (exact equality only).
    await withProfileEnvAsync(
      { ...CI_ENV, PONTE_CI_ISOLATED_POSTGRES_SERVER_ADDR: "172.17.0.3" },
      async () => {
        await assert.rejects(
          verifyDisposableBootstrapServer(
            CI_URL,
            identityQuery(identity).query,
            { addressVariable },
          ),
          (err: unknown) => err instanceof UnapprovedBootstrapTargetError,
        );
      },
    );

    // Local development never uses the CI address exception — the isolated
    // variable's presence has no effect without the CI markers.
    await withProfileEnvAsync(
      { ...LOCAL_ENV, PONTE_CI_ISOLATED_POSTGRES_SERVER_ADDR: "172.17.0.2" },
      async () => {
        await assert.rejects(
          verifyDisposableBootstrapServer(
            CI_URL,
            identityQuery(identity).query,
            { addressVariable },
          ),
          (err: unknown) => err instanceof UnapprovedBootstrapTargetError,
        );
      },
    );
  });

  // -------------------------------------------------------------------------
  // Round-9 regression coverage: the independent test-admin target policy
  // (PONTE_TEST_ADMIN_DATABASE_URL) and the derived-disposable-database
  // policy for fresh databases created from the approved bootstrap URL.
  // -------------------------------------------------------------------------

  test("application target: only the disposable app-login profiles are accepted", () => {
    withProfileEnv(CI_ENV, () => {
      assert.doesNotThrow(() =>
        assertDisposableApplicationTarget(
          "postgres://ponte_app_login@localhost:5432/ponte_test",
        ),
      );
      assert.throws(
        () =>
          assertDisposableApplicationTarget(
            "postgres://ponte@localhost:5432/ponte_test",
          ),
        UnapprovedBootstrapTargetError,
      );
    });
    withProfileEnv(LOCAL_ENV, () => {
      assert.doesNotThrow(() =>
        assertDisposableApplicationTarget(
          "postgres://ponte_app_login@localhost:54329/ponte",
        ),
      );
    });
  });

  test("test-admin target: the approved role is the explicit ponte_migrator literal", () => {
    assert.equal(TEST_ADMIN_ROLE, "ponte_migrator");
  });

  test("test-admin target: only the documented endpoints are approved, and refusal happens before any client factory runs", async () => {
    const calls: unknown[] = [];
    const factory = (config: unknown) => {
      calls.push(config);
      return { __spy: true } as never;
    };
    const adminCi = "postgres://ponte_migrator@localhost:5432/ponte_test";
    const adminLocal = "postgres://ponte_migrator@localhost:54329/ponte";

    // Documented CI endpoint (under the CI markers) reaches the factory once.
    await withProfileEnvAsync(CI_ENV, async () => {
      const client = guardedTestAdminClient(adminCi, factory);
      assert.equal(calls.length, 1);
      assert.equal((client as { __spy?: boolean }).__spy, true);

      // The username already matches the expected role in every case
      // below — the endpoint is what is not documented, and each refusal
      // must happen before the factory runs.
      const unapproved = [
        "postgres://ponte_migrator@db.example.com:5432/ponte_test", // remote host
        "postgres://ponte_migrator@localhost:5433/ponte_test", // isolated service port
        "postgres://ponte_migrator@localhost:5432/ponte_isolated", // isolated database
        "postgres://ponte_migrator@localhost:5432/ponte", // local db on CI port
        "postgres://ponte_migrator@a,b:5432/ponte_test", // multi-host authority
        "postgres://ponte_migrator@localhost:5432/ponte_test?host=evil.internal", // host override
        "postgres://ponte_migrator@localhost:5432/ponte_test?port=6543", // port override
        "postgres://ponte_migrator@localhost:5432/ponte_test?host=/tmp/run", // socket override
      ];
      for (const url of unapproved) {
        expectRefusal(() => guardedTestAdminClient(url, factory));
      }
      assert.equal(
        calls.length,
        1,
        "no client may exist for a refused test-admin URL",
      );
    });

    // Documented local-dev endpoint (under the development markers).
    await withProfileEnvAsync(LOCAL_ENV, async () => {
      const client = guardedTestAdminClient(adminLocal, factory);
      assert.equal(calls.length, 2);
      assert.equal((client as { __spy?: boolean }).__spy, true);
      expectRefusal(() =>
        guardedTestAdminClient(
          "postgres://ponte_migrator@localhost:54329/ponte_test",
          factory,
        ),
      );
      expectRefusal(() =>
        guardedTestAdminClient(
          "postgres://ponte_migrator@localhost:5432/ponte_test",
          factory,
        ),
      );
      assert.equal(calls.length, 2, "refusals must not reach the factory");
    });

    // Missing URL fails closed without a factory call.
    expectRefusal(() => guardedTestAdminClient(undefined, factory));
    assert.equal(calls.length, 2);
  });

  test("the two gates stay distinct in both directions", () => {
    // The bootstrap URL (role `ponte`) is refused by the test-admin gate…
    withProfileEnv(CI_ENV, () => {
      expectRefusal(() => assertDisposableTestAdminTarget(CI_URL));
    });
    // …and the test-admin URL (role `ponte_migrator`) is refused by the
    // bootstrap gate. Neither variable is ever routed through the other's
    // guard.
    withProfileEnv(CI_ENV, () => {
      expectRefusal(() =>
        assertDisposableBootstrapTarget(
          "postgres://ponte_migrator@localhost:5432/ponte_test",
        ),
      );
    });
  });

  test("derived disposable database: unapproved derivations are rejected before any pool factory runs", () => {
    const calls: unknown[] = [];
    const factory = (config: unknown) => {
      calls.push(config);
      return { __spy: true } as never;
    };
    const policy = { databasePrefix: "ponte_p2_" };
    const name = "ponte_p2_t_01234567";

    withProfileEnv(CI_ENV, () => {
      // Approved derivation: authority and database name are exactly the
      // bootstrap authority plus the prefixed name.
      const derived = deriveDisposableDatabaseUrl(CI_URL, name, policy);
      const parsed = new URL(derived);
      assert.equal(parsed.hostname, "localhost");
      assert.equal(parsed.port || "5432", "5432");
      assert.equal(parsed.pathname, `/${name}`);
      guardedDerivedBootstrapPool(CI_URL, name, policy, factory);
      assert.equal(calls.length, 1);

      // Unapproved derived names.
      expectRefusal(() =>
        guardedDerivedBootstrapPool(CI_URL, "ponte_test", policy, factory),
      );
      expectRefusal(() =>
        guardedDerivedBootstrapPool(CI_URL, "postgres_prod", policy, factory),
      );
      expectRefusal(() =>
        guardedDerivedBootstrapPool(CI_URL, "ponte_p2_x;drop", policy, factory),
      );
      // Unapproved bootstrap source.
      expectRefusal(() =>
        guardedDerivedBootstrapPool(undefined, name, policy, factory),
      );
      expectRefusal(() =>
        guardedDerivedBootstrapPool(
          "postgres://ponte@db.example.com:5432/ponte_test",
          name,
          policy,
          factory,
        ),
      );
      expectRefusal(() =>
        guardedDerivedBootstrapPool(
          `${CI_URL}?host=evil.internal`,
          name,
          policy,
          factory,
        ),
      );
      assert.equal(
        calls.length,
        1,
        "no pool may exist for a refused derivation",
      );
    });
  });

  test("derived disposable database: wrong database, wrong role and wrong peer are rejected before any mutation", async () => {
    const policy = { databasePrefix: "ponte_p2_" };
    const name = "ponte_p2_t_01234567";

    await withProfileEnvAsync(
      { ...CI_ENV, PONTE_CI_POSTGRES_SERVER_ADDR: "172.17.0.2" },
      async () => {
        // Approved derived identity: bootstrap role, the actual derived
        // database, the exact discovered CI address.
        await verifyDerivedDisposableDatabase(
          CI_URL,
          name,
          identityQuery({ role: "ponte", database: name, addr: "172.17.0.2" })
            .query,
          policy,
        );

        const rejections = [
          {
            label: "wrong database",
            identity: {
              role: "ponte",
              database: "ponte_test",
              addr: "172.17.0.2" as string | null,
            },
          },
          {
            label: "wrong role",
            identity: {
              role: "postgres",
              database: name,
              addr: "172.17.0.2" as string | null,
            },
          },
          {
            label: "wrong peer address",
            identity: {
              role: "ponte",
              database: name,
              addr: "10.0.0.5" as string | null,
            },
          },
          {
            label: "wrong CI discovered address",
            identity: {
              role: "ponte",
              database: name,
              addr: "172.17.0.3" as string | null,
            },
          },
        ];
        for (const { label, identity } of rejections) {
          let mutated = false;
          await assert.rejects(
            (async () => {
              await verifyDerivedDisposableDatabase(
                CI_URL,
                name,
                identityQuery(identity).query,
                policy,
              );
              mutated = true; // stands in for the derived connection's first statement
            })(),
            (err: unknown) => err instanceof UnapprovedBootstrapTargetError,
            `${label} must be refused`,
          );
          assert.equal(mutated, false, `${label} must never reach the mutation`);
        }
      },
    );

    // Local development keeps the loopback-only rules: a non-loopback peer
    // never passes, regardless of any CI variable that might be set.
    await withProfileEnvAsync(LOCAL_ENV, async () => {
      const localUrl = "postgres://ponte@localhost:54329/ponte";
      await verifyDerivedDisposableDatabase(
        localUrl,
        name,
        identityQuery({ role: "ponte", database: name, addr: "127.0.0.1" })
          .query,
        policy,
      );
      await assert.rejects(
        verifyDerivedDisposableDatabase(
          localUrl,
          name,
          identityQuery({ role: "ponte", database: name, addr: "172.17.0.2" })
            .query,
          policy,
        ),
        (err: unknown) => err instanceof UnapprovedBootstrapTargetError,
      );
    });
  });
});
