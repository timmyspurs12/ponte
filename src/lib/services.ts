import type {
  Invoice,
  InvoiceInput,
  InvoiceService,
  BusinessActivityEvent,
  InvoiceEvidenceStatus,
  PaymentsMode,
  Status,
  WorkspaceAuthentication,
} from "./models";
import { majorToMinor } from "./quotes";

export class ApiRequestError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
  ) {
    super(code);
  }
}

// Identifies only rejections for which the corresponding journal was released.
export class RejectedPaymentOperationError extends ApiRequestError {}

async function api<T>(
  path: string,
  body?: unknown,
  method = "POST",
  resource = "invoices",
  signal?: AbortSignal,
  operation?: { key: string; scope: string },
): Promise<T> {
  const response = await fetch(`/api/v1/${resource}${path}`, {
    method: body === undefined ? "GET" : method,
    headers:
      body === undefined
        ? {}
        : {
            "Content-Type": "application/json",
            "Idempotency-Key": operation?.key ?? crypto.randomUUID(),
            ...(operation
              ? { "X-Ponte-Operation-Scope": operation.scope }
              : {}),
          },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
    signal,
  });
  const result = await response.json();
  if (!response.ok)
    throw new ApiRequestError(
      result.error?.code ?? "REQUEST_FAILED",
      response.status,
    );
  return result.data;
}

export async function workspaceAuthentication(): Promise<WorkspaceAuthentication> {
  const response = await fetch("/api/auth/context", {
    cache: "no-store",
    credentials: "same-origin",
  });
  const result = await response.json();
  if (!response.ok) {
    // This UI-only status endpoint keeps the correct 403 semantics while
    // returning a safe account label for the access-denied presentation.
    if (
      response.status === 403 &&
      result.data?.authenticated === true &&
      result.data?.access === null
    )
      return result.data as WorkspaceAuthentication;
    throw new ApiRequestError(
      result.error?.code ?? "REQUEST_FAILED",
      response.status,
    );
  }
  return result.data;
}

// Only these API codes are emitted by request parsing or transactional
// validation before the corresponding write. An unknown code is not safe just
// because a proxy or future API version gives it a familiar 4xx status.
function isVerifiedValidationRejection(error: unknown): boolean {
  if (!(error instanceof ApiRequestError)) return false;
  return (
    (error.status === 400 && error.code === "INVALID_JSON") ||
    (error.status === 413 && error.code === "BODY_TOO_LARGE") ||
    (error.status === 415 && error.code === "UNSUPPORTED_MEDIA_TYPE") ||
    (error.status === 422 &&
      [
        "VALIDATION_ERROR",
        "INVALID_DUE_DATE",
        "QUOTE_AND_ROUTE_REQUIRED",
      ].includes(error.code))
  );
}

// A tab-scoped journal survives reload without making browser storage an
// authorization source. The server checks the opaque scope on every POST.
// Transition entries store only operation metadata. A pending invoice creation
// also retains its submitted form in this tab until its outcome is known; never
// store credentials. The browser is not an authorization source.
type PaymentOperation = {
  version: 1;
  scope: string;
  invoiceId: string;
  status: Status;
  route?: string;
  key: string;
  quoteKey: string;
  quoteId?: string;
};
type InvoiceCreation = {
  version: 1;
  scope: string;
  body: string;
  key: string;
  transitionKey: string;
  invoiceId?: string;
};
const JOURNAL_PREFIX = "ponte-payment-operation-v1:";
const CREATE_PREFIX = "ponte-invoice-creation-v1:";
const inflight = new Map<string, Promise<Invoice>>();

function readCreation(scope: string): InvoiceCreation | null {
  const raw = sessionStorage.getItem(CREATE_PREFIX + scope);
  if (raw === null) return null;
  const op = JSON.parse(raw) as InvoiceCreation;
  if (
    !op ||
    op.version !== 1 ||
    op.scope !== scope ||
    typeof op.body !== "string" ||
    op.body.length > 16384 ||
    !/^[0-9a-f-]{36}$/i.test(op.key) ||
    !/^[0-9a-f-]{36}$/i.test(op.transitionKey) ||
    (op.invoiceId !== undefined && !/^[0-9a-f-]{36}$/i.test(op.invoiceId))
  )
    throw new Error("INVALID_PAYMENT_JOURNAL");
  return op;
}

