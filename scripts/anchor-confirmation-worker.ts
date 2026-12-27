import { resolveEvidenceChainReader } from "../src/server/evidence/chain-reader-runtime";
import { resolveTrustedReaderConfig } from "../src/server/evidence/trusted-reader-config";
import { listSubmittedOutboxIds } from "../src/server/evidence/anchor-confirmation";
import {
  AnchorConfirmationError,
  resolveAnchorConfirmationStore,
} from "../src/server/evidence/confirmation-store";
import type { AnchorConfirmationStore } from "../src/server/evidence/confirmation-store";

type TrustedReader = NonNullable<ReturnType<typeof resolveEvidenceChainReader>>;

type ConfirmationPass = (input: {
  readonly reader: TrustedReader;
  readonly store: AnchorConfirmationStore;
  readonly enumerateSubmitted: typeof listSubmittedOutboxIds;
}) => Promise<void>;

/**
 * Intentionally absent in PR-E2. PR-E3 must close independent manifest
 * review and trusted-authorization success-path gates before a pass can
 * enumerate rows, read chain state, or confirm rows. No env flag can open it.
 */
function resolveApprovedConfirmationPass(): ConfirmationPass | null {
  return null;
}

function refuse(reason: string, exitCode = 1): number {
  process.stdout.write(
    `${JSON.stringify({ event: "confirmation_worker_refused", reason })}\n`,
  );
  return exitCode;
}

async function main(args: string[]): Promise<number> {
  if (args.length !== 0) return refuse("USAGE_NO_ARGUMENTS", 2);

  const trustedConfig = resolveTrustedReaderConfig();
  if (!trustedConfig.ok) return refuse(trustedConfig.failure);

  // Reader construction validates the committed config without issuing RPC.
  const reader = resolveEvidenceChainReader();
  if (!reader) return refuse("TRUSTED_READER_UNAVAILABLE");

  let store: AnchorConfirmationStore | null = null;
  try {
    // Mandatory principal-pinned confirmer URL, never DATABASE_URL.
    // This is a read-only current_user assertion.
    store = resolveAnchorConfirmationStore();
    await store.assertIdentity();

    const pass = resolveApprovedConfirmationPass();
    if (!pass) {
      return refuse("PR_E3_REVIEW_AND_SUCCESS_PATH_GATES_PENDING");
    }

    await pass({
      reader,
      store,
      enumerateSubmitted: listSubmittedOutboxIds,
    });
    process.stdout.write(
      `${JSON.stringify({ event: "confirmation_worker_completed" })}\n`,
    );
    return 0;
  } catch (error) {
    return refuse(
      error instanceof AnchorConfirmationError
        ? error.code
        : "CONFIRMATION_WORKER_UNAVAILABLE",
    );
  } finally {
    await store?.close().catch(() => {});
  }
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch(() => {
    process.exitCode = refuse("CONFIRMATION_WORKER_UNAVAILABLE");
  });
