import { test } from "node:test";
import assert from "node:assert/strict";
import { encode } from "next-auth/jwt";
import { NextRequest } from "next/server";
import { authSessionCookieName } from "../src/server/auth-config";
import { GET as authContextGet } from "../src/app/api/auth/context/route";

// The pg pool is a process-wide lazy singleton, so this database-unavailable
// scenario runs in its own test process with an unreachable DATABASE_URL.

test("Workspace authentication context stays fail-closed when the identity store is unavailable", async () => {
  const environment: Record<string, string> = {
    NODE_ENV: "production",
    AUTH_SECRET: "s".repeat(48),
    AUTH_GITHUB_ID: "Iv1.example123456789",
    AUTH_GITHUB_SECRET: "c".repeat(40),
    NEXTAUTH_URL: "https://ponte.example.test",
    PONTE_AUTH_BUSINESS_ID: "00000000-0000-4000-8000-000000000101",
    PONTE_AUTH_ADMIN_GITHUB_IDS: "9000000001",
    // Unreachable database: the identity lookup rejects on first use.
    DATABASE_URL: "postgres://postgres@127.0.0.1:59999/ponte_test",
  };
  const previous = Object.fromEntries(
    Object.entries(environment).map(([name, value]) => [
      name,
      process.env[name],
    ]),
  );
  try {
    Object.assign(process.env, environment);
    const secret = process.env.AUTH_SECRET;
    if (typeof secret !== "string") throw new Error("missing test auth secret");
    const token = await encode({
      secret,
      salt: authSessionCookieName(),
      maxAge: 8 * 60 * 60,
      token: {
        githubSubject: "9000000001",
        githubLogin: "safe-github-login",
      },
    });
    const cookie = `${authSessionCookieName()}=${token}`;
    const response = await authContextGet(
      new NextRequest("https://ponte.example.test/api/auth/context", {
        headers: { cookie },
      }),
    );
    // The identity-store failure is not an ApiError; the route maps it to a
    // generic internal error. It never becomes an authenticated request.
    assert.equal(response.status, 500);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, "INTERNAL_ERROR");
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
