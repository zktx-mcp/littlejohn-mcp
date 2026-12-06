import {admitDynamicFeeTransactionRequest, dynamicFeeRequestCommitment} from "../evm/transaction-request.js";
import {canonicalSha256, canonicalJsonStringify, captureCanonicalJson, deepFreezeValue, operationIdSchema, utcTimestampSchema, utf8ByteLength, type CanonicalClock, type CanonicalJson} from "../core/index.js";
import { exchangeReviewSchema, type ReadyExchangeReview } from "../review/contracts.js";
import { RequestReviewError } from "../review/request-errors.js";
import { exchangeLimits } from "../review/limits.js";
import { requestReviewLimits } from "../review/request-limits.js";
import type { ConsumedRequest, RequestReviewMaterial, RequestReviewMaterialStore, RequestReviewReservation, PreparedRequestMaterial } from "../review/material-port.js";
import { signingApplicationContracts } from "../review/signing-application-contracts.js";
import { signingDirectDecisionSchema, signingResponseContext, signingReviewSchema, type SigningReview } from "../review/signing-contracts.js";
import { createReviewedRequestReference } from "../review/request-reference.js";
import { exchangeApplicationContracts } from "../review/application-contracts.js";
import { createPresentationSnapshot } from "./presentation-snapshot-server.js";
import type { ReviewPresentationSource } from "./presentation-snapshot.js";

interface Slot {
  readonly token: object;
  readonly createdAt: string;
  expiresAt: string;
  material?: RequestReviewMaterial;
  presentationInput?: CanonicalJson;
  prepared?: Readonly<{token: PreparedRequestMaterial; request: ConsumedRequest}>;
}

