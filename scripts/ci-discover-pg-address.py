#!/usr/bin/env python3
"""Discover the exact IPv4 address of a published PostgreSQL service container.

Used by `.github/workflows/frontend.yml` (and exercised directly by
`tests-backend/ci-postgres-discovery.test.ts`) so the bootstrap-guard
server-side identity policy can compare `inet_server_addr()` against the
one exact address each service container actually has.

Docker's inspect JSON reports ports keyed by the CONTAINER-side port
(`"5432/tcp"`); the host port (5432 for the main service, 5433 for the
isolated rewrap-auth service) is a property of each binding
(`HostPort`).  Selection therefore:

  1. looks up the container-port binding ``5432/tcp``;
  2. keeps containers whose binding ``HostPort`` equals the requested
     host port (exactly one such container may exist);
  3. requires exactly one non-empty IP address on that container;
  4. validates it with ``ipaddress.IPv4Address`` (stdlib) and prints it.

Every failure — missing container, missing/ambiguous binding, missing,
empty, duplicated or malformed address — exits non-zero so the calling
step fails closed.  No private range is ever accepted wholesale; the
caller exports only these exact addresses.
"""

from __future__ import annotations

import argparse
import ipaddress
import json
import sys

# Both service containers publish PostgreSQL on container port 5432; only
# the host port differs (main: 5432, isolated: 5433).
CONTAINER_PORT_KEY = "5432/tcp"


class DiscoveryError(Exception):
    """A fail-closed discovery failure (message is safe to print)."""


def select_container_address(containers: object, host_port: str) -> str:
    """Return the single validated IPv4 address for the container that
    publishes ``host_port`` from container port ``5432/tcp``."""
    if not isinstance(containers, list) or not containers:
        raise DiscoveryError("no running containers to inspect")

    matching = []
    for container in containers:
        if not isinstance(container, dict):
            raise DiscoveryError("malformed docker inspect entry (not an object)")
        settings = container.get("NetworkSettings")
        if settings is not None and not isinstance(settings, dict):
            raise DiscoveryError("malformed NetworkSettings (not an object)")
        ports = (settings or {}).get("Ports") or {}
        if not isinstance(ports, dict):
            raise DiscoveryError("malformed Ports (not an object)")
        bindings = ports.get(CONTAINER_PORT_KEY) or []
        if not isinstance(bindings, list):
            raise DiscoveryError(f"malformed {CONTAINER_PORT_KEY} bindings (not a list)")
        hits = [
            binding
            for binding in bindings
            if isinstance(binding, dict)
            and str(binding.get("HostPort", "")) == str(host_port)
        ]
        if len(hits) > 1:
            raise DiscoveryError(
                f"container publishes host port {host_port} more than once "
                "(ambiguous bindings)"
            )
        if hits:
            matching.append(container)

    if len(matching) == 0:
        raise DiscoveryError(
            f"no running container publishes host port {host_port} on "
            f"{CONTAINER_PORT_KEY}"
        )
    if len(matching) > 1:
        raise DiscoveryError(
            f"expected exactly one container publishing host port {host_port}, "
            f"found {len(matching)}"
        )

    settings = matching[0].get("NetworkSettings") or {}
    networks = settings.get("Networks") or {}
    if not isinstance(networks, dict):
        raise DiscoveryError("malformed Networks (not an object)")
    addresses = []
    for network in networks.values():
        if not isinstance(network, dict):
            raise DiscoveryError("malformed network entry (not an object)")
        address = network.get("IPAddress")
        if address:
            addresses.append(address)
    if len(addresses) != 1:
        raise DiscoveryError(
            f"expected exactly one non-empty container IP address for host "
            f"port {host_port}, found {len(addresses)}"
        )

    # ipaddress.IPv4Address validates every octet (rejecting e.g. 256.1.2.3
    # and any IPv6 literal) and yields the canonical form for export.
    try:
        return str(ipaddress.IPv4Address(addresses[0]))
    except ipaddress.AddressValueError as error:
        raise DiscoveryError(
            f"container address for host port {host_port} is not a valid "
            f"IPv4 address: {error}"
        ) from error


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Discover the exact IPv4 address of the PostgreSQL "
        "service container published on a host port."
    )
    parser.add_argument(
        "--host-port",
        required=True,
        help="host port to select (5432 main service, 5433 isolated service)",
    )
    parser.add_argument(
        "--inspect-json",
        default="-",
        help="path to `docker inspect` JSON output, or '-' for stdin",
    )
    args = parser.parse_args(argv)

    try:
        if args.inspect_json == "-":
            raw = sys.stdin.read()
        else:
            with open(args.inspect_json, encoding="utf-8") as handle:
                raw = handle.read()
        containers = json.loads(raw)
    except (OSError, json.JSONDecodeError) as error:
        print(f"invalid docker inspect JSON: {error}", file=sys.stderr)
        return 1

    try:
        address = select_container_address(containers, args.host_port)
    except DiscoveryError as error:
        print(str(error), file=sys.stderr)
        return 1

    print(address)
    return 0


if __name__ == "__main__":
    sys.exit(main())