function executeCreation(op: InvoiceCreation): Promise<Invoice> {
  const storageKey = CREATE_PREFIX + op.scope;
  const current = inflight.get(storageKey);
  if (current) return current;
  const run = (async () => {
    try {
      if (!op.invoiceId) {
        const invoice = await api<Invoice>(
          "",
          JSON.parse(op.body),
          "POST",
          "invoices",
          undefined,
          { key: op.key, scope: op.scope },
        );
        op.invoiceId = invoice.id;
        sessionStorage.setItem(storageKey, JSON.stringify(op));
      }
      const result = await api<Invoice>(
        `/${op.invoiceId}/transitions`,
        { status: "Pending payment" },
        "POST",
        "invoices",
        undefined,
        { key: op.transitionKey, scope: op.scope },
      );
      sessionStorage.removeItem(storageKey);
      return result;
    } catch (error) {
      // The creation transaction checks replay first and rolls back on a
      // unique violation. Do not apply this to the later Pending transition.
      if (
        error instanceof ApiRequestError &&
        !op.invoiceId &&
        error.status === 409 &&
        error.code === "DUPLICATE_REFERENCE"
      ) {
        sessionStorage.removeItem(storageKey);
        throw new RejectedPaymentOperationError(error.code, error.status);
      }
      if (isVerifiedValidationRejection(error))
        sessionStorage.removeItem(storageKey);
      throw error;
    }
  })();
  inflight.set(storageKey, run);
  void run
    .finally(() => {
      if (inflight.get(storageKey) === run) inflight.delete(storageKey);
    })
    .catch(() => {});
  return run;
}

function journalKey(scope: string, id: string): string {
  return `${JOURNAL_PREFIX}${scope}:${id}`;
}

function readOperation(key: string): PaymentOperation | null {
  const raw = sessionStorage.getItem(key);
  if (raw === null) return null;
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object")
    throw new Error("INVALID_PAYMENT_JOURNAL");
  const op = value as PaymentOperation;
  if (
    op.version !== 1 ||
    !/^[a-f0-9]{64}$/.test(op.scope) ||
    !/^[0-9a-f-]{36}$/i.test(op.invoiceId) ||
    !["Pending payment", "Funded", "Routing", "Settled", "Failed"].includes(
      op.status,
    ) ||
    (op.route !== undefined &&
      !["direct", "split", "multi"].includes(op.route)) ||
    !/^[0-9a-f-]{36}$/i.test(op.key) ||
    !/^[0-9a-f-]{36}$/i.test(op.quoteKey) ||
    (op.quoteId !== undefined && !/^[0-9a-f-]{36}$/i.test(op.quoteId)) ||
    journalKey(op.scope, op.invoiceId) !== key
  )
    throw new Error("INVALID_PAYMENT_JOURNAL");
  return op;
}

async function operationScope(): Promise<string> {
  const context = await workspaceAuthentication();
  const scope = context.access?.paymentOperationScope;
  if (
    !context.access ||
    context.access.readOnly ||
    !scope ||
    !/^[a-f0-9]{64}$/.test(scope)
  )
    throw new Error("PAYMENT_CONTEXT_UNAVAILABLE");
  return scope;
}

