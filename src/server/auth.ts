import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { NextRequest } from "next/server";
import {
  isProductionRuntime,
  readProductionAuthConfig,
  type ProductionAuthConfig,
} from "./auth-config";
import { auth, githubSessionClaims } from "../auth";
import { findGithubIdentity } from "./external-identities";
import { pool } from "./repository";
import { ApiError, fail } from "./errors";

const uuid = z.uuid();
export type Context = {
  business: string;
  user: string;
  role: "admin" | "operator" | "viewer";
  authMode: "development" | "github";
  isPublicDemo: boolean;
};

/** Opaque, non-authoritative browser journal namespace. Never exposes IDs. */
export function paymentOperationScope(business: string, user: string): string {
  const secret = isProductionRuntime()
    ? readProductionAuthConfig()?.secret
    : process.env.PONTE_DEV_TOKEN;
  if (!secret) return fail(503, "AUTH_NOT_CONFIGURED");
  return createHmac("sha256", secret)
    .update(`ponte-payment-journal-v1:${business}:${user}`)
    .digest("hex");
}

type GithubSession = { subject: string; login: string };
type Membership = {
  business: string;
  role: "admin" | "operator" | "viewer";
  isPublicDemo: boolean;
};

async function consumeRateLimit(business: string, user: string) {
  const limit = await pool.query<{ hits: number }>(
    "INSERT INTO rate_limits VALUES($1,now(),1) ON CONFLICT(identity) DO UPDATE SET window_start=CASE WHEN rate_limits.window_start < now()-interval '1 minute' THEN now() ELSE rate_limits.window_start END, hits=CASE WHEN rate_limits.window_start < now()-interval '1 minute' THEN 1 ELSE rate_limits.hits+1 END RETURNING hits",
    [`${business}:${user}`],
  );
  if (limit.rows[0].hits > 120) fail(429, "RATE_LIMITED");
}

async function activeProductionMembership(
  user: string,
  config: ProductionAuthConfig,
): Promise<Membership | null> {
  const businessIds = [
    config.administratorBusinessId,
    ...(config.publicDemo ? [config.publicDemo.businessId] : []),
  ];
  const result = await pool.query<{
    business_id: string;
    role: "admin" | "operator" | "viewer";
  }>(
    "SELECT business_id,role FROM memberships WHERE user_id=$1 AND status='active' AND business_id=ANY($2::uuid[])",
    [user, businessIds],
  );
  const primary = result.rows.find(
    (membership) => membership.business_id === config.administratorBusinessId,
  );
  if (primary)
    return {
      business: primary.business_id,
      role: primary.role,
      isPublicDemo: false,
    };
  const publicDemo = config.publicDemo;
  if (publicDemo) {
    const demo = result.rows.find(
      (membership) => membership.business_id === publicDemo.businessId,
    );
    if (demo)
      return {
        business: demo.business_id,
        role: demo.role,
        isPublicDemo: true,
      };
  }
  return null;
}

async function githubSessionFromRequest(
  request: Request,
): Promise<GithubSession | null> {
  // Production sessions are cookie-only. In particular, a local development
  // bearer token (or any caller-supplied bearer value) is never an OAuth API
  // credential.
  if (request.headers.has("authorization")) return null;
  if (readProductionAuthConfig() === null)
    return fail(503, "AUTH_NOT_CONFIGURED");

  // This is the official Auth.js v5 route-handler wrapper pattern. The wrapper
  // receives a server-side session with its encrypted JWT claims; its local
  // closure is per request, so no claims can bleed between concurrent calls.
  // Crucially, githubSessionClaims validates the exact fields instead of using
  // the truthiness of `req.auth`/a session object as authorization proof.
  let claims: GithubSession | null = null;
  // The v5 lazy initializer resolves its route wrapper asynchronously before
  // it can bind the request-specific configuration.
  const withAuth = await auth((authRequest) => {
    claims = githubSessionClaims(authRequest.auth);
    return new Response(null, { status: 204 });
  });
  // Next.js always delivers route-handler requests as a NextRequest-derived
  // object. Reconstructing it with `new NextRequest(request)` makes Node 24's
  // Undici throw ("Cannot read private member #state from an object whose
  // class did not declare it") because the delivered object can fail
  // `instanceof NextRequest` in a production build, which surfaced as
  // AUTH_UNAVAILABLE. Pass the original framework request straight through.
  const response = await withAuth(request as NextRequest, {
    params: Promise.resolve({}),
  });
  if (!(response instanceof Response) || !response.ok) return null;
  return claims;
}

async function contextForGithubSession(
  session: GithubSession,
  config: ProductionAuthConfig,
): Promise<Context> {
  const identity = await findGithubIdentity(session.subject);
  // A verified OAuth session without a locally mapped identity is authenticated
  // but has no tenant grant. It must not be treated as an anonymous request.
  if (!identity) return fail(403, "FORBIDDEN");
  const membership = await activeProductionMembership(identity.userId, config);
  if (!membership) return fail(403, "FORBIDDEN");
  await consumeRateLimit(membership.business, identity.userId);
  return {
    business: membership.business,
    user: identity.userId,
    role: membership.role,
    authMode: "github",
    isPublicDemo: membership.isPublicDemo,
  };
}

