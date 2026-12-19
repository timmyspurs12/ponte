import assert from "node:assert/strict";
import { after, test } from "node:test";
import { randomUUID } from "node:crypto";
import {
  paymentOperationScope,
  publicAuthenticationContext,
} from "../src/server/auth";
import { ApiError, execute } from "../src/server/service";
import { pool } from "../src/server/repository";

after(async () => {
  await pool.end();
});

test("payment journal scope is opaque, identity-specific, and checked before a write", async () => {
  const token = process.env.PONTE_DEV_TOKEN!;
  const business = process.env.PONTE_DEV_BUSINESS_ID!;
  const user = process.env.PONTE_DEV_USER_ID!;
  const auth = { authorization: `Bearer ${token}` };
  const context = await publicAuthenticationContext(
    new Request("http://localhost/api/auth/context", { headers: auth }),
  );
  const scope = context.access!.paymentOperationScope;
  assert.match(scope, /^[a-f0-9]{64}$/);
  assert.equal(scope, paymentOperationScope(business, user));
  assert.notEqual(scope, paymentOperationScope(business, randomUUID()));
  assert.notEqual(scope, paymentOperationScope(randomUUID(), user));
  assert.ok(!JSON.stringify(context).includes(user));
  assert.ok(!JSON.stringify(context).includes(business));
  const reference = `SCOPE-${randomUUID()}`;
  const request = new Request("http://localhost/api/v1/invoices", {
    method: "POST",
    headers: {
      ...auth,
      "content-type": "application/json",
      "idempotency-key": randomUUID(),
      "x-ponte-operation-scope": paymentOperationScope(business, randomUUID()),
    },
    body: JSON.stringify({
      reference,
      supplier: "Scope test",
      wallet: `0x${"a".repeat(40)}`,
      fundingMinor: "100",
      due: "2027-12-20",
      description: "",
    }),
  });
  await assert.rejects(
    execute(request, ["invoices"]),
    (error) =>
      error instanceof ApiError && error.code === "OPERATION_SCOPE_MISMATCH",
  );
  const result = await pool.query(
    "SELECT count(*)::int AS n FROM invoices WHERE business_id=$1 AND reference=$2",
    [business, reference],
  );
  assert.equal(result.rows[0].n, 0);
});