export const createRequestReviewMaterialStore = (clock: CanonicalClock): RequestReviewMaterialStore & ReviewPresentationSource => {
  const slots = new Map<string, Slot>();
  const reservations = new WeakMap<object, { id: string; token: object }>();
  const preparedSlots = new WeakMap<PreparedRequestMaterial, Readonly<{id: string; slot: Slot}>>();
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduled: string | undefined;
  const clearSlot = (slot: Slot): void => {
    if (slot.prepared !== undefined) preparedSlots.delete(slot.prepared.token);
    delete slot.prepared;
    delete slot.material;
    delete slot.presentationInput;
  };
  const close = (): void => {
    closed = true;
    for (const slot of slots.values()) clearSlot(slot);
    slots.clear();
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    scheduled = undefined;
  };
  const encoded = (value: unknown) => canonicalJsonStringify(captureCanonicalJson(value));
  const expire = (now: string): void => {
    for (const [id, slot] of slots) if (slot.expiresAt <= now) { clearSlot(slot); slots.delete(id); }
  };
  const arm = (): void => {
    const next = [...slots.values()].map(({ expiresAt }) => expiresAt).sort()[0];
    if (next === scheduled) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    scheduled = next;
    if (next === undefined || closed) return;
    const delay = Date.parse(next) - Date.parse(clock.now());
    timer = setTimeout(() => {
      timer = undefined;
      scheduled = undefined;
      try { expire(clock.now()); arm(); }
      catch { close(); }
    }, Math.max(0, delay));
    timer.unref();
  };
  const assertOpen = (): void => {
    if (closed) throw new RequestReviewError("runtime_state_unavailable");
  };
  const admitOpen = (): string => {
    assertOpen();
    let now = clock.now();
    // The scheduled deadline is the earliest live one, or an earlier one left by a discard.
    // Rearming can reach the next deadline before this operation is admitted.
    while (scheduled !== undefined && scheduled <= now) {
      expire(now);
      arm();
      now = clock.now();
    }
    return now;
  };
  const admitUnpreparedSlot = (id: string, slot: Slot, expectedMaterial: RequestReviewMaterial | undefined): string => {
    // Expiration clears the material, so identify the caller's slot before sweeping.
    const matches = slots.get(id) === slot && slot.material === expectedMaterial && slot.prepared === undefined;
    const now = admitOpen();
    if (!matches) throw new RequestReviewError("review_unavailable");
    if (slot.expiresAt <= now) throw new RequestReviewError("review_expired");
    return now;
  };
  const captureReview = (input: ReadyExchangeReview): ReadyExchangeReview => {
    const review = exchangeReviewSchema.parse(captureCanonicalJson(input));
    if (review.state !== "ready_for_wallet_review") throw new TypeError("Private material requires an executable Review.");
    return deepFreezeValue(review);
  };
  // Both direct discard and card commit admit the exact, unprepared slot.
  // Card finalization runs in the same synchronous turn, only after SQLite commits.
  const unpreparedCleanup = (id: string, material: RequestReviewMaterial): (() => void) | undefined => {
    const slot = slots.get(id);
    if (slot?.material !== material || slot.prepared !== undefined) return undefined;
    return () => {
      if (slot.material !== material) return;
      clearSlot(slot);
      slots.delete(id);
      // A timer for a removed earliest slot can wake early and re-arm itself.
      if (slots.size === 0) {
        clearTimeout(timer);
        timer = undefined;
        scheduled = undefined;
      }
    };
  };
  return Object.freeze({
    reserve(operationId: string, createdAtInput: string, expiresAtInput: string): RequestReviewReservation {
      const now = admitOpen();
      const id = operationIdSchema.parse(operationId);
      const createdAt = utcTimestampSchema.parse(createdAtInput);
      const expiresAt = utcTimestampSchema.parse(expiresAtInput);
      if (createdAt > now || expiresAt <= now || expiresAt <= createdAt ||
          Date.parse(expiresAt) - Date.parse(createdAt) > requestReviewLimits.reviewLifetimeMilliseconds) {
        throw new RequestReviewError("review_expired");
      }
      if (slots.has(id)) throw new RequestReviewError("state_conflict");
      if (slots.size >= requestReviewLimits.liveReviews) throw new RequestReviewError("review_capacity_exceeded");
      const token = Object.freeze({});
      const reservation = Object.freeze({}) as RequestReviewReservation;
      reservations.set(reservation, { id, token });
      slots.set(id, { token, createdAt, expiresAt });
      arm();
      return reservation;
    },
    publish(reservation: RequestReviewReservation, input: RequestReviewMaterial): void {
      assertOpen();
      const entry = reservations.get(reservation);
      const slot = entry === undefined ? undefined : slots.get(entry.id);
      if (entry === undefined || slot === undefined || slot.token !== entry.token) {
        throw new RequestReviewError("review_unavailable");
      }
      admitUnpreparedSlot(entry.id, slot, undefined);
      let material: RequestReviewMaterial;
      if (input.kind === "transaction") {
        const review = captureReview(input.review);
        const command = exchangeApplicationContracts.start.parseInput(input.command);
        exchangeApplicationContracts.start.parsePublicSuccess(command, review);
        const request = admitDynamicFeeTransactionRequest(input.request);
        if (dynamicFeeRequestCommitment(request) !== review.observation.data.walletRequestCommitment ||
            utf8ByteLength(encoded(request)) > exchangeLimits.privateRequestUtf8Bytes) {
          throw new TypeError("Private transaction material differs from its Review.");
        }
        material = deepFreezeValue({ kind: "transaction", review, request, command });
      } else {
        const review = signingReviewSchema.parse(captureCanonicalJson(input.review));
        signingDirectDecisionSchema.parse({ review, initiatedBy: "mcp_app" });
        const command = signingApplicationContracts.start.parseInput(input.command);
        signingApplicationContracts.start.parsePublicSuccess(command, review);
        material = deepFreezeValue({ kind: "signing", review, command });
      }
      const data = material.kind === "transaction" ? material.review.observation.data : material.review;
      if (data.operationId !== entry.id || data.createdAt !== slot.createdAt || data.actionExpiresAt > slot.expiresAt) {
        throw new TypeError("Private material does not match its exact Review reservation.");
      }
      const presentationInput = captureCanonicalJson(material.command);
      const now = admitUnpreparedSlot(entry.id, slot, undefined);
      if (data.actionExpiresAt <= now) throw new RequestReviewError("review_expired");
      slot.expiresAt = data.actionExpiresAt;
      slot.material = material;
      slot.presentationInput = presentationInput;
      arm();
      reservations.delete(reservation);
    },
    read(operationId: string): RequestReviewMaterial | null {
      admitOpen();
      return slots.get(operationIdSchema.parse(operationId))?.material ?? null;
    },
    readPresentation(operationId: string) {
      const id = operationIdSchema.parse(operationId);
      try { admitOpen(); }
      catch { return Object.freeze({ status: "unavailable" as const, reason: "runtime_unavailable" as const }); }
      const slot = slots.get(id);
      if (slot?.prepared !== undefined) return Object.freeze({status: "unavailable" as const, reason: "runtime_unavailable" as const});
      if (slot?.material === undefined || slot.presentationInput === undefined) return Object.freeze({ status: "unavailable" as const, reason: "snapshot_missing" as const });
      const contract = slot.material.kind === "transaction" ? exchangeApplicationContracts.start : signingApplicationContracts.start;
      const snapshot = createPresentationSnapshot({ contractId: contract.capabilityId, contractVersion: contract.contractVersion,
        normalizedInput: slot.presentationInput, admittedResult: captureCanonicalJson(slot.material.review) });
      if (snapshot.status === "unavailable") return snapshot;
      return Object.freeze({ status: "available" as const, value: Object.freeze({ operationId: id, expiresAt: slot.expiresAt, snapshot: snapshot.value }) });
    },
    prepareConsumption(reviewInput: ReadyExchangeReview | SigningReview, expiresAtInput: string): PreparedRequestMaterial {
      assertOpen();
      const review = "observation" in reviewInput ? captureReview(reviewInput) : signingReviewSchema.parse(captureCanonicalJson(reviewInput));
      const id = "observation" in review ? review.observation.data.operationId : review.operationId;
      const slot = slots.get(id);
      const material = slot?.material;
      if (slot === undefined || material === undefined || encoded(review) !== encoded(material.review)) {
        throw new RequestReviewError("review_unavailable");
      }
      admitUnpreparedSlot(id, slot, material);
      const result: ConsumedRequest = material.kind === "transaction"
        ? { kind: "transaction", request: material.request, reference: createReviewedRequestReference(material.review, material.request) }
        : { kind: "signing", payload: material.review.payload, context: signingResponseContext(material.review) };
      const expiresAt = utcTimestampSchema.parse(expiresAtInput);
      const prepared = Object.freeze({}) as PreparedRequestMaterial;
      const handoff = Object.freeze({token: prepared, request: deepFreezeValue(result)});
      const now = admitUnpreparedSlot(id, slot, material);
      if (expiresAt > slot.expiresAt || expiresAt <= now) throw new RequestReviewError("review_expired");
      slot.prepared = handoff;
      slot.expiresAt = expiresAt;
      preparedSlots.set(prepared, Object.freeze({id, slot}));
      arm();
      return prepared;
    },
    takePrepared(prepared: PreparedRequestMaterial): ConsumedRequest {
      admitOpen();
      const entry = preparedSlots.get(prepared);
      if (entry === undefined || slots.get(entry.id) !== entry.slot || entry.slot.prepared?.token !== prepared) {
        throw new RequestReviewError("review_unavailable");
      }
      const request = entry.slot.prepared.request;
      clearSlot(entry.slot);
      slots.delete(entry.id);
      preparedSlots.delete(prepared);
      arm();
      return request;
    },
    discardPrepared(prepared: PreparedRequestMaterial): void {
      const entry = preparedSlots.get(prepared);
      if (entry !== undefined && slots.get(entry.id) === entry.slot && entry.slot.prepared?.token === prepared) {
        clearSlot(entry.slot);
        slots.delete(entry.id);
        arm();
      }
      preparedSlots.delete(prepared);
    },
    admitReviewDiscard(source) {
      admitOpen();
      const slot = slots.get(source.operationId);
      const material = slot?.material;
      if (material === undefined) return {status: "missing"};
      const expiresAt = material.kind === "signing" ? material.review.actionExpiresAt : material.review.observation.data.actionExpiresAt;
      if (material.kind !== source.kind || expiresAt !== source.expiresAt ||
          canonicalSha256(captureCanonicalJson(material.review)) !== source.resultDigest) return {status: "inconsistent"};
      const afterCommit = unpreparedCleanup(source.operationId, material);
      return afterCommit === undefined ? {status: "prepared"} : {status: "ready", afterCommit};
    },
    discardUnprepared(material: RequestReviewMaterial): boolean {
      admitOpen();
      const id = material.kind === "transaction" ? material.review.observation.data.operationId : material.review.operationId;
      const cleanup = unpreparedCleanup(id, material);
      if (cleanup === undefined) return false;
      cleanup();
      return true;
    },
    release(reservation: RequestReviewReservation): void {
      const entry = reservations.get(reservation);
      if (entry !== undefined && slots.get(entry.id)?.token === entry.token) {
        clearSlot(slots.get(entry.id)!);
        slots.delete(entry.id);
        arm();
      }
      reservations.delete(reservation);
    },
    close,
  } satisfies RequestReviewMaterialStore & ReviewPresentationSource);
};
