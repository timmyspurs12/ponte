/**
 * Connection-level verification lifecycle (Issue 3): identity
 * verification runs on EVERY physical client of a guarded pool before
 * that client can serve a query, and a failed check prevents the client
 * from ever becoming available.
 *
 * Offline parts pin the pieces that need no server:
 *   - the installed `pg-pool` semantics, driven BEHAVIOURALLY through
 *     the actual `pg.Pool` with a controlled fake physical client (hook
 *     per client, await-before-delivery, rejection and destruction,
 *     replacement re-verification) — the source-regex check below is
 *     only a supplementary pin, never the sole evidence (Round-12);
 *   - the hook wiring (`withPoolIdentityVerification` runs the check
 *     through the exact new client and propagates rejections);
 *   - the fail-closed identity rules (role, database, address) and the
 *     main-vs-isolated discovery-variable selection.
 *
 * LIVE parts run only when a local disposable bootstrap target is
 * configured (`PONTE_BOOTSTRAP_DATABASE_URL`); otherwise they SKIP with
 * an explicit reason — never silently pass, and never touch production.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { Pool, type PoolConfig } from "pg";
import {
  assertDisposableBootstrapTarget,
  guardedBootstrapPool,
  verifyDisposableBootstrapServer,
  withPoolIdentityVerification,
  UnapprovedBootstrapTargetError,
  type IdentityQuery,
} from "./helpers/bootstrap-target";

const bootstrapUrl = process.env.PONTE_BOOTSTRAP_DATABASE_URL;
const skipReason = "bootstrap disposable target is unavailable";

/** An approved-looking local URL for offline wiring checks (no I/O). */
const OFFLINE_URL = "postgres://ponte@localhost:5432/ponte_test";

/** Builds an IdentityQuery that returns exactly the given identity row. */
function identityQuery(
  row: Partial<{ role: string; database: string; addr: string | null }>,
): IdentityQuery {
  return async () => ({
    rows: [
      {
        role: "ponte",
        database: "ponte_test",
        addr: null,
        ...row,
      },
    ],
  });
}

/**
 * Minimal fake physical client: satisfies the exact surface `pg-pool`
 * touches (`connect`/`end` callbacks, `isConnected`, `query`, `ref`/
 * `unref`, `EventEmitter`) while recording its own lifecycle. No socket
 * is ever opened.
 */
class FakePgClient extends EventEmitter {
  connected = false;
  ended = false;
  _queryable = true;
  _ending = false;
  connect(cb: (error?: Error) => void): void {
    this.connected = true;
    process.nextTick(() => cb());
  }
  isConnected(): boolean {
    return this.connected;
  }
  end(cb?: () => void): void {
    this.ended = true;
    this._ending = true;
    this.emit("end");
    if (cb) process.nextTick(cb);
  }
  ref(): void {}
  unref(): void {}
  query(
    text: string,
    values?: unknown,
    cb?: (error: unknown, result?: unknown) => void,
  ): unknown {
    if (typeof values === "function") {
      cb = values as typeof cb;
      values = undefined;
    }
    void text;
    void values;
    const result = {
      rows: [{ role: "ponte", database: "ponte_test", addr: "127.0.0.1" }],
      rowCount: 1,
    };
    if (cb) {
      process.nextTick(() => cb(null, result));
      return undefined;
    }
    return Promise.resolve(result);
  }
}

