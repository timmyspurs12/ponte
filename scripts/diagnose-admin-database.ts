import { pathToFileURL } from "node:url";
import { adminDatabaseTransport } from "../src/server/admin-database";
import { parseDatabasePoolingMode } from "../src/server/database-config";
import {
  canonicaliseUsername,
  checkRuntimeAdminMatch,
  classifyAdminEndpoint,
  resolveAdminConnectionString,
  type AdminTransportFailure,
} from "./admin-transport";

/**
 * Sanitised, read-only diagnostics for administrative URL configuration.
 *
 * The returned object deliberately contains booleans and stable reason codes
 * only. It never contains a URL, credential, hostname, query value, error
 * message, input length, or secret-derived substring. No Pool or database
 * connection is created by this module.
 */
export type AdminDatabaseDiagnostic = {
  secretPresent: boolean;
  surroundingWhitespaceAbsent: boolean;
  urlParsingSuccessful: boolean;
  postgresqlProtocolAccepted: boolean;
  hostnamePresent: boolean;
  usernamePresent: boolean;
  passwordPresent: boolean;
  databasePathPresent: boolean;
  fragmentAbsent: boolean;
  queryParametersSupported: boolean;
  sslModeVerifyFull: boolean;
  aivenHostnamePolicySatisfied: boolean;
  runtimeAdminHostnameMatch: boolean;
  runtimeAdminPortMatch: boolean;
  runtimeAdminDatabaseMatch: boolean;
  runtimeAdminUsernamesDistinct: boolean;
  runtimeUrlParsingSuccessful: boolean;
  poolingModeValid: boolean;
  aivenDirectMode: boolean;
  failure: AdminTransportFailure | null;
};

const allowedQueryParameters = new Set(["sslmode", "channel_binding"]);

