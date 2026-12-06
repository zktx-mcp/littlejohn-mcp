import {createReviewedRequestReference} from "./request-reference.js";
import type {PreparedRequestMaterial, RequestReviewReservation} from "./material-port.js";
import type {PreparedReviewDispatch} from "./prepared-dispatch.js";
import type {WalletBoundAccountReference} from "../wallet/bound-account-contract.js";
import type { EvmChainId } from "../evm/identities.js";
import type { ExchangeWalletOutcome } from "./response-contract.js";
import {addUtcMilliseconds, canonicalSha256, canonicalJsonStringify, captureCanonicalJson, deepFreezeValue, operationIdSchema, parseUtcTimestamp} from "../core/index.js";
import {evmAccountIdentitySchema, sameEvmAccountIdentity, type EvmAccountIdentity} from "../evm/identities.js";
import { normalizePinnedEvmReadFailure } from "../chain/index.js";
import {BlockIdentities} from "../chain/block-identities.js";
import { createOperationId } from "../runtime/operation-id.js";
import {
  transactionDependencyEventSchema,
  type TransactionReceiptAdmissionPort, type WalletReceiptReservation,
} from "../receipt-activity/admission.js";
import { normalizeReceiptActivityFailure } from "../receipt-activity/operation-error.js";
import type { WalletTransactionAttempt, WalletTransactionInput, WalletRequestPort } from "../wallet/request-contract.js";
import {
  createReadyExchangeReview, exchangeDirectDecisionSchema, exchangeReviewSchema,
  type ExchangeDirectDecision, type ExchangeReview, type ReadyExchangeReview,
} from "./contracts.js";
import { createExchangeFailure, ExchangeError, exchangeFailureCode, exchangeErrorRegistry } from "./errors.js";
import { exchangeCommandSchema, exchangeRequestAction, exchangeRequestContext, replacementTarget, type ExchangeCommand } from "./exchange.js";
import { requestReviewLimits } from "./request-limits.js";
import type { RequestReviewMaterialStore } from "./material-port.js";
import { observeExchange, revalidateExchange, type ExchangeNetwork, type ExchangeSessionPorts } from "./preparation.js";
import { resolveTransactionAccount } from "./session.js";
import { observeExchangeResponse, type ExchangeResponse } from "./response.js";

interface DependencyObservation {
  readonly account: EvmAccountIdentity;
  readonly revision: string;
  readonly any: boolean;
  readonly observedMaximum: bigint | null;

}
interface AdmittedHandoff {
  readonly receipts: TransactionReceiptAdmissionPort;
  readonly ledgerRevision: string;
  readonly preparedMaterial: PreparedRequestMaterial;
  readonly reference: WalletTransactionInput["reference"];
  readonly sessionSourceId: string;
  readonly sendExpiresAt: string;
  readonly localExpiresAt: string;
  readonly reservation: WalletReceiptReservation;
  readonly permission: import("../wallet/bound-account-contract.js").WalletBoundAccountReference;
}
export interface ExchangeExecutionScope extends ExchangeNetwork {
  readonly receipts: TransactionReceiptAdmissionPort;
}
export interface ExchangeCoordinatorDependencies extends ExchangeSessionPorts {
  readonly networks: ReadonlyMap<EvmChainId, ExchangeExecutionScope>;
  readonly materials: RequestReviewMaterialStore;
  readonly wallet: WalletRequestPort;
}
export type ExchangeConfirmationResult =
  | Readonly<{ kind: "review"; review: ExchangeReview }>
  | Readonly<{ kind: "wallet_result"; outcome: ExchangeWalletOutcome }>;

export class ExchangeCoordinator {
  readonly #dependencies: ExchangeCoordinatorDependencies;
  readonly #controllers = new Set<AbortController>();
  readonly #responses = new Set<ExchangeResponse>();
  readonly #calls = new Set<Promise<unknown>>();
  readonly #prepared = new Set<PreparedReviewDispatch<ExchangeConfirmationResult>>();
  #closed = false;
  #deciding = false;
  #closing: Promise<void> | undefined;

