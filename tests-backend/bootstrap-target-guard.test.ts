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
import {
  assertDisposableBootstrapTarget,
  assertDisposableServerIdentity,
  guardedBootstrapPool,
  readServerIdentity,
  UnapprovedBootstrapTargetError,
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
});