function parseUrl(value: string | undefined): URL | null {
  if (value === undefined) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function portNumber(url: URL): number {
  return url.port ? Number(url.port) : 5432;
}

function databaseName(url: URL): string {
  return url.pathname.replace(/^\//, "");
}

function isAivenHostname(hostname: string): boolean {
  return (
    hostname.toLowerCase().endsWith(".aivencloud.com") &&
    !/-pooler\./i.test(hostname)
  );
}

/**
 * pg-connection-string can emit a deprecation warning containing an SSL mode.
 * This standalone diagnostic suppresses warnings only around its synchronous
 * parser calls; validation results are still returned explicitly. The real
 * transport does not suppress warnings or alter its validation policy.
 */
function withoutWarnings<T>(callback: () => T): T {
  const originalEmitWarning = process.emitWarning;
  process.emitWarning = (() => undefined) as typeof process.emitWarning;
  try {
    return callback();
  } finally {
    process.emitWarning = originalEmitWarning;
  }
}

/** Inspect the supplied environment without returning any secret-derived value. */
export function diagnoseAdminDatabaseUrls(
  environment: Record<string, string | undefined>,
): AdminDatabaseDiagnostic {
  const explicit = environment.PONTE_ADMIN_DATABASE_URL;
  const runtime = environment.DATABASE_URL;
  const adminUrl = parseUrl(explicit);
  const runtimeUrl = parseUrl(runtime);
  const pooling = parseDatabasePoolingMode(environment);
  const mode = pooling.ok ? pooling.mode : null;

  // Use the real credential-selection and remote-validation order for the
  // safe reason code. CA loading is intentionally outside this URL diagnostic.
  const selected = resolveAdminConnectionString(environment);
  const profile = selected.ok
    ? classifyAdminEndpoint(selected.connectionString, environment)
    : "remote";
  let failure: AdminTransportFailure | null = selected.ok
    ? null
    : selected.failure;

  if (selected.ok && profile === "remote") {
    if (!pooling.ok) {
      failure = "ADMIN_DATABASE_POOLING_MODE_INVALID";
    } else {
      const transport = withoutWarnings(() =>
        adminDatabaseTransport(selected.connectionString, pooling.mode),
      );
      if (!transport.ok) {
        failure = transport.failure;
      } else {
        const matchFailure = withoutWarnings(() =>
          checkRuntimeAdminMatch(
            selected.connectionString,
            runtime,
            pooling.mode,
          ),
        );
        if (matchFailure) failure = matchFailure;
      }
    }
  }

  const sslModes = adminUrl?.searchParams.getAll("sslmode") ?? [];
  const adminUser =
    explicit !== undefined
      ? withoutWarnings(() => canonicaliseUsername(explicit))
      : null;
  const runtimeUser =
    runtime !== undefined
      ? withoutWarnings(() => canonicaliseUsername(runtime))
      : null;

  return {
    secretPresent: explicit !== undefined && explicit.length > 0,
    surroundingWhitespaceAbsent:
      explicit !== undefined &&
      explicit.trim().length > 0 &&
      explicit.trim() === explicit,
    urlParsingSuccessful: adminUrl !== null,
    postgresqlProtocolAccepted:
      adminUrl !== null &&
      (adminUrl.protocol === "postgres:" ||
        adminUrl.protocol === "postgresql:"),
    hostnamePresent: adminUrl !== null && adminUrl.hostname.length > 0,
    usernamePresent: adminUrl !== null && adminUrl.username.length > 0,
    passwordPresent: adminUrl !== null && adminUrl.password.length > 0,
    databasePathPresent: adminUrl !== null && databaseName(adminUrl).length > 0,
    fragmentAbsent: adminUrl !== null && adminUrl.hash.length === 0,
    queryParametersSupported:
      adminUrl !== null &&
      Array.from(adminUrl.searchParams.keys()).every((name) =>
        allowedQueryParameters.has(name),
      ),
    sslModeVerifyFull:
      adminUrl !== null &&
      sslModes.length === 1 &&
      sslModes[0] === "verify-full",
    aivenHostnamePolicySatisfied:
      adminUrl !== null && isAivenHostname(adminUrl.hostname),
    runtimeAdminHostnameMatch:
      adminUrl !== null &&
      runtimeUrl !== null &&
      adminUrl.hostname.length > 0 &&
      runtimeUrl.hostname.length > 0 &&
      adminUrl.hostname === runtimeUrl.hostname,
    runtimeAdminPortMatch:
      adminUrl !== null &&
      runtimeUrl !== null &&
      adminUrl.hostname.length > 0 &&
      runtimeUrl.hostname.length > 0 &&
      portNumber(adminUrl) === portNumber(runtimeUrl),
    runtimeAdminDatabaseMatch:
      adminUrl !== null &&
      runtimeUrl !== null &&
      databaseName(adminUrl).length > 0 &&
      databaseName(runtimeUrl).length > 0 &&
      databaseName(adminUrl) === databaseName(runtimeUrl),
    runtimeAdminUsernamesDistinct:
      adminUser !== null && runtimeUser !== null && adminUser !== runtimeUser,
    runtimeUrlParsingSuccessful: runtimeUrl !== null,
    poolingModeValid: pooling.ok,
    aivenDirectMode: mode === "aiven-direct",
    failure,
  };
}

function main(): void {
  let diagnostic: AdminDatabaseDiagnostic;
  try {
    diagnostic = diagnoseAdminDatabaseUrls(process.env);
  } catch {
    // Never print an exception: parser errors can contain input data.
    console.log(JSON.stringify({ failure: "ADMIN_DATABASE_URL_PARSE_FAILED" }));
    process.exitCode = 1;
    return;
  }

  console.log(JSON.stringify(diagnostic));
  if (diagnostic.failure !== null) process.exitCode = 1;
}

const entryPoint = process.argv[1];
if (entryPoint && import.meta.url === pathToFileURL(entryPoint).href) {
  main();
}