  constructor(dependencies: ExchangeCoordinatorDependencies) {
    this.#dependencies = dependencies;
  }

  start(input: ExchangeCommand, signal: AbortSignal): Promise<ExchangeReview> {
    return this.#run(signal, async (currentSignal) => {
      const request = deepFreezeValue(exchangeCommandSchema.parse(captureCanonicalJson(input)));
      const { clock, activeWallet, materials } = this.#dependencies;
      const operationId = createOperationId();
      const createdAt = clock.now();
      const {requestedChainId, requestedAction} = exchangeRequestContext(request);
      const scope = this.#dependencies.networks.get(requestedChainId);
      if (!scope?.deployment.actions[requestedAction]) return deepFreezeValue(exchangeReviewSchema.parse({
        state: "blocked", operationId, createdAt, request, failure: createExchangeFailure("exchange_chain_action_unsupported"),
      }));
      const target = await this.#account(requestedChainId, request, currentSignal);
      const expiresAt = parseUtcTimestamp([...( "kind" in request ? [] : [request.deadline]), target.expiresAt, addUtcMilliseconds(createdAt, requestReviewLimits.reviewLifetimeMilliseconds)]
        .sort()[0]!);
      let reservation: RequestReviewReservation | undefined;
      try {
        reservation = materials.reserve(operationId, createdAt, expiresAt);
        const replacing = replacementTarget(request) !== undefined;
        const headers = new BlockIdentities(requestedChainId);
        const dependencies = await this.#reconcile(scope.receipts, target.account, currentSignal, replacing, headers);
        const result = await observeExchange(this.#dependencies, scope, { request, operationId, createdAt, actionExpiresAt: expiresAt }, currentSignal, target.permission, headers);
        this.#assertOpen(currentSignal);
        if (!result.ok) return deepFreezeValue(exchangeReviewSchema.parse({ state: "blocked", operationId, createdAt, request, failure: result }));
        this.#assertDependencies(dependencies, result.review.data.state.confirmedNonce, replacing);
        this.#assertRevision(scope.receipts, dependencies);
        activeWallet.assertBoundAccountCurrent(target.permission);
        if (clock.now() >= result.review.data.actionExpiresAt) throw new ExchangeError("review_expired");
        const review = createReadyExchangeReview(result.review, result.expectedEffect);
        materials.publish(reservation, { kind: "transaction", review, request: result.privateRequest, command: request });
        reservation = undefined;
        return review;
      } catch (error) {
        const code = exchangeFailureCode(error) ?? normalizePinnedEvmReadFailure(error, currentSignal);
        if (code === undefined || (reservation === undefined && code !== "review_expired")) throw error;
        return deepFreezeValue(exchangeReviewSchema.parse({
          state: "blocked", operationId, createdAt, request, failure: createExchangeFailure(code),
        }));
      } finally {
        if (reservation !== undefined) materials.release(reservation);
      }
    });
  }

  get(operationId: string): ReadyExchangeReview | null {
    this.#assertOpen();
    const material = this.#dependencies.materials.read(operationIdSchema.parse(operationId));
    return material?.kind === "transaction" ? material.review : null;
  }

  cancel(operationId: string) {
    this.#assertOpen();
    const id = operationIdSchema.parse(operationId);
    const material = this.#dependencies.materials.read(id);
    const discarded = material?.kind === "transaction" && this.#dependencies.materials.discardUnprepared(material);
    return Object.freeze({operationId: id, status: discarded ? "discarded" as const : "unavailable" as const});
  }

  // Only the later App-only/TTY control binding receives this method. No grant
  // or boolean confirmation flag exists on the model-visible start/get surface.
  async confirm(input: ExchangeDirectDecision, signal: AbortSignal): Promise<ExchangeConfirmationResult> {
    const prepared = await this.prepareConfirm(input, signal);
    try { return await prepared.execute(); } finally { prepared.discard(); }
  }

  prepareConfirm(input: ExchangeDirectDecision, signal: AbortSignal): Promise<PreparedReviewDispatch<ExchangeConfirmationResult>> {
    this.#assertOpen(signal);
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    signal.addEventListener("abort", abort, {once: true});
    if (signal.aborted) abort();
    this.#controllers.add(controller);
    const release = (): void => {
      signal.removeEventListener("abort", abort);
      this.#controllers.delete(controller);
    };
    let preparation: Promise<PreparedReviewDispatch<ExchangeConfirmationResult>>;
    preparation = this.#prepareConfirm(input, controller.signal).then((prepared) => {
      let executed = false;
      let discarded = false;
      const owned: PreparedReviewDispatch<ExchangeConfirmationResult> = Object.freeze({source: prepared.source,
        ...(prepared.result === undefined ? {} : {result: prepared.result}),
        execute: (): Promise<ExchangeConfirmationResult> => {
          if (executed || discarded) throw new ExchangeError("state_conflict");
          executed = true;
          let result: Promise<ExchangeConfirmationResult>;
          result = prepared.execute().finally(() => {
            prepared.discard();
            release();
            this.#prepared.delete(owned);
            this.#calls.delete(result);
          });
          this.#calls.add(result);
          return result;
        },
        discard: (): void => {
          if (discarded) return;
          discarded = true;
          prepared.discard();
          // Executing response cleanup retains the signal until local waiting ends.
          if (!executed) {release(); this.#prepared.delete(owned);}
        },
      });
      this.#prepared.add(owned);
      if (this.#closed) {owned.discard(); throw new ExchangeError("runtime_state_unavailable");}
      return owned;
    }, (error: unknown) => {release(); throw error;}).finally(() => this.#calls.delete(preparation));
    this.#calls.add(preparation);
    return preparation;
  }

  async #prepareConfirm(input: ExchangeDirectDecision, signal: AbortSignal): Promise<PreparedReviewDispatch<ExchangeConfirmationResult>> {
    const decision = exchangeDirectDecisionSchema.parse(input);
    const source = Object.freeze({kind: "transaction" as const, operationId: decision.review.observation.data.operationId,
      resultDigest: canonicalSha256(captureCanonicalJson(decision.review))});
    let admitted: AdmittedHandoff | Readonly<{kind: "review"; review: ExchangeReview}> | undefined;
    admitted = await this.#authorize(decision, signal);
    const result = "review" in admitted ? admitted : undefined;
    let used = false;
    return Object.freeze({source, ...(result === undefined ? {} : {result}),
      execute: async (): Promise<ExchangeConfirmationResult> => {
        if (used || admitted === undefined) throw new ExchangeError("state_conflict");
        used = true;
        const value = admitted;
        admitted = undefined;
        if ("review" in value) return value;
        try { this.#assertOpen(signal); this.#dependencies.activeWallet.assertBoundAccountCurrent(value.permission); }
        catch {
          this.#dependencies.materials.discardPrepared(value.preparedMaterial);
          value.receipts.releaseWalletTransaction(value.reservation);
          return {kind: "wallet_result", outcome: {status: "not_sent"}};
        }
        return this.#send(value, signal);
      },
      discard: (): void => {
        if (admitted !== undefined && !("review" in admitted)) {
          this.#dependencies.materials.discardPrepared(admitted.preparedMaterial);
          admitted.receipts.releaseWalletTransaction(admitted.reservation);
        }
        admitted = undefined;
        used = true;
      },
    });
  }

  async #authorize(input: ExchangeDirectDecision, signal: AbortSignal): Promise<AdmittedHandoff | Readonly<{ kind: "review"; review: ExchangeReview }>> {
    this.#assertOpen(signal);
    if (this.#deciding) throw new ExchangeError("state_conflict");
    this.#deciding = true;
    const { clock, activeWallet, materials } = this.#dependencies;
    let reserved: {owner: TransactionReceiptAdmissionPort; token: WalletReceiptReservation} | undefined;
    let review: ReadyExchangeReview | undefined;
    let material: import("./material-port.js").RequestReviewMaterial | undefined;
    let confirmedRefusal = false;
    try {
      const decision = deepFreezeValue(exchangeDirectDecisionSchema.parse(captureCanonicalJson(input)));
      review = decision.review;
      const data = review.observation.data;
      material = materials.read(data.operationId) ?? undefined;
      if (material?.kind !== "transaction" || canonicalJsonStringify(captureCanonicalJson(material.review)) !==
          canonicalJsonStringify(captureCanonicalJson(review))) throw new ExchangeError("review_unavailable");
      const scope = this.#dependencies.networks.get(material.request.chainId);
      if (!scope?.deployment.actions[exchangeRequestAction(material.command)] || data.intent.account.chainId !== scope.chainId) {
        throw new ExchangeError("state_conflict");
      }
      const {receipts} = scope;
      const replacing = replacementTarget(material.command) !== undefined;
      const headers = new BlockIdentities(scope.chainId);
      headers.observeConfirmedNonce(data.block, data.intent.account.address, data.state.confirmedNonce);
      const dependencies = await this.#reconcile(receipts, data.intent.account, signal, replacing, headers);
      const refusal = await revalidateExchange(this.#dependencies, scope, material, signal, headers);
      this.#assertOpen(signal);
      if (refusal !== null) {
        confirmedRefusal = !["source", "transport", "runtime", "internal"].includes(refusal.error.category);
        throw new ExchangeError(refusal.error.code);
      }
      confirmedRefusal = true;
      this.#assertDependencies(dependencies, data.state.confirmedNonce, replacing);
      this.#assertRevision(scope.receipts, dependencies);
      activeWallet.assertBoundAccountCurrent(data.connection.permission);
      // The server creates and consumes this grant synchronously. Its bound
      // expiry also gates Wallet admission if the following promise is delayed.
      const grant = Object.freeze({
        operation: "transaction_handoff", account: data.intent.account,
        walletRequestCommitment: data.walletRequestCommitment,
        initiatedBy: decision.initiatedBy,
        expiresAt: [data.actionExpiresAt, addUtcMilliseconds(clock.now(), requestReviewLimits.grantLifetimeMilliseconds)].sort()[0]!,
      });
      confirmedRefusal = false;
      reserved = {owner: receipts, token: receipts.reserveWalletTransaction()};
      this.#assertOpen(signal);
      if (clock.now() >= grant.expiresAt) {
        throw new ExchangeError("review_expired");
      }
      if (this.#dependencies.wallet.hasPendingRequest()) throw new ExchangeError("state_conflict");
      const preparedMaterial = materials.prepareConsumption(review, grant.expiresAt);
      const reference = createReviewedRequestReference(review, material.request);
      if (reference.walletRequestCommitment !== grant.walletRequestCommitment || !sameEvmAccountIdentity(reference.account, grant.account)) {
        materials.discardPrepared(preparedMaterial);
        throw new ExchangeError("state_conflict");
      }
      const admitted = Object.freeze({preparedMaterial, reference, receipts, ledgerRevision: dependencies.revision, sessionSourceId: data.connection.source.sourceId, sendExpiresAt: grant.expiresAt,
        localExpiresAt: data.actionExpiresAt, reservation: reserved.token, permission: data.connection.permission});
      reserved = undefined;
      return admitted;
    } catch (error) {
      const code = exchangeFailureCode(error) ?? normalizePinnedEvmReadFailure(error, signal);
      if (review === undefined || code === undefined) throw error;
      if (this.#closed || material === undefined || code === "review_unavailable" || code === "request_aborted" ||
          ["source", "transport", "runtime", "internal"].includes(exchangeErrorRegistry.get(code).category) ||
          (!confirmedRefusal && !["review_expired", "wallet_not_connected", "wallet_session_unusable", "wallet_account_unavailable"].includes(code)) ||
          !materials.discardUnprepared(material)) throw new ExchangeError(code);
      return Object.freeze({ kind: "review", review: deepFreezeValue(exchangeReviewSchema.parse({
        state: "refresh_required", operationId: review.observation.data.operationId, failure: createExchangeFailure(code),
      })) });
    } finally {
      this.#deciding = false;
      if (reserved) reserved.owner.releaseWalletTransaction(reserved.token);
    }
  }

  #send(admitted: AdmittedHandoff, signal: AbortSignal): Promise<ExchangeConfirmationResult> {
    const {wallet} = this.#dependencies;
    const {receipts} = admitted;
    let request: WalletTransactionInput & {kind: "transaction"};
    try {
      this.#assertOpen(signal);
      this.#dependencies.activeWallet.assertBoundAccountCurrent(admitted.permission);
      if (receipts.currentRevision(admitted.reference.account) !== admitted.ledgerRevision) throw new ExchangeError("state_conflict");
      const consumed = this.#dependencies.materials.takePrepared(admitted.preparedMaterial);
      if (consumed.kind !== "transaction" || consumed.reference.walletRequestCommitment !== admitted.reference.walletRequestCommitment ||
          !sameEvmAccountIdentity(consumed.reference.account, admitted.reference.account)) throw new ExchangeError("state_conflict");
      request = {kind: "transaction", request: consumed.request, reference: consumed.reference,
        sessionSourceId: admitted.sessionSourceId, sendExpiresAt: admitted.sendExpiresAt};
      receipts.acquireWalletSend(admitted.reservation, admitted.reference.account, admitted.ledgerRevision);
    } catch {
      this.#dependencies.materials.discardPrepared(admitted.preparedMaterial);
      admitted.receipts.releaseWalletTransaction(admitted.reservation);
      return Promise.resolve(Object.freeze({kind: "wallet_result" as const, outcome: {status: "not_sent" as const}}));
    }
    let attempt: Promise<WalletTransactionAttempt>;
    try { attempt = wallet.startRequest(request); }
    catch (error) { attempt = Promise.reject(error); }
    return this.#observe(receipts, attempt, admitted.reference, admitted.reservation, admitted.localExpiresAt, signal);
  }

  #observe(
    receipts: TransactionReceiptAdmissionPort, attempt: Promise<WalletTransactionAttempt>, reference: WalletTransactionInput["reference"],
    reservation: WalletReceiptReservation, expiresAt: string, signal: AbortSignal,
  ): Promise<ExchangeConfirmationResult> {
    return attempt.then((value) => {
      const response = observeExchangeResponse(value, reference, reservation, expiresAt,
        this.#dependencies.clock, receipts, signal);
      this.#responses.add(response);
      void response.settled.finally(() => this.#responses.delete(response)).catch(() => { void this.close(); });
      if (this.#closed) response.close();
      return response.result.then((outcome) => Object.freeze({ kind: "wallet_result" as const, outcome }));
    }, () => {
      // The transport gave no proof that dispatch was refused locally.
      receipts.releaseWalletTransaction(reservation);
      return Object.freeze({kind: "wallet_result" as const, outcome: {status: "delivery_unknown" as const}});
    });
  }

  async #account(chainId: EvmChainId, request: ExchangeCommand, signal: AbortSignal): Promise<Readonly<{ account: EvmAccountIdentity; expiresAt: string; permission: WalletBoundAccountReference }>> {
    const current = await resolveTransactionAccount(this.#dependencies, chainId, request.account, signal);
    this.#assertOpen(signal);
    const account = current.account;
    return { account, expiresAt: current.connection.expiresAt, permission: current.permission };
  }

  async #reconcile(receipts: TransactionReceiptAdmissionPort, account: EvmAccountIdentity, signal: AbortSignal,
    replacing: boolean, headers: BlockIdentities): Promise<DependencyObservation> {
    if (this.#dependencies.wallet.hasPendingRequest()) throw new ExchangeError("state_conflict");
    if (receipts.sendHold(account) === "unresolved") throw new ExchangeError("exchange_send_on_hold");
    let began = false;
    let complete = false;
    let revision: string | undefined;
    let initialRevision: string | undefined;
    let lastHash: string | undefined;
    let any = false;
    let unknownNonce = false;
    let observedMaximum: bigint | null = null;
    let unavailable = false;
    try {
      await receipts.reconcileAccount(account, signal, raw => {
        this.#assertOpen(signal);
        const event = transactionDependencyEventSchema.parse(raw);
        if (complete) throw new ExchangeError("state_conflict");
        if (event.kind === "begin") {
          if (began || !sameEvmAccountIdentity(event.account, account) || event.block.chainId !== account.chainId) throw new ExchangeError("state_conflict");
          headers.observeConfirmedNonce(event.block, account.address, event.confirmedNonce);
          began = true;
          initialRevision = event.revision;
        } else {
          if (!began) throw new ExchangeError("state_conflict");
          if (event.kind === "complete") {
            if (initialRevision === undefined || BigInt(event.revision) < BigInt(initialRevision) || !sameEvmAccountIdentity(event.account, account)) throw new ExchangeError("state_conflict");
            complete = true;
            revision = event.revision;
          } else {
            const entry = event.value;
            if (lastHash !== undefined && entry.transactionHash <= lastHash) throw new ExchangeError("state_conflict");
            lastHash = entry.transactionHash;
            any = true;
            if (entry.nonce === null) unknownNonce = true;
            else if (entry.status === "unavailable") unavailable = true;
            else {
              // Reconciliation already observed this account and nonce. A
              // missing predecessor at the replacement's nonce is not an
              // additional spend; the target itself must still be read pending.
              const nonce = BigInt(entry.nonce);
              if (observedMaximum === null || nonce > observedMaximum) observedMaximum = nonce;
            }
          }
        }
      }, headers);
    } catch (error) {
      const code = exchangeFailureCode(error) ?? normalizeReceiptActivityFailure(error, signal).error.code;
      throw new ExchangeError(code);
    }
    this.#assertOpen(signal);
    if (!began || !complete || revision === undefined) throw new ExchangeError("state_conflict");
    if (unknownNonce) throw new ExchangeError("exchange_transaction_unobserved");
    if (unavailable || (!replacing && any)) throw new ExchangeError("state_conflict");
    const result = {account, revision, any, observedMaximum};
    this.#assertRevision(receipts, result);
    return result;
  }

  #assertRevision(receipts: TransactionReceiptAdmissionPort, result: DependencyObservation): void {
    const hold = receipts.sendHold(result.account);
    if (hold !== "clear") throw new ExchangeError(hold === "known_hash" ? "exchange_transaction_unobserved" : "exchange_send_on_hold");
    if (receipts.currentRevision(result.account) !== result.revision) throw new ExchangeError("state_conflict");
  }

  #assertDependencies(result: DependencyObservation, nonce: string, replacing: boolean): void {
    if ((!replacing && result.any) || (result.observedMaximum !== null && result.observedMaximum > BigInt(nonce))) {
      throw new ExchangeError("state_conflict");
    }
  }

  #assertOpen(signal?: AbortSignal): void {
    if (this.#closed) throw new ExchangeError("runtime_state_unavailable");
    if (signal?.aborted) throw new ExchangeError("request_aborted");
  }

  #run<Value>(signal: AbortSignal, work: (signal: AbortSignal) => Promise<Value>): Promise<Value> {
    this.#assertOpen(signal);
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    this.#controllers.add(controller);
    const result = work(controller.signal).finally(() => {
      this.#controllers.delete(controller);
      signal.removeEventListener("abort", abort);
      this.#calls.delete(result);
    });
    this.#calls.add(result);
    return result;
  }

  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    this.#closed = true;
    for (const controller of this.#controllers) controller.abort();
    for (const prepared of this.#prepared) prepared.discard();
    for (const response of this.#responses) response.close();
    this.#dependencies.materials.close();
    this.#closing = (async () => {
      // A pending startRequest can register its response while calls drain.
      await Promise.allSettled([...this.#calls]);
      await Promise.all([...this.#responses].map(response => response.settled));
    })();
    return this.#closing;
  }
}