describe("bootstrap pool identity lifecycle", () => {
  test("installed pg-pool awaits onConnect and withholds clients that fail it", () => {
    const src = readFileSync("node_modules/pg-pool/index.js", "utf8");
    // The hook is awaited through _promiseTry on every new client…
    assert.match(
      src,
      /if \(this\.options\.onConnect\) \{/,
      "pg-pool must gate new clients on the onConnect hook",
    );
    assert.match(
      src,
      /this\._promiseTry\(\(\) => this\.options\.onConnect\(client\)\)/,
      "pg-pool must await onConnect(client) for the exact new client",
    );
    // …and a rejected hook removes and ends the client and delivers the
    // error to the pending query — the client never becomes available.
    assert.match(
      src,
      /this\._clients = this\._clients\.filter\(\(c\) => c !== client\)/,
      "a failed hook must remove the client from the pool",
    );
    assert.match(
      src,
      /client\.end\(\(\) => \{/,
      "a failed hook must end the client",
    );
    assert.match(
      src,
      /pendingItem\.callback\(hookErr/,
      "a failed hook must fail the pending query",
    );
  });

  test("the hook runs the identity check through the exact new client", async () => {
    const fakeClient = {
      query: async (sql: string) => ({ rows: [{ via: sql }] }),
    };
    let calls = 0;
    const config = withPoolIdentityVerification({ max: 2 }, async (query) => {
      const result = await query("SELECT 1");
      assert.equal(
        (result.rows[0] as { via: string }).via,
        "SELECT 1",
        "the identity SQL must execute on the exact client, not the pool",
      );
      calls += 1;
    });
    assert.equal(config.max, 2, "the caller's config must be preserved");
    assert.equal(typeof config.onConnect, "function");
    const onConnect = config.onConnect as (c: unknown) => Promise<void>;
    await onConnect(fakeClient);
    assert.equal(calls, 1);

    // A failed check propagates as a rejection (pg-pool then withholds
    // the client — pinned by the source test above).
    const failing = withPoolIdentityVerification({}, async () => {
      throw new UnapprovedBootstrapTargetError("identity mismatch");
    });
    await assert.rejects(
      () => (failing.onConnect as (c: unknown) => Promise<void>)(fakeClient),
      UnapprovedBootstrapTargetError,
    );
  });

  test("guardedBootstrapPool installs the hook on the factory config", () => {
    const saved = {
      GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
      PONTE_TEST_DATABASE: process.env.PONTE_TEST_DATABASE,
    };
    try {
      // Activate the documented CI disposable profile so the offline URL
      // passes the target gate (no connection is ever opened).
      process.env.GITHUB_ACTIONS = "true";
      process.env.PONTE_TEST_DATABASE = "1";
      let captured: PoolConfig | undefined;
      const stub = { end: async () => undefined } as never;
      guardedBootstrapPool(OFFLINE_URL, (config) => {
        captured = config;
        return stub;
      });
      assert.ok(captured, "the factory must receive a config");
      assert.equal(
        typeof captured.onConnect,
        "function",
        "every guarded pool must carry the identity hook",
      );
      assert.equal(captured.max, 1);
      assert.equal(captured.connectionString, OFFLINE_URL);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("identity verification fails closed on role, database, and address", async () => {
    // Correct identity: approved role, approved database, local peer.
    await verifyDisposableBootstrapServer(OFFLINE_URL, identityQuery({}));

    await assert.rejects(
      verifyDisposableBootstrapServer(
        OFFLINE_URL,
        identityQuery({ role: "avnadmin" }),
      ),
      UnapprovedBootstrapTargetError,
      "a different role must be rejected",
    );
    await assert.rejects(
      verifyDisposableBootstrapServer(
        OFFLINE_URL,
        identityQuery({ database: "postgres" }),
      ),
      UnapprovedBootstrapTargetError,
      "a different database must be rejected",
    );
    await assert.rejects(
      verifyDisposableBootstrapServer(
        OFFLINE_URL,
        identityQuery({ addr: "10.44.55.66" }),
      ),
      UnapprovedBootstrapTargetError,
      "a non-loopback address without CI discovery must be rejected",
    );
    await assert.rejects(
      verifyDisposableBootstrapServer(undefined, identityQuery({})),
      UnapprovedBootstrapTargetError,
      "a missing URL must be rejected",
    );
  });

  test("main and isolated clusters each require their own discovered address", async () => {
    const saved = {
      GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
      PONTE_TEST_DATABASE: process.env.PONTE_TEST_DATABASE,
      PONTE_CI_POSTGRES_SERVER_ADDR: process.env.PONTE_CI_POSTGRES_SERVER_ADDR,
      PONTE_CI_ISOLATED_POSTGRES_SERVER_ADDR:
        process.env.PONTE_CI_ISOLATED_POSTGRES_SERVER_ADDR,
    };
    try {
      // Activate CI address mode with two distinct discovered addresses.
      process.env.GITHUB_ACTIONS = "true";
      process.env.PONTE_TEST_DATABASE = "1";
      process.env.PONTE_CI_POSTGRES_SERVER_ADDR = "10.1.2.3";
      process.env.PONTE_CI_ISOLATED_POSTGRES_SERVER_ADDR = "10.9.9.9";
      const ISOLATED = "PONTE_CI_ISOLATED_POSTGRES_SERVER_ADDR";

      // The main cluster accepts only the main address…
      await verifyDisposableBootstrapServer(
        OFFLINE_URL,
        identityQuery({ addr: "10.1.2.3" }),
      );
      await assert.rejects(
        verifyDisposableBootstrapServer(
          OFFLINE_URL,
          identityQuery({ addr: "10.9.9.9" }),
        ),
        UnapprovedBootstrapTargetError,
        "the main cluster must not accept the isolated address",
      );

      // …and the isolated cluster, named explicitly, accepts only its own.
      await verifyDisposableBootstrapServer(
        OFFLINE_URL,
        identityQuery({ addr: "10.9.9.9" }),
        { addressVariable: ISOLATED },
      );
      await assert.rejects(
        verifyDisposableBootstrapServer(
          OFFLINE_URL,
          identityQuery({ addr: "10.1.2.3" }),
          { addressVariable: ISOLATED },
        ),
        UnapprovedBootstrapTargetError,
        "the isolated cluster must never accept the main service address",
      );
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  // -------------------------------------------------------------------------
  // Round-12 (Issue 5): the controlled fake-client suite drives the
  // ACTUAL installed `pg.Pool` (the same constructor path PONTE's
  // guarded factories use) with a fake physical client — no server, no
  // network, no regex. The source-regex test above stays as a
  // supplementary pin only.
  // -------------------------------------------------------------------------

  test("the hook runs once per newly created physical client of the actual pg.Pool", async () => {
    const hooked: FakePgClient[] = [];
    const delivered: unknown[] = [];
    const pool = new Pool({
      max: 2,
      allowExitOnIdle: true,
      Client: FakePgClient,
      onConnect: async (client: FakePgClient) => {
        hooked.push(client);
        // The identity check runs through THIS physical client.
        await client.query("SELECT current_user AS role");
      },
    } as never);
    pool.on("error", () => {});
    try {
      const [a, b] = await Promise.all([
        pool.connect().then((c) => {
          delivered.push(c);
          return c;
        }),
        pool.connect().then((c) => {
          delivered.push(c);
          return c;
        }),
      ]);
      assert.equal(hooked.length, 2, "one hook run per physical client");
      assert.notEqual(
        hooked[0],
        hooked[1],
        "max: 2 must create two DISTINCT physical clients",
      );
      assert.ok(
        delivered.every((c) => hooked.includes(c as FakePgClient)),
        "every delivered client must have completed the hook first",
      );
      a.release();
      b.release();
    } finally {
      await pool.end();
    }
  });

  test("the hook completes before the client is delivered to the caller", async () => {
    let tick = 0;
    const stages = new Map<
      FakePgClient,
      { enter: number; exit?: number; deliver?: number }
    >();
    const hooked: FakePgClient[] = [];
    let gateResolve!: () => void;
    const gate = new Promise<void>((resolve) => {
      gateResolve = resolve;
    });
    const pool = new Pool({
      max: 2,
      allowExitOnIdle: true,
      Client: FakePgClient,
      onConnect: async (client: FakePgClient) => {
        hooked.push(client);
        stages.set(client, { enter: tick++ });
        await gate;
        stages.get(client)!.exit = tick++;
      },
    } as never);
    pool.on("error", () => {});
    let delivered = 0;
    try {
      const connects = [pool.connect(), pool.connect()].map((p) =>
        p.then((c) => {
          delivered += 1;
          stages.get(c as unknown as FakePgClient)!.deliver = tick++;
          return c;
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(hooked.length, 2, "both physical clients entered the hook");
      assert.equal(
        delivered,
        0,
        "no client may be delivered while its hook is still pending",
      );
      gateResolve();
      const [a, b] = await Promise.all(connects);
      assert.equal(delivered, 2);
      // Per client: enter < exit < deliver — delivery never precedes the
      // completion of that client's own hook.
      for (const client of hooked) {
        const stage = stages.get(client)!;
        assert.ok(stage.exit !== undefined, "the hook must have exited");
        assert.ok(stage.deliver !== undefined, "the client must be delivered");
        assert.ok(
          stage.enter < stage.exit && stage.exit < stage.deliver,
          `enter < exit < deliver violated for client #${hooked.indexOf(client)}`,
        );
      }
      a.release();
      b.release();
    } finally {
      await pool.end();
    }
  });

  test("a rejected hook prevents delivery and destroys the client", async () => {
    const hooked: FakePgClient[] = [];
    let delivered = false;
    const pool = new Pool({
      max: 1,
      allowExitOnIdle: true,
      Client: FakePgClient,
      onConnect: async (client: FakePgClient) => {
        hooked.push(client);
        throw new Error("identity mismatch");
      },
    } as never);
    pool.on("error", () => {});
    try {
      await assert.rejects(
        pool.connect().then((c) => {
          delivered = true;
          return c;
        }),
        /identity mismatch/,
        "the pending checkout must fail with the hook's error",
      );
      assert.equal(delivered, false, "the client must never be delivered");
      assert.equal(hooked.length, 1);
      assert.equal(hooked[0].ended, true, "the rejected client must be destroyed");
      assert.equal(
        (pool as unknown as { _clients: unknown[] })._clients.length,
        0,
        "the rejected client must be removed from the pool",
      );
    } finally {
      await pool.end();
    }
  });

  test("a replacement connection is verified again before delivery", async () => {
    const hooked: FakePgClient[] = [];
    const pool = new Pool({
      max: 1,
      allowExitOnIdle: true,
      Client: FakePgClient,
      onConnect: async (client: FakePgClient) => {
        hooked.push(client);
        if (hooked.length === 1) throw new Error("first check fails");
      },
    } as never);
    pool.on("error", () => {});
    try {
      await assert.rejects(pool.connect(), /first check fails/);
      assert.equal(hooked[0].ended, true, "the first client is destroyed");
      const replacement = await pool.connect();
      assert.equal(hooked.length, 2, "the replacement must be checked again");
      assert.notEqual(
        replacement,
        hooked[0],
        "the replacement must be a new physical client",
      );
      assert.equal(hooked[1].ended, false, "the verified replacement survives");
      replacement.release();
    } finally {
      await pool.end();
    }
  });

  test(
    "every physical client of a guarded pool is verified before use",
    { skip: bootstrapUrl ? false : skipReason },
    async () => {
      assertDisposableBootstrapTarget(bootstrapUrl);
      const pool = guardedBootstrapPool(bootstrapUrl);
      try {
        // First and second clients: two concurrent checkouts force two
        // physical connections; both must serve queries (both verified).
        const [a, b] = await Promise.all([pool.connect(), pool.connect()]);
        await a.query("SELECT 1");
        await b.query("SELECT 1");
        a.release();
        b.release();

        // A replacement client (the destroyed one is discarded and a new
        // physical connection established) is verified again before it
        // serves anything.
        const c = await pool.connect();
        c.release(true);
        const d = await pool.connect();
        await d.query("SELECT 1");
        d.release();
      } finally {
        await pool.end();
      }
    },
  );

  test(
    "a failed identity check blocks every query, so no mutation can precede verification",
    { skip: bootstrapUrl ? false : skipReason },
    async () => {
      // Wrong expected role → the hook rejects on connect, the pool can
      // never serve a statement, and the CREATE below never runs.
      assertDisposableBootstrapTarget(bootstrapUrl);
      const pool = guardedBootstrapPool(bootstrapUrl, undefined, {
        expectedRole: "ponte_never_the_role",
      });
      try {
        await assert.rejects(
          () => pool.query("SELECT 1"),
          /identity|role/i,
          "queries must fail while identity verification fails",
        );
        await assert.rejects(
          () => pool.query("CREATE TABLE ponte_lifecycle_probe(id int)"),
          /identity|role/i,
          "a mutation must be impossible before verification succeeds",
        );
      } finally {
        await pool.end().catch(() => undefined);
      }

      // The table was never created: a correctly verified pool sees no
      // such relation.
      assertDisposableBootstrapTarget(bootstrapUrl);
      const observer = guardedBootstrapPool(bootstrapUrl);
      try {
        const rows = await observer.query(
          "SELECT to_regclass('ponte_lifecycle_probe') AS t",
        );
        assert.equal(
          (rows.rows[0] as { t: string | null }).t,
          null,
          "the blocked mutation must not have created anything",
        );
      } finally {
        await observer.end();
      }
    },
  );
});
