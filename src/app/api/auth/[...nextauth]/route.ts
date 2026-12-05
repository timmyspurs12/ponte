import type { NextRequest } from "next/server";
import { handlers } from "@/auth";
import {
  isProductionRuntime,
  readProductionAuthConfig,
} from "@/server/auth-config";

export const runtime = "nodejs";

// Diagnostic correlation ID: returned to the caller alongside a fail-closed
// error so a client-reported failure can be matched to the server-side log
// line without exposing any internal request data.
function correlationId(): string {
  return crypto.randomUUID();
}

// Safe allowlisted error metadata only: the error class name and, when
// Auth.js supplies one, its machine-readable error type. Messages, stacks,
// headers, cookies, env values and other request data are never logged.
function describeError(error: unknown): {
  errorName: string;
  authErrorType?: string;
} {
  if (error && typeof error === "object") {
    const candidate = error as { name?: unknown; type?: unknown };
    const authErrorType =
      typeof candidate.type === "string" ? candidate.type : undefined;
    return {
      errorName:
        typeof candidate.name === "string" ? candidate.name : "Error",
      ...(authErrorType ? { authErrorType } : {}),
    };
  }
  return { errorName: "Error" };
}

function unavailable(
  code: "AUTH_NOT_CONFIGURED" | "AUTH_UNAVAILABLE",
  requestId: string,
): Response {
  return Response.json(
    { error: { code, requestId } },
    { status: 503, headers: { "Cache-Control": "no-store" } },
  );
}

async function handler(
  request: NextRequest,
  _context?: { params: Promise<{ nextauth: string[] }> },
): Promise<Response> {
  // Do not let a missing or invalid production policy reach Auth.js' generic
  // error object, where a consumer might mistake that object for a session.
  // Development authentication never uses this OAuth handler.
  const requestId = correlationId();
  if (isProductionRuntime() && readProductionAuthConfig() === null)
    return unavailable("AUTH_NOT_CONFIGURED", requestId);
  try {
    // Next.js always delivers route-handler requests as a NextRequest-derived
    // object. The delivered object can fail `instanceof NextRequest` in a
    // production build while still being a valid framework request, and
    // reconstructing it with `new NextRequest(request)` makes Node 24's
    // Undici throw ("Cannot read private member #state from an object whose
    // class did not declare it"), which surfaced as AUTH_UNAVAILABLE. Pass
    // the original framework request straight through instead.
    return request.method === "POST"
      ? await handlers.POST(request)
      : await handlers.GET(request);
  } catch (error) {
    const { errorName, authErrorType } = describeError(error);
    console.error(
      "[auth-route] request failed",
      authErrorType
        ? { requestId, errorName, authErrorType }
        : { requestId, errorName },
    );
    return unavailable("AUTH_UNAVAILABLE", requestId);
  }
}

// These wrappers preserve a fail-closed configuration boundary around the
// official Auth.js v5 `handlers` export.
export { handler as GET, handler as POST };
