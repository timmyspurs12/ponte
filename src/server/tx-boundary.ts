/**
 * Phase 3A.2 transaction-boundary audit seam (readiness §5.9).
 *
 * Every database transaction opened by the server wraps its work in
 * `runInDbTransaction`, which records the transaction depth in an
 * AsyncLocalStorage scope. The provider adapters (`fake`, and any future
 * adapter) assert on entry to every external-call method that THEIR async
 * scope is not inside a transaction — so a regression that moves
 * `createCharge` / `fetchCharge` back inside a transaction fails
 * immediately and loudly in tests (`TX_BOUNDARY_VIOLATION`), instead of
 * silently holding row locks across a network round-trip.
 *
 * Async scoping is deliberate: a concurrent unrelated request may legitimately
 * hold its own transaction while this scope calls the provider, and that must
 * NOT be reported as a violation. Only a call made from within the same
 * transaction's work function trips the assertion.
 *
 * This module deliberately knows nothing about pg or providers: it is an
 * async scope plus an assertion, importable from both sides without a cycle.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const transactionDepth = new AsyncLocalStorage<number>();

/** Run `work` with transaction depth +1 for its entire async scope. */
export function runInDbTransaction<T>(work: () => Promise<T>): Promise<T> {
  return transactionDepth.run((transactionDepth.getStore() ?? 0) + 1, work);
}

/** Transaction depth of the CURRENT async scope (0 outside any transaction). */
export function openDbTransactionDepth(): number {
  return transactionDepth.getStore() ?? 0;
}

/**
 * Fail closed when an external provider call would run from inside a
 * database transaction. `operation` names the call for the error message.
 */
export function assertOutsideDbTransaction(operation: string): void {
  const depth = transactionDepth.getStore() ?? 0;
  if (depth > 0)
    throw new Error(
      `TX_BOUNDARY_VIOLATION: ${operation} executed while ${depth} database transaction(s) were open in this scope`,
    );
}
