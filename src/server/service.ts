import { sameOrigin } from "./security";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PoolClient } from "pg";
import { transaction } from "./repository";
import * as repository from "./repository";
import { quote } from "../lib/quotes";
import type { Invoice, PaymentQuote, Status } from "../lib/models";
export { ApiError } from "./errors";
import { fail } from "./errors";
import { authenticate, paymentOperationScope, type Context } from "./auth";
import {
  createRoutingRequestFingerprint,
  idempotencyKeySchema,
  routingTransitionSchema,
} from "./routing-boundary";
import {
  orchestratePreparedRoutingCandidate,
  type RoutingOrchestrationTestHooks,
  type RoutingPreparationDependencies,
} from "./evidence/routing-orchestration";
import { mapEvidenceError } from "./evidence/error-boundary";
import { resolveEvidencePreparationDependencies } from "./evidence/production-routing-config";
import { invoiceEvidenceStatus } from "./evidence/status";
import { paymentsMode } from "./payments/mode";
import {
  applyAuthoritativeObservation,
  chargeMatchesIntent,
  recoveryObservationId,
  recoverDeferredWebhook,
} from "./payments/webhook";
import {
  ChargeNotFoundError,
  ProviderConfigError,
  ProviderRejectedError,
  ProviderUnavailableError,
  resolvePixAdapter,
  type AuthoritativeCharge,
  type CreateChargeResult,
  type PixProviderAdapter,
} from "./payments/provider";
const uuid = z.uuid();
const input = z
  .object({
    reference: z.string().trim().min(1).max(100),
    supplier: z.string().trim().min(2).max(200),
    wallet: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
    fundingMinor: z
      .string()
      .regex(/^[1-9]\d{0,9}$/)
      .refine(
        (v) =>
          /^[1-9]\d{0,9}$/.test(v) &&
          BigInt(v) >= 100n &&
          BigInt(v) <= 1000000000n,
      ),
    due: z.iso.date(),
    description: z.string().max(2000),
  })
  .strict();
const state = z.enum([
  "Draft",
  "Pending payment",
  "Funded",
  "Routing",
  "Settled",
  "Failed",
]);
const change = z
  .object({
    status: state,
    route: z.enum(["direct", "split", "multi"]).optional(),
    quoteId: uuid.optional(),
  })
  .strict();
async function get(
  db: PoolClient,
  ctx: Context,
  id: string,
  lock = false,
): Promise<Invoice> {
  const r = await repository.findInvoice(db, ctx.business, id, lock);
  if (!r.rowCount) fail(404, "NOT_FOUND");
  return r.rows[0].data;
}
async function event(
  db: PoolClient,
  ctx: Context,
  i: Invoice,
  correlation: string,
  kind: string,
  previousState: Status | null,
) {
  await repository.appendEvent(db, [
    randomUUID(),
    ctx.business,
    i.id,
    ctx.user,
    correlation,
    kind,
    JSON.stringify({
      status: i.status,
      selectedRoute: i.selectedRoute,
      fundingMinor: i.fundingMinor,
      simulated: true,
    }),
    previousState,
    i.status,
  ]);
}

interface ExecuteTestDependencies {
  resolveRoutingPreparationDependencies?: () =>
    RoutingPreparationDependencies | Promise<RoutingPreparationDependencies>;
  routingOrchestrationHooks?: RoutingOrchestrationTestHooks;
  /** Test-only verified context injection; production always calls authenticate. */
  authenticate?: (request: Request) => Promise<Context>;
  /** Test-only fault injection for the three-phase charge flow (§5.9). */
  chargeCreationTestHooks?: ChargeCreationTestHooks;
}

/**
 * Test-only fault injection points of the durable intent-first charge flow.
 * `beforePhaseC` runs INSIDE the Phase C transaction before the provider
 * result is persisted — throwing simulates a database failure after the
 * provider already created the charge (the intent stays `creating` and a
 * retry recovers it by idempotency key).
 */
export interface ChargeCreationTestHooks {
  beforePhaseC?: () => void | Promise<void>;
  /**
   * Runs INSIDE the Phase A transaction immediately before the intent
   * INSERT (locks already held). Sleeping here proves the planned expiry
   * derives from `clock_timestamp()` at the actual insertion, not the
   * transaction-start `now()` of `created_at`.
   */
  beforeIntentInsert?: () => void | Promise<void>;
}