async function authenticateProduction(request: Request): Promise<Context> {
  const config = readProductionAuthConfig();
  if (!config) return fail(503, "AUTH_NOT_CONFIGURED");
  try {
    const session = await githubSessionFromRequest(request);
    if (session === null) return fail(401, "UNAUTHENTICATED");
    return contextForGithubSession(session, config);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    // Auth.js decryption/config/provider and identity-store failures never
    // become an authenticated request or a permissive fallback.
    return fail(503, "AUTH_UNAVAILABLE");
  }
}

async function authenticateDevelopment(
  request: Request,
  consumeLimit = true,
): Promise<Context> {
  const developmentToken = process.env.PONTE_DEV_TOKEN;
  if (
    process.env.PONTE_DEV_AUTH !== "1" ||
    !developmentToken ||
    !/^[A-Za-z0-9_-]{32,128}$/.test(developmentToken)
  )
    return fail(503, "AUTH_NOT_CONFIGURED");
  const raw =
    request.headers.get("authorization")?.replace(/^Bearer /, "") ??
    request.headers
      .get("cookie")
      ?.split(";")
      .map((x) => x.trim())
      .find((x) => x.startsWith("ponte-dev-session="))
      ?.slice(18) ??
    "";
  const digest = (s: string) => createHash("sha256").update(s).digest();
  if (!timingSafeEqual(digest(raw), digest(developmentToken)))
    return fail(401, "UNAUTHENTICATED");
  const business = uuid.parse(process.env.PONTE_DEV_BUSINESS_ID);
  const user = uuid.parse(process.env.PONTE_DEV_USER_ID);
  const result = await pool.query<{
    role: "admin" | "operator" | "viewer";
  }>(
    "SELECT role FROM memberships WHERE business_id=$1 AND user_id=$2 AND status='active'",
    [business, user],
  );
  if (!result.rowCount) fail(403, "FORBIDDEN");
  if (consumeLimit) await consumeRateLimit(business, user);
  return {
    business,
    user,
    role: result.rows[0].role,
    authMode: "development",
    isPublicDemo: false,
  };
}

/**
 * Authenticates both a verified identity session and a fresh active membership
 * on every API request. Browser/session state never supplies a business, role,
 * or internal user ID.
 */
export async function authenticate(request: Request): Promise<Context> {
  return isProductionRuntime()
    ? authenticateProduction(request)
    : authenticateDevelopment(request);
}

export type PublicAuthContext = {
  authenticated: true;
  accountLabel: string;
  access: {
    role: "admin" | "operator" | "viewer";
    readOnly: boolean;
    publicDemo: boolean;
    paymentOperationScope: string;
  } | null;
};

/**
 * UI-only account status. This has no financial data and does not make a
 * membership-less identity authorized; protected API requests still receive
 * 403. It lets the application show a clear access-denied screen without
 * exposing an internal ID or any OAuth credential.
 */
export async function publicAuthenticationContext(
  request: Request,
): Promise<PublicAuthContext> {
  if (!isProductionRuntime()) {
    // The UI status probe is not a financial API operation. Avoid counting a
    // page shell's own session display request against the established API
    // rate budget, while still validating token and active membership.
    const ctx = await authenticateDevelopment(request, false);
    return {
      authenticated: true,
      accountLabel: "Local development account",
      access: {
        role: ctx.role,
        readOnly: ctx.role === "viewer",
        publicDemo: false,
        paymentOperationScope: paymentOperationScope(ctx.business, ctx.user),
      },
    };
  }

  const config = readProductionAuthConfig();
  if (!config) return fail(503, "AUTH_NOT_CONFIGURED");
  let session: GithubSession | null;
  try {
    session = await githubSessionFromRequest(request);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    return fail(503, "AUTH_UNAVAILABLE");
  }
  if (session === null) return fail(401, "UNAUTHENTICATED");
  const identity = await findGithubIdentity(session.subject);
  if (!identity)
    return {
      authenticated: true,
      accountLabel: `GitHub · ${session.login}`,
      access: null,
    };
  const membership = await activeProductionMembership(identity.userId, config);
  if (!membership)
    return {
      authenticated: true,
      accountLabel: `GitHub · ${identity.login}`,
      access: null,
    };
  return {
    authenticated: true,
    accountLabel: `GitHub · ${identity.login}`,
    access: {
      role: membership.role,
      readOnly: membership.role === "viewer",
      publicDemo: membership.isPublicDemo,
      paymentOperationScope: paymentOperationScope(
        membership.business,
        identity.userId,
      ),
    },
  };
}

/** Test-only production-session seam; no live GitHub request is involved. */
export async function __testOnlyAuthenticateProduction(
  request: Request,
  options: {
    config: ProductionAuthConfig;
    session: GithubSession | null;
  },
): Promise<Context> {
  if (process.env.NODE_ENV !== "test")
    throw new Error("test-only production authentication is unavailable");
  void request;
  if (options.session === null) return fail(401, "UNAUTHENTICATED");
  return contextForGithubSession(options.session, options.config);
}