function executeOperation(op: PaymentOperation): Promise<Invoice> {
  const storageKey = journalKey(op.scope, op.invoiceId);
  const current = inflight.get(storageKey);
  if (current) return current;
  const run = (async () => {
    try {
      if (op.status === "Routing" && !op.quoteId) {
        const quote = await api<{ id: string }>(
          `/${op.invoiceId}/quotes`,
          {},
          "POST",
          "invoices",
          undefined,
          {
            key: op.quoteKey,
            scope: op.scope,
          },
        );
        op.quoteId = quote.id;
        sessionStorage.setItem(storageKey, JSON.stringify(op));
      }
      const result = await api<Invoice>(
        `/${op.invoiceId}/transitions`,
        {
          status: op.status,
          ...(op.route ? { route: op.route } : {}),
          ...(op.quoteId ? { quoteId: op.quoteId } : {}),
        },
        "POST",
        "invoices",
        undefined,
        { key: op.key, scope: op.scope },
      );
      sessionStorage.removeItem(storageKey);
      return result;
    } catch (error) {
      // Routing rechecks the idempotency key and locks/revalidates the quote
      // before any evidence or settlement write. Only this Routing response
      // releases both the transition and the stale quote keys.
      if (
        error instanceof ApiRequestError &&
        op.status === "Routing" &&
        op.quoteId !== undefined &&
        error.status === 409 &&
        error.code === "QUOTE_EXPIRED_OR_MISSING"
      ) {
        sessionStorage.removeItem(storageKey);
        throw new RejectedPaymentOperationError(error.code, error.status);
      }
      // Keep the existing handling of validation/transport rejections. All
      // other outcomes, including conflicts and 5xx, retain their keys.
      if (isVerifiedValidationRejection(error))
        sessionStorage.removeItem(storageKey);
      throw error;
    }
  })();
  inflight.set(storageKey, run);
  void run
    .finally(() => {
      if (inflight.get(storageKey) === run) inflight.delete(storageKey);
    })
    .catch(() => {});
  return run;
}

async function recoverOperations(scope: string): Promise<void> {
  const creation = readCreation(scope);
  if (creation) await executeCreation(creation);
  const prefix = `${JOURNAL_PREFIX}${scope}:`;
  const keys = Array.from({ length: sessionStorage.length }, (_, n) =>
    sessionStorage.key(n),
  ).filter((key): key is string => key !== null && key.startsWith(prefix));
  for (const key of keys) {
    const operation = readOperation(key);
    if (operation) await executeOperation(operation);
  }
}

export const invoiceService: InvoiceService = {
  activity() {
    return api<BusinessActivityEvent[]>(
      "?limit=3",
      undefined,
      "GET",
      "activity",
    );
  },
  async list() {
    // Replay pending actions before reading state: after a lost response the
    // server may already have advanced beyond the button that initiated it.
    const hasPending = Array.from({ length: sessionStorage.length }, (_, n) =>
      sessionStorage.key(n),
    ).some(
      (key) =>
        key?.startsWith(JOURNAL_PREFIX) || key?.startsWith(CREATE_PREFIX),
    );
    if (hasPending) {
      const context = await workspaceAuthentication();
      if (
        context.access &&
        !context.access.readOnly &&
        context.access.paymentOperationScope
      )
        await recoverOperations(context.access.paymentOperationScope);
    }
    const invoices: Invoice[] = [];
    for (let offset = 0; offset <= 100000; offset += 100) {
      const page = await api<Invoice[]>(`?limit=100&offset=${offset}`);
      invoices.push(...page);
      if (page.length < 100) break;
    }
    return invoices;
  },
  async create(input: InvoiceInput) {
    const scope = await operationScope();
    const { amount, ...fields } = input;
    const body = JSON.stringify({
      ...fields,
      fundingMinor: majorToMinor(amount),
    });
    const existing = readCreation(scope);
    if (existing && existing.body !== body)
      throw new Error("PAYMENT_OPERATION_PENDING");
    const op = existing ?? {
      version: 1 as const,
      scope,
      body,
      key: crypto.randomUUID(),
      transitionKey: crypto.randomUUID(),
    };
    if (!existing)
      sessionStorage.setItem(CREATE_PREFIX + scope, JSON.stringify(op));
    return executeCreation(op);
  },
  async transition(id: string, status: Status, route?: string) {
    const scope = await operationScope();
    const key = journalKey(scope, id);
    const existing = readOperation(key);
    if (existing && (existing.status !== status || existing.route !== route))
      throw new Error("PAYMENT_OPERATION_PENDING");
    const op = existing ?? {
      version: 1 as const,
      scope,
      invoiceId: id,
      status,
      route,
      key: crypto.randomUUID(),
      quoteKey: crypto.randomUUID(),
    };
    if (!existing) sessionStorage.setItem(key, JSON.stringify(op));
    return executeOperation(op);
  },
  evidence(id: string, signal?: AbortSignal) {
    return api<InvoiceEvidenceStatus>(
      `/${id}/evidence`,
      undefined,
      "GET",
      "invoices",
      signal,
    );
  },
  paymentsMode() {
    return api<{ mode: PaymentsMode }>("/mode", undefined, "GET", "payments");
  },
};