/**
 * Streaming JSON body reader with a hard byte bound (16 KiB — the same cap
 * the normal mutation parser enforces). The declared Content-Length is a
 * cheap early reject; the running total cancels oversized streams
 * immediately, so an unauthenticated-but-authorized caller can never force
 * an unbounded read. Used by the operator deferred-recovery POST, which is
 * dispatched BEFORE the normal mutation parser.
 */
async function readBoundedJsonBody(
  request: Request,
  maxBytes = 16 * 1024,
): Promise<unknown> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const bytes = Number(declared);
    if (Number.isFinite(bytes) && bytes > maxBytes) fail(413, "BODY_TOO_LARGE");
  }
  const reader = request.body?.getReader();
  if (!reader) return fail(400, "INVALID_JSON");
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      fail(413, "BODY_TOO_LARGE");
    }
    chunks.push(value);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text);
  } catch {
    fail(400, "INVALID_JSON");
  }
}

/** Normal API entrypoint: Routing selects preparation dependencies through the fail-closed evidence composition point. */
export async function execute(request: Request, parts: string[]) {
  return executeWithDependencies(request, parts);
}

/**
 * Test-only service entrypoint for deterministic provider/race coverage. It is
 * unavailable outside Node's test environment and is never used by the route
 * handler or local configuration boundary.
 */
export async function __testOnlyExecute(
  request: Request,
  parts: string[],
  dependencies: ExecuteTestDependencies,
) {
  if (process.env.NODE_ENV !== "test")
    throw new Error("test-only service dependencies are unavailable");
  return executeWithDependencies(request, parts, dependencies);
}

