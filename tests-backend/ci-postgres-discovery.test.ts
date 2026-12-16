/**
 * Regression tests for the Docker port discovery used by
 * `.github/workflows/frontend.yml`.
 *
 * Docker inspect reports ports keyed by the CONTAINER-side port — both
 * PostgreSQL service containers publish `"5432/tcp"` — while the host port
 * (5432 main service, 5433 isolated rewrap-auth service) is a property of
 * each binding (`HostPort`). The previous workflow logic looked up
 * `Ports["<host port>/tcp"]`, which can never match the isolated service
 * (its container port is 5432) and only worked for the main service by
 * coincidence.
 *
 * These tests execute the REAL discovery logic —
 * `scripts/ci-discover-pg-address.py`, the exact script the workflow
 * invokes — against representative `docker inspect` JSON, including the
 * 5432:5432 and 5433:5432 mappings and every fail-closed case. Merely
 * checking that environment-variable names appear in the workflow would
 * not exercise any of it.
 *
 * No Docker daemon is required: the script's selection function consumes
 * the inspect JSON itself.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO_ROOT, "scripts", "ci-discover-pg-address.py");

/** Runs the real discovery script against the given inspect JSON. */
function discover(
  hostPort: string,
  containers: unknown,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(
    "python3",
    [SCRIPT, "--host-port", hostPort],
    { input: JSON.stringify(containers), encoding: "utf8" },
  );
  assert.equal(
    result.error,
    undefined,
    `spawn failed: ${String(result.error)}`,
  );
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function expectFailure(
  hostPort: string,
  containers: unknown,
  messagePattern: RegExp,
): void {
  const result = discover(hostPort, containers);
  assert.notEqual(result.status, 0, "discovery must fail closed");
  assert.equal(result.stdout, "", "a failed discovery must print no address");
  assert.match(
    result.stderr,
    messagePattern,
    `stderr must state the failure, got: ${result.stderr}`,
  );
}

/** Representative main service container: host 5432 → container 5432. */
const MAIN_CONTAINER = {
  Id: "main-service",
  Name: "/ponte-postgres",
  NetworkSettings: {
    Ports: {
      "5432/tcp": [{ HostIp: "0.0.0.0", HostPort: "5432" }],
    },
    Networks: {
      bridge: { IPAddress: "172.17.0.2" },
    },
  },
};

/** Representative isolated rewrap-auth container: host 5433 → container 5432. */
const ISOLATED_CONTAINER = {
  Id: "isolated-service",
  Name: "/ponte-postgres-isolated",
  NetworkSettings: {
    Ports: {
      "5432/tcp": [{ HostIp: "0.0.0.0", HostPort: "5433" }],
    },
    Networks: {
      bridge: { IPAddress: "172.17.0.3" },
    },
  },
};

describe("CI PostgreSQL service-container address discovery", () => {
  test("selects the correct container and address for each host port from the real inspect mapping", () => {
    const both = [MAIN_CONTAINER, ISOLATED_CONTAINER];

    // 5432:5432 → the main service's container.
    const main = discover("5432", both);
    assert.equal(main.status, 0, main.stderr);
    assert.equal(main.stdout.trim(), "172.17.0.2");

    // 5433:5432 → the isolated service's container (its CONTAINER port is
    // 5432; the host port lives only in the binding).
    const isolated = discover("5433", both);
    assert.equal(isolated.status, 0, isolated.stderr);
    assert.equal(isolated.stdout.trim(), "172.17.0.3");

    // Order of the inspected containers must not matter.
    const reversed = discover("5433", [ISOLATED_CONTAINER, MAIN_CONTAINER]);
    assert.equal(reversed.status, 0, reversed.stderr);
    assert.equal(reversed.stdout.trim(), "172.17.0.3");
  });

  test("the workflow invokes the extracted discovery script for both host ports", () => {
    const workflow = readFileSync(
      join(REPO_ROOT, ".github", "workflows", "frontend.yml"),
      "utf8",
    );
    assert.match(workflow, /ci-discover-pg-address\.py --host-port 5432/);
    assert.match(workflow, /ci-discover-pg-address\.py --host-port 5433/);
    assert.ok(
      !workflow.includes('ports.get(f"{host_port}/tcp")'),
      "the container-port/host-port confusion must not be reintroduced",
    );
    assert.ok(
      workflow.includes("PONTE_CI_POSTGRES_SERVER_ADDR=") &&
        workflow.includes("PONTE_CI_ISOLATED_POSTGRES_SERVER_ADDR="),
      "both discovered addresses must be exported",
    );
  });

  test("fails closed when no container publishes the requested host port", () => {
    // Only the main service is running: 5433 has no binding.
    expectFailure(
      "5433",
      [MAIN_CONTAINER],
      /no running container publishes host port 5433/,
    );
    // A container that exposes the host port under a different CONTAINER
    // port key (5433/tcp) is not a PostgreSQL service container for this
    // policy: the 5432/tcp lookup must not find it.
    expectFailure(
      "5433",
      [
        {
          Id: "wrong-container-port",
          NetworkSettings: {
            Ports: { "5433/tcp": [{ HostIp: "0.0.0.0", HostPort: "5433" }] },
            Networks: { bridge: { IPAddress: "172.17.0.9" } },
          },
        },
      ],
      /no running container publishes host port 5433/,
    );
    expectFailure("5432", [], /no running containers to inspect/);
  });

  test("fails closed when multiple containers match the host port", () => {
    const duplicate = {
      ...MAIN_CONTAINER,
      Id: "main-service-clone",
      NetworkSettings: {
        ...MAIN_CONTAINER.NetworkSettings,
        Networks: { bridge: { IPAddress: "172.17.0.5" } },
      },
    };
    expectFailure(
      "5432",
      [MAIN_CONTAINER, duplicate],
      /expected exactly one container publishing host port 5432, found 2/,
    );
    // The same container listed twice is still ambiguous.
    expectFailure(
      "5432",
      [MAIN_CONTAINER, MAIN_CONTAINER],
      /expected exactly one container publishing host port 5432, found 2/,
    );
  });

  test("fails closed when the IP address is missing or empty", () => {
    expectFailure(
      "5432",
      [
        {
          ...MAIN_CONTAINER,
          NetworkSettings: {
            Ports: MAIN_CONTAINER.NetworkSettings.Ports,
            Networks: { bridge: { IPAddress: "" } },
          },
        },
      ],
      /exactly one non-empty container IP address.*found 0/,
    );
    expectFailure(
      "5432",
      [
        {
          Id: "no-networks",
          NetworkSettings: {
            Ports: MAIN_CONTAINER.NetworkSettings.Ports,
            Networks: {},
          },
        },
      ],
      /exactly one non-empty container IP address.*found 0/,
    );
    // Two populated network addresses are ambiguous, not pick-one.
    expectFailure(
      "5432",
      [
        {
          ...MAIN_CONTAINER,
          NetworkSettings: {
            Ports: MAIN_CONTAINER.NetworkSettings.Ports,
            Networks: {
              bridge: { IPAddress: "172.17.0.2" },
              sidecar: { IPAddress: "172.18.0.2" },
            },
          },
        },
      ],
      /exactly one non-empty container IP address.*found 2/,
    );
  });

  test("fails closed on an invalid IP address", () => {
    expectFailure(
      "5432",
      [
        {
          ...MAIN_CONTAINER,
          NetworkSettings: {
            Ports: MAIN_CONTAINER.NetworkSettings.Ports,
            Networks: { bridge: { IPAddress: "256.1.2.3" } },
          },
        },
      ],
      /not a valid IPv4 address/,
    );
    expectFailure(
      "5432",
      [
        {
          ...MAIN_CONTAINER,
          NetworkSettings: {
            Ports: MAIN_CONTAINER.NetworkSettings.Ports,
            Networks: { bridge: { IPAddress: "fe80::1" } },
          },
        },
      ],
      /not a valid IPv4 address/,
    );
  });

  test("fails closed on ambiguous or duplicate matching bindings", () => {
    // One container binding the same host port twice on 5432/tcp.
    expectFailure(
      "5433",
      [
        {
          ...ISOLATED_CONTAINER,
          NetworkSettings: {
            Ports: {
              "5432/tcp": [
                { HostIp: "0.0.0.0", HostPort: "5433" },
                { HostIp: "127.0.0.1", HostPort: "5433" },
              ],
            },
            Networks: ISOLATED_CONTAINER.NetworkSettings.Networks,
          },
        },
      ],
      /publishes host port 5433 more than once/,
    );
    // Malformed inspect input fails closed rather than being skipped.
    expectFailure("5432", "not-a-list", /no running containers to inspect/);
    expectFailure(
      "5432",
      [{ NetworkSettings: { Ports: "boom" } }],
      /malformed Ports/,
    );
  });
});
