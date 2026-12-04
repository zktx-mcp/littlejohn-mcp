import { deepFreezeValue, type CanonicalClock } from "../core/index.js";
import type { ReceivedWalletTransaction, TransactionReceiptAdmissionPort, WalletReceiptReservation } from "../receipt-activity/admission.js";
import { walletTransactionResponseSchema, type WalletTransactionAttempt, type WalletRequestResponse } from "../wallet/request-contract.js";
import type { ReviewedRequestReference } from "./request-reference.js";
import type { ExchangeWalletOutcome } from "./response-contract.js";

export interface ExchangeResponse {
  readonly result: Promise<ExchangeWalletOutcome>;
  readonly settled: Promise<void>;
  close(): void;
}

// The continuation owns the original comparison reference and receipt reservation.
// Neither a hash nor the eventual SDK settlement authorizes another transaction.
export const observeExchangeResponse = (
  attempt: WalletTransactionAttempt,
  referenceInput: ReviewedRequestReference,
  reservationInput: WalletReceiptReservation,
  expiresAt: string,
  clock: CanonicalClock,
  receipts: TransactionReceiptAdmissionPort,
  signal: AbortSignal,
): ExchangeResponse => {
  let reference: ReviewedRequestReference | undefined = referenceInput;
  let reservation: WalletReceiptReservation | undefined = reservationInput;
  let waiting = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let knownHash: Extract<ExchangeWalletOutcome, { status: "hash_returned" }> | undefined;
  let resolve!: (value: ExchangeWalletOutcome) => void;
  const result = new Promise<ExchangeWalletOutcome>(done => { resolve = done; });
  const retireWait = (): void => {
    clearTimeout(timer);
    signal.removeEventListener("abort", stopWaiting);
  };
  const endWait = (outcome: ExchangeWalletOutcome): void => {
    if (!waiting) return;
    waiting = false;
    retireWait();
    resolve(deepFreezeValue(outcome));
  };
  const stopWaiting = (): void => endWait(knownHash ?? {status: "delivery_unknown"});
  const release = (): void => {
    reference = undefined;
    if (reservation !== undefined) {
      const retained = reservation;
      reservation = undefined;
      receipts.releaseWalletTransaction(retained);
    }
  };

  const admit = (value: WalletRequestResponse) => walletTransactionResponseSchema.parse(value).status;
  const response = attempt.response.then(admitResponse => {
    const status = admit(admitResponse);
    if (status !== "hash_returned" && waiting && !knownHash) {
      let expired = false;
      try { expired = clock.now() >= expiresAt; }
      catch { /* A clock failure cannot erase an admitted refusal or settlement. */ }
      endWait({status: expired ? "delivery_unknown" : status});
    }
    return status;
  }).catch(() => { stopWaiting(); return undefined; });

  const hashWork = attempt.firstHash.then(async hash => {
    if (hash === null || !reservation || !reference) return;
    if (hash.walletHashReceivedAt !== null && hash.walletHashReceivedAt >= expiresAt) {
      endWait({status: "delivery_unknown"});
    }
    knownHash = {status: "hash_returned", transactionHash: hash.transactionHash, recording: "failed", lookup: "not_started"};
    let recorded: ReceivedWalletTransaction;
    try {
      recorded = receipts.recordWalletTransaction(reservation, {
        transactionHash: hash.transactionHash, reference, receivedAt: hash.walletHashReceivedAt,
      });
    } catch {
      endWait(knownHash);
      return;
    }
    release();
    if (!waiting) return;
    retireWait();
    knownHash = {...knownHash, recording: "recorded", lookup: "failed"};
    try {
      await receipts.inspectWalletTransaction(recorded, signal);
      endWait({...knownHash, lookup: "completed"});
    } catch { endWait(knownHash); }
  });

  const settlement = attempt.settlement.then(admit).catch(() => undefined);
  const settled = Promise.all([response, settlement, hashWork]).then(([first, last]) => {
    if (!reservation || knownHash || !first || !last) return;
    const original = attempt.originalOutcomes();
    const statuses = [first, last, original.response, original.settlement];
    if (statuses.includes("hash_returned")) return;
    if (statuses.includes("not_sent") || statuses.includes("wallet_rejected") ||
        (original.response === "delivery_unknown" && original.settlement === "delivery_unknown")) {
      receipts.finishWithoutHash(reservation);
    }
  }).finally(release);

  signal.addEventListener("abort", stopWaiting, {once: true});
  if (signal.aborted) stopWaiting();
  else {
    try {
      const remaining = Date.parse(expiresAt) - Date.parse(clock.now());
      timer = setTimeout(stopWaiting, Math.max(0, remaining));
      timer.unref();
    } catch {
      // Let already delivered facts run first; all receipt subscriptions remain live.
      queueMicrotask(() => { if (!knownHash) stopWaiting(); });
    }
  }
  return Object.freeze({result, settled, close: stopWaiting});
};