async function executeWithDependencies(
  request: Request,
  parts: string[],
  dependencies?: ExecuteTestDependencies,
) {
  if (dependencies?.authenticate && process.env.NODE_ENV !== "test")
    throw new Error("test-only authentication injection is unavailable");
  const ctx = await (dependencies?.authenticate?.(request) ??
      authenticate(request)),
    url = new URL(request.url),
    method = request.method;
  // A journalled browser operation must still belong to the identity that
  // created it, even if the session changes between the context read and POST.
  const operationScope = request.headers.get("x-ponte-operation-scope");
  if (
    operationScope !== null &&
    operationScope !== paymentOperationScope(ctx.business, ctx.user)
  )
    fail(403, "OPERATION_SCOPE_MISMATCH");
  if (parts.length === 1 && parts[0] === "activity" && method === "GET") {
    const limit = z.coerce
      .number()
      .int()
      .min(1)
      .max(100)
      .parse(url.searchParams.get("limit") ?? 50);
    const offset = z.coerce
      .number()
      .int()
      .min(0)
      .max(100000)
      .parse(url.searchParams.get("offset") ?? 0);
    const kind = url.searchParams.get("type");
    if (kind !== null) z.string().min(1).max(100).parse(kind);
    return transaction(
      async (db) =>
        (
          await repository.businessActivity(
            db,
            ctx.business,
            limit,
            offset,
            kind,
          )
        ).rows,
    );
  }
  // Payment mode read for the UI (D7). Requires the same session as every
  // other GET; an invalid PONTE_PAYMENTS_MODE fails closed as 503.
  if (
    parts[0] === "payments" &&
    parts[1] === "mode" &&
    parts.length === 2 &&
    method === "GET"
  )
    return { mode: paymentsMode() };
  // Operator-controlled deferred-webhook recovery (D8): authenticated
  // session, never unauthenticated, never a background scheduler. Discovery
  // lists this business's recoverable deferred events; recovery re-runs the
  // normal verified pipeline on the persisted immutable payload.
  if (
    parts[0] === "payments" &&
    parts[1] === "webhooks" &&
    parts[2] === "deferred" &&
    parts.length === 3
  ) {
    if (method === "GET")
      return transaction(
        async (db) =>
          (await repository.listDeferredWebhookEvents(db, [ctx.business])).rows,
      );
    if (method !== "POST") fail(405, "METHOD_NOT_ALLOWED");
    if (ctx.role === "viewer") fail(403, "FORBIDDEN");
    if (!sameOrigin(request)) fail(403, "ORIGIN_REJECTED");
    if (
      !request.headers
        .get("content-type")
        ?.toLowerCase()
        .startsWith("application/json")
    )
      fail(415, "UNSUPPORTED_MEDIA_TYPE");
    const recoverBody = await readBoundedJsonBody(request);
    const recoverInput = z
      .object({
        provider: z.string().min(1).max(64),
        eventId: z.string().min(1).max(200),
      })
      .strict()
      .parse(recoverBody);
    // No API idempotency key: the inbox claim IS the idempotency (atomic
    // deferred re-claim), and a repeated attempt is a clean 409.
    return recoverDeferredWebhook(
      recoverInput.provider,
      recoverInput.eventId,
      ctx.business,
    );
  }
  if (parts[0] !== "invoices") fail(404, "NOT_FOUND");
  const id = parts[1] ? uuid.parse(parts[1]) : undefined,
    resource = parts[2];
  if (
    parts.length > 4 ||
    (parts.length === 4 &&
      (method !== "GET" || !["quotes", "payments"].includes(resource)))
  )
    fail(404, "NOT_FOUND");
  if (method === "GET")
    return transaction(async (db) => {
      if (!id) {
        const limit = z.coerce
            .number()
            .int()
            .min(1)
            .max(100)
            .parse(url.searchParams.get("limit") ?? 100),
          offset = z.coerce
            .number()
            .int()
            .min(0)
            .max(100000)
            .parse(url.searchParams.get("offset") ?? 0);
        const filter = url.searchParams.get("status");
        if (filter) state.parse(filter);
        return (
          await repository.listInvoices(db, [
            ctx.business,
            filter,
            limit,
            offset,
          ])
        ).rows.map((r) => r.data);
      }
      const i = await get(db, ctx, id);
      if (!resource) return i;
      if (resource === "evidence") {
        const result = await repository.findInvoiceEvidenceStatus(
          db,
          ctx.business,
          i.id,
        );
        return invoiceEvidenceStatus(i.id, result.rows[0]);
      }
      if (parts[3]) {
        const result = await repository.findResource(
          db,
          ctx.business,
          id,
          resource as "quotes" | "payments",
          uuid.parse(parts[3]),
        );
        if (!result.rowCount) fail(404, "NOT_FOUND");
        return result.rows[0];
      }
      if (resource === "quotes")
        return (await repository.listQuotes(db, [ctx.business, id])).rows;
      if (!["payments", "settlements", "activity"].includes(resource))
        fail(404, "NOT_FOUND");
      const history = (
        await repository.history(
          db,
          ctx.business,
          id,
          resource as "payments" | "settlements" | "activity",
        )
      ).rows;
      // This schema and lifecycle support only simulation. If real settlements
      // are ever introduced, replace this with verified persisted provenance.
      return resource === "settlements"
        ? history.map((record) => ({ ...record, simulated: true }))
        : history;
    });
  if (!["POST", "PATCH"].includes(method)) fail(405, "METHOD_NOT_ALLOWED");
  if (ctx.role === "viewer") fail(403, "FORBIDDEN");
  if (!sameOrigin(request)) fail(403, "ORIGIN_REJECTED");
  if (
    !request.headers
      .get("content-type")
      ?.toLowerCase()
      .startsWith("application/json")
  )
    fail(415, "UNSUPPORTED_MEDIA_TYPE");
  const reader = request.body?.getReader();
  let text = "";
  if (reader) {
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 16384) {
        await reader.cancel();
        fail(413, "BODY_TOO_LARGE");
      }
      chunks.push(part.value);
    }
    text = Buffer.concat(chunks).toString("utf8");
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    fail(400, "INVALID_JSON");
  }
  const key = idempotencyKeySchema.parse(
    request.headers.get("idempotency-key"),
  );
  const fingerprint = createRoutingRequestFingerprint({
    method,
    pathname: url.pathname,
    text,
  });
  const routingCommand =
    id && resource === "transitions" && method === "POST"
      ? routingTransitionSchema.safeParse(body)
      : undefined;
  if (id && routingCommand?.success) {
    try {
      const result = await orchestratePreparedRoutingCandidate(
        {
          businessId: ctx.business,
          actorUserId: ctx.user,
          invoiceId: id,
          quoteId: routingCommand.data.quoteId,
          idempotencyKey: key,
          requestFingerprint: fingerprint,
          selectedRouteId: routingCommand.data.route,
          resolvePreparationDependencies:
            dependencies?.resolveRoutingPreparationDependencies ??
            resolveEvidencePreparationDependencies,
        },
        dependencies?.routingOrchestrationHooks,
      );
      return result.response;
    } catch (error) {
      const mapped = mapEvidenceError(error);
      if (mapped) throw mapped;
      throw error;
    }
  }
  // Phase 3A.2: charge creation runs its own three-phase flow OUTSIDE the
  // single request transaction so the provider call never executes inside a
  // database transaction or row lock (readiness §5.9).
  if (id && resource === "charges" && method === "POST")
    return createChargeIntent(ctx, id, body, {
      key,
      fingerprint,
      hooks: dependencies?.chargeCreationTestHooks,
    });
  return transaction(async (db) => {
    await repository.lockIdempotencyKey(db, [`${ctx.business}:${key}`]);
    const old = await repository.findIdempotency(db, [ctx.business, key]);
    if (old.rowCount) {
      if (
        old.rows[0].actor_user_id !== ctx.user.toLowerCase() ||
        old.rows[0].fingerprint !== fingerprint
      )
        fail(409, "IDEMPOTENCY_CONFLICT");
      return old.rows[0].response;
    }
    // A charge reserves this same business/key in Phase A, before its replay
    // row exists. No other operation may take it while the provider is in flight.
    const reserved = await repository.findIntentByIdempotencyKey(db, [
      ctx.business,
      key,
    ]);
    if (reserved.rowCount) fail(409, "IDEMPOTENCY_CONFLICT");
    let result: unknown;
    if (!id && method === "POST") {
      const parsed = input.parse(body);
      if (parsed.due < new Date().toISOString().slice(0, 10))
        fail(422, "INVALID_DUE_DATE");
      const { fundingMinor, ...fields } = parsed;
      const i: Invoice = {
        ...fields,
        id: randomUUID(),
        amount: Number(fundingMinor) / 100,
        fundingCurrency: "BRL",
        settlementCurrency: "USDG",
        created: new Date().toISOString().slice(0, 10),
        status: "Draft",
        fundingMinor,
        quote: quote({ fundingMinor }),
      };
      await repository.insertInvoice(db, [
        i.id,
        ctx.business,
        i.reference,
        fundingMinor,
        i.status,
        JSON.stringify(i),
      ]);
      await event(db, ctx, i, randomUUID(), "invoice.created", null);
      result = await get(db, ctx, i.id);
    } else if (id) {
      const i = await get(db, ctx, id, true);
      if (resource === "quotes" && method === "POST") {
        z.object({}).strict().parse(body);
        if (!["Pending payment", "Funded"].includes(i.status))
          fail(409, "INVALID_TRANSITION");
        const q = quote({ fundingMinor: i.fundingMinor! }),
          qid = randomUUID(),
          expires = new Date(Date.now() + 15 * 60000).toISOString();
        await repository.insertQuote(db, [
          qid,
          ctx.business,
          id,
          JSON.stringify(q),
          expires,
        ]);
        await event(db, ctx, i, qid, "quote.created", i.status);
        result = { id: qid, data: q, expires_at: expires };
      } else if (
        (resource === "transitions" && method === "POST") ||
        (resource === "payments" && method === "POST")
      ) {
        const command =
          resource === "payments"
            ? (z.object({}).strict().parse(body), { status: "Funded" as const })
            : change.parse(body);
        // Simulation-regression gate (D7): browser-initiated Funded writes are
        // only available in simulation mode. Sandbox mode must reach an invoice
        // only through the verified provider webhook; "off" disables payment
        // writes entirely. The configured mode is read server-side so an
        // invalid PONTE_PAYMENTS_MODE fails closed as 503 before any write.
        if (command.status === "Funded" && paymentsMode() !== "simulation")
          fail(
            409,
            paymentsMode() === "off" ? "PAYMENTS_OFF" : "SIMULATION_DISABLED",
          );
        const allowed: Record<Status, Status[]> = {
          Draft: ["Pending payment", "Failed"],
          "Pending payment": ["Funded", "Failed"],
          Funded: ["Routing", "Failed"],
          Routing: ["Settled", "Failed"],
          Settled: [],
          Failed: [],
        };
        if (!allowed[i.status].includes(command.status))
          fail(409, "INVALID_TRANSITION");
        const previousState = i.status;
        let correlation = randomUUID();
        if (command.status === "Funded") {
          const paymentId = randomUUID();
          correlation = paymentId;
          await repository.insertPayment(db, [
            paymentId,
            ctx.business,
            id,
            `SIM-${paymentId}`,
            i.fundingMinor,
          ]);
          i.payment = {
            invoiceId: id,
            currency: "BRL",
            amount: i.amount,
            simulated: true,
            receivedAt: new Date().toISOString(),
          };
        }
        if (command.status === "Routing") {
          // A structurally complete Routing command was delegated before this
          // generic transaction began. Retain the established validation for a
          // missing field, but never let this legacy path create a settlement.
          if (!command.quoteId || !command.route)
            fail(422, "QUOTE_AND_ROUTE_REQUIRED");
          fail(500, "INTERNAL_ERROR");
        }
        if (command.status === "Settled") {
          const s = await repository.lockValidSettlement(db, [
            ctx.business,
            id,
          ]);
          if (!s.rowCount) fail(409, "QUOTE_EXPIRED_OR_MISSING");
          const row = s.rows[0];
          correlation = row.id;
          if (command.route && command.route !== row.route_id)
            fail(409, "ROUTE_LOCKED");
          await repository.completeSettlement(db, [row.id]);
          i.receipt = {
            invoiceId: id,
            sender: "PONTE simulation",
            recipient: i.supplier,
            originalAmountMinor: i.fundingMinor!,
            asset: "USDG",
            amountMinor: row.expected_minor,
            route: (row.quote as PaymentQuote).routes.find(
              (r) => r.id === row.route_id,
            )!.name,
            execution: {
              routeId: row.route_id,
              costMinor: row.quote.executionCostMinor,
              identifier: `SIM-${row.id}`,
              simulated: true,
            },
            timestamp: new Date().toISOString(),
          };
        }
        if (command.status === "Failed")
          await repository.failSettlement(db, [ctx.business, id]);
        i.status = command.status;
        await repository.saveInvoiceState(db, [
          ctx.business,
          id,
          i.status,
          JSON.stringify(i),
        ]);
        await event(
          db,
          ctx,
          i,
          correlation,
          `invoice.${command.status}`,
          previousState,
        );
        result = await get(db, ctx, id);
      } else if (!resource && method === "PATCH") {
        if (i.status !== "Draft") fail(409, "INVOICE_LOCKED");
        const parsed = input.parse(body);
        if (parsed.due < new Date().toISOString().slice(0, 10))
          fail(422, "INVALID_DUE_DATE");
        Object.assign(i, parsed, {
          amount: Number(parsed.fundingMinor) / 100,
          quote: quote({ fundingMinor: parsed.fundingMinor }),
        });
        await repository.updateDraft(db, [
          ctx.business,
          id,
          i.reference,
          i.fundingMinor,
          JSON.stringify(i),
        ]);
        await event(db, ctx, i, randomUUID(), "invoice.updated", "Draft");
        result = await get(db, ctx, id);
      } else fail(404, "NOT_FOUND");
    } else fail(404, "NOT_FOUND");
    await repository.saveIdempotency(db, [
      ctx.business,
      key,
      fingerprint,
      JSON.stringify(result),
      ctx.user,
    ]);
    return result;
  });
}

/**
 * Phase 3A.2 durable intent-first charge creation (readiness §5.9).
 *
 * Three distinct phases, each its own boundary:
 *
 *   Phase A (one short transaction):
 *     advisory idempotency lock → replay check → invoice lock + validation →
 *     duplicate/recovery lookup → INSERT the durable intent with status
 *     `creating` (provider facts still NULL) → COMMIT. No provider call.
 *
 *   Phase B (outside every transaction and row lock):
 *     `adapter.createCharge` — idempotent on the intent UUID, which IS the
 *     provider-side idempotency key. An ambiguous outcome (timeout/lost
 *     response) persists `creation_unknown` in a tiny follow-up transaction
 *     and never blind-retries: the next request consults
 *     `findChargeByIdempotencyKey` FIRST and only re-creates when the
 *     provider confirms the key is unknown. A definite rejection goes
 *     terminal (`failed`); a retry then needs a NEW idempotency key.
 *
 *   Phase C (one short transaction):
 *     atomic completion (status guard prevents a double-write when a
 *     concurrent recovery wins), the `payment_intent.created` audit event
 *     (D3 — human actor, unchanged invoice state), and the idempotency
 *     response. A failure here leaves the intent `creating` with the
 *     provider charge intact and findable by key — the retry recovers it
 *     without ever creating a second charge.
 */
async function createChargeIntent(
  ctx: Context,
  invoiceId: string,
  body: unknown,
  opts: { key: string; fingerprint: string; hooks?: ChargeCreationTestHooks },
): Promise<unknown> {
  const { key, fingerprint, hooks } = opts;
  z.object({}).strict().parse(body);
  if (paymentsMode() !== "sandbox") fail(409, "CHARGES_DISABLED");
  let adapter: PixProviderAdapter;
  try {
    adapter = resolvePixAdapter();
  } catch (error) {
    if (error instanceof ProviderConfigError)
      fail(503, "PROVIDER_NOT_CONFIGURED");
    throw error;
  }
  const externalReference = `${ctx.business}:${invoiceId}`;

  // ---- Phase A: durable intent-first write, no provider contact ----
  const phaseA = await transaction(async (db) => {
    await repository.lockIdempotencyKey(db, [`${ctx.business}:${key}`]);
    const old = await repository.findIdempotency(db, [ctx.business, key]);
    if (old.rowCount) {
      if (
        old.rows[0].actor_user_id !== ctx.user.toLowerCase() ||
        old.rows[0].fingerprint !== fingerprint
      )
        fail(409, "IDEMPOTENCY_CONFLICT");
      return {
        kind: "replay" as const,
        response: old.rows[0].response as unknown,
      };
    }
    const invoice = await get(db, ctx, invoiceId, true);
    if (invoice.status !== "Pending payment") fail(409, "INVALID_TRANSITION");
    // A duplicate of THIS logical request (same key) finds its own intent —
    // in-flight or already completed — and recovers/adopts it instead of
    // 409-ing or minting a second charge.
    const sameKey = await repository.findIntentByIdempotencyKey(db, [
      ctx.business,
      key,
    ]);
    if (sameKey.rowCount) {
      const intent = sameKey.rows[0];
      if (
        intent.invoice_id !== invoiceId ||
        intent.creation_actor_user_id !== ctx.user.toLowerCase() ||
        intent.creation_request_fingerprint !== fingerprint
      )
        fail(409, "IDEMPOTENCY_CONFLICT");
      return { kind: "recover" as const, intent, invoice };
    }
    const live = await repository.findLivePaymentIntent(db, [
      ctx.business,
      invoiceId,
    ]);
    // One live charge per invoice; the partial unique index (23505) — which
    // includes both creation states since migration 011 — is the race
    // backstop, this pre-check gives the documented 409 code.
    if (live.rowCount) fail(409, "LIVE_INTENT_EXISTS");
    const intentId = randomUUID();
    let plannedExpiresAt: Date;
    try {
      if (hooks?.beforeIntentInsert) await hooks.beforeIntentInsert();
      const inserted = await repository.insertCreatingPaymentIntent(db, [
        intentId,
        ctx.business,
        invoiceId,
        adapter.id,
        externalReference,
        invoice.fundingMinor,
        key,
        ctx.user,
        fingerprint,
      ]);
      plannedExpiresAt = inserted.rows[0].planned_expires_at as Date;
    } catch (error) {
      if ((error as { code?: string }).code === "23505")
        fail(409, "LIVE_INTENT_EXISTS");
      throw error;
    }
    return { kind: "created" as const, intentId, invoice, plannedExpiresAt };
  });

  if (phaseA.kind === "replay") return phaseA.response;
  if (phaseA.kind === "recover" && phaseA.intent.provider_payment_id) {
    // Phase C committed earlier but its idempotency row was lost with a
    // failed tail: adopt the durable provider facts and store the replay.
    const response = chargeResponseFromRow(phaseA.intent);
    await transaction((db) =>
      repository.saveIdempotencyOnce(db, [
        ctx.business,
        key,
        fingerprint,
        JSON.stringify(response),
        ctx.user,
      ]),
    );
    return response;
  }
  if (phaseA.kind === "recover" && phaseA.intent.status === "failed")
    // Definite prior rejection replayed for the same logical request; a
    // fresh attempt requires a new idempotency key.
    fail(502, "PROVIDER_REJECTED");

  const intentId =
    phaseA.kind === "recover" ? phaseA.intent.id : phaseA.intentId;
  const invoice = phaseA.invoice;
  // The intended expiry is the DURABLE planned value persisted by Phase A
  // (`planned_expires_at`, migration 014 — clock_timestamp() at the actual
  // INSERT, never the transaction-start `now()` of `created_at` and never
  // Date.now() at retry time): every retry of the same logical charge
  // sends byte-identical creation parameters (same intent UUID idempotency
  // key, same expiresAt, same amount and external reference). Rows created
  // before 014 fall back to the historical created_at + 30 min formula.
  const plannedSource =
    phaseA.kind === "recover"
      ? (phaseA.intent.planned_expires_at ?? phaseA.intent.created_at)
      : phaseA.plannedExpiresAt;
  const plannedExpiry = new Date(
    new Date(plannedSource).getTime() +
      (phaseA.kind === "recover" && !phaseA.intent.planned_expires_at
        ? 30 * 60000
        : 0),
  ).toISOString();

  // ---- Phase B: the provider call — outside every transaction/lock ----
  let providerResult: CreateChargeResult | null = null;
  let reconciled: AuthoritativeCharge | null = null;
  if (phaseA.kind === "recover") {
    // Never blindly retry an uncertain attempt: consult the provider with
    // the stable idempotency key first (§5.9 phase B failure handling).
    try {
      reconciled = await adapter.findChargeByIdempotencyKey(intentId);
    } catch (error) {
      if (error instanceof ChargeNotFoundError) {
        // Provider confirms the key is unknown — safe to (re-)create below
        // with the SAME idempotency key.
      } else if (error instanceof ProviderUnavailableError) {
        // Cannot consult: keep the uncertain state untouched and retryable.
        fail(503, "PROVIDER_UNAVAILABLE");
      } else throw error;
    }
  }
  if (!reconciled) {
    try {
      providerResult = await adapter.createCharge({
        intentId,
        businessId: ctx.business,
        invoiceId,
        amountMinor: invoice.fundingMinor!,
        externalReference,
        expiresAt: plannedExpiry,
      });
    } catch (error) {
      if (error instanceof ProviderUnavailableError) {
        // Ambiguous outcome (timeout/lost response): persist the explicit
        // uncertain state; the next request reconciles by key first.
        await transaction((db) =>
          repository.markIntentCreationUnknown(db, [intentId]),
        );
        fail(503, "PROVIDER_UNAVAILABLE");
      }
      if (error instanceof ProviderRejectedError) {
        // Definite refusal — the outcome is known; no ambiguity remains.
        await transaction((db) =>
          repository.markIntentCreationFailed(db, [intentId]),
        );
        fail(502, "PROVIDER_REJECTED");
      }
      throw error;
    }
  }

  // ---- Phase C: short persistence transaction ----
  const providerPaymentId = providerResult
    ? providerResult.providerPaymentId
    : reconciled!.providerPaymentId;
  const qrPayload = providerResult
    ? providerResult.qrPayload
    : reconciled!.qrPayload;
  const providerExpiresAt = providerResult
    ? (providerResult.providerExpiresAt ?? plannedExpiry)
    : reconciled!.providerExpiresAt;
  const providerStatus = providerResult ? null : reconciled!.providerStatus;

  return transaction(async (db) => {
    if (hooks?.beforePhaseC) await hooks.beforePhaseC();
    const completed = await repository.completePaymentIntentCreation(db, [
      intentId,
      providerPaymentId,
      qrPayload,
      providerExpiresAt,
      providerStatus,
    ]);
    let rows = await repository.findPaymentIntentById(db, [intentId]);
    let row: IntentRow | null = rows.rowCount
      ? (rows.rows[0] as IntentRow)
      : null;
    if (row === null || row.provider_payment_id === null)
      fail(500, "CHARGE_CREATION_STATE_INVALID");
    if (completed.rowCount) {
      // Audit event for the charge request (D3): a human operator asked for
      // it, so the actor is the session user — never a fabricated provider
      // identity. The invoice is re-read under lock so previous/new state
      // mirror the CURRENT unchanged invoice status (snapshot-consistency
      // CHECK); the charge never moves invoice state itself.
      const current = await get(db, ctx, invoiceId, true);
      await repository.appendEvent(db, [
        randomUUID(),
        ctx.business,
        invoiceId,
        ctx.user,
        intentId,
        "payment_intent.created",
        JSON.stringify({
          status: current.status,
          provider: adapter.id,
          providerPaymentId,
          amountMinor: current.fundingMinor,
          expiresAt: providerExpiresAt,
        }),
        current.status,
        current.status,
      ]);
    }
    // Recovery may re-read an ALREADY-AUTHORITATIVE charge (paid,
    // refunded, disputed — whatever the provider knows NOW). Persist
    // Phase C first (above), then apply the observation through the
    // SAME pipeline the webhook uses — correlation (D5) →
    // applyAuthoritativeObservation = D6 adjustment sync FIRST (refund/
    // dispute rows + provider-attributed mirrors, deterministic recovery
    // observation identity, invoice lock) → classification/funding
    // switch (funds-available, D4/D6 guards). No path can fund without
    // the adjustment ledger the routing guard reads. A correlation
    // conflict goes sticky reconciliation — never a silent fund on
    // mismatching facts. The identity check compares the authoritative
    // re-read against the intent's PERSISTED provider_payment_id (the
    // value this or a concurrent completion actually stored), so an
    // adapter echoing a different charge identity fails closed even when
    // a concurrent winner completed the row first.
    if (reconciled) {
      if (
        !chargeMatchesIntent(
          row as IntentRow,
          reconciled,
          (row as IntentRow).provider_payment_id!,
        )
      ) {
        await repository.updatePaymentIntentStatus(db, [
          intentId,
          "reconciliation_required",
          reconciled.providerStatus,
          (row as IntentRow).paid_at,
        ]);
      } else {
        await applyAuthoritativeObservation(db, {
          provider: adapter.id,
          providerPaymentId: (row as IntentRow).provider_payment_id!,
          intent: row as IntentRow,
          charge: reconciled,
          observation: {
            source: "intent_recovery",
            observationId: recoveryObservationId(intentId, reconciled),
          },
        });
      }
      // Re-read so the stored response reflects the applied status.
      rows = await repository.findPaymentIntentById(db, [intentId]);
      row = rows.rowCount ? (rows.rows[0] as IntentRow) : null;
      if (row === null || row.provider_payment_id === null)
        fail(500, "CHARGE_CREATION_STATE_INVALID");
    }
    const response = chargeResponseFromRow(row as IntentRow);
    // Race-tolerant: a concurrent recovery may have stored the equivalent
    // response already — same key, same charge.
    await repository.saveIdempotencyOnce(db, [
      ctx.business,
      key,
      fingerprint,
      JSON.stringify(response),
      ctx.user,
    ]);
    return response;
  });
}

/**
 * `SELECT *` shape of one payment_intents row (creation flow). Structurally
 * satisfies the webhook's `PaymentIntentRow`, so Phase C recovery can feed
 * the shared correlation/classification logic the exact same row shape.
 */
interface IntentRow {
  id: string;
  business_id: string;
  invoice_id: string;
  provider: string;
  provider_payment_id: string | null;
  external_reference: string;
  amount_minor: string;
  qr_payload: string | null;
  provider_status: string | null;
  provider_expires_at: Date | string | null;
  planned_expires_at: Date | string | null;
  created_at: Date | string;
  paid_at: Date | string | null;
  status: string;
}

/** The §5.2 charge response, built from persisted facts only. */
function chargeResponseFromRow(row: IntentRow) {
  return {
    id: row.id,
    provider: row.provider,
    providerPaymentId: row.provider_payment_id,
    status: row.status,
    qrPayload: row.qr_payload,
    expiresAt: row.provider_expires_at
      ? new Date(row.provider_expires_at).toISOString()
      : null,
  };
}
