import type {CardDecisionAdmission} from "../interfaces/mcp-app/card-contract.js";
import { randomBytes } from "node:crypto";
import { admitWalletSession, type AdmittedWalletSession, type WalletSessionAdmission } from "./session-admission.js";
import { eligibleWalletAccounts, walletAccountPermissions, type WalletAccountPermission } from "./account-admission.js";
import { walletBoundAccountReferenceSchema, type WalletBoundAccountReference } from "./bound-account-contract.js";
import { walletAccountSelectionInputSchema, walletAccountSelectionSchema, walletSelectAccountInputSchema, walletSelectAccountSuccessSchema,
  type WalletAccountSelection, type WalletAccountSelectionInput, type WalletSelectAccountInput, type WalletSelectAccountSuccess, type WalletAccountSelectionPort } from "./account-selection-contract.js";
import { deriveCaip10Account, sameEvmAccountIdentity, type EvmAccountIdentity, type EvmChainId } from "../evm/identities.js";

import {addUtcMilliseconds, bindCapability, canonicalJsonStringify, compareCodePointSequences, operationIdFromBytes, parseCapabilityDataAt, parseUtcTimestamp, type CapabilityBinding, type CanonicalJson, type HandlerInvocationContext, type InvocationBoundaryPorts, type ObservationWriter, type UnsignedDecimal, type UtcTimestamp} from "../core/index.js";
import {walletConnectionCapability} from "./connection-capability.js";
import {walletConnectionEvidence} from "./connection-evidence.js";
import {type WalletConnectionData} from "./connection-contract.js";
import type {
  WalletConnectionReadCapabilityPort,
  WalletOwnerBootstrapPort,
} from "../runtime/application-context.js";
import type { WalletConnectionRecord } from "../runtime/wallet-projection.js";
import type { WalletSessionSource } from "../runtime/source-identity.js";
import {
  isWalletOperationFailureCode,
  operationFailure,
  parseWalletDirectAction,
  parseWalletManagementOperation,
  parseWalletOperationCancellation,
  parseWalletOperationId,
  parseWalletOperationPresentation,
  parseWalletReview,
  walletManagementContracts,
  walletReviewDigest,
  walletReviewActionLifetimeMilliseconds,
  type WalletDirectAction,
  type WalletManagementOperation,
  type WalletNonterminalManagementOperation,
  type WalletOperationCancellation,
  type WalletOperationFailure,
  type WalletOperationFailureCode,
  type WalletOperationPresentation,
  type WalletOperationResult,
  type WalletPeerRefusalCode,
  type WalletReview,
  type WalletReviewRequest,
  type WalletReviewResult,
  type WalletDisconnectTarget,
  type WalletManagementPort,
  type WalletPreparedReviewResult,
  type WalletPreparedReview,
} from "./contracts.js";
import {
  isWalletOperationTerminalState,
  isWalletOperationCancellableState,
  type WalletInitiator,
  type WalletOperationKind,
  type WalletOperationState,
} from "./operation-state.js";
import {normalizeWalletError, walletErrorRegistry} from "./errors.js";
import {WalletOperationError, createWalletFailure} from "./operation-error.js";
import { isWalletConnectClientError, type WalletConnectAttemptOutcome, type WalletConnectClientActivation, type WalletConnectClientEvent, type WalletConnectClientPort, type WalletConnectConnectionAttemptPort, type WalletConnectStableObservation } from "./client-contract.js";
import {
  readWalletConnectSessionRequirements,
  type WalletConnectSessionRequirements,
} from "./walletconnect-configuration.js";

import { walletEffectSettlementMilliseconds } from "./session-limits.js";
import {nextWalletLocalRevision} from "./local-revision.js";
import type {WalletCleanupRecovery, WalletProductRecovery} from "./authority-recovery.js";
import type {WalletOperationTransitionCommand} from "./contracts.js";
const effectSettlementMilliseconds = walletEffectSettlementMilliseconds;
// Node timer delay representation, not an operation deadline.
const maximumTimerDelayMilliseconds = 2_147_483_647;

const unknownConnection = (
  reason: "reconciling" | "observation_unavailable",
): WalletConnectionData => Object.freeze({ status: "unknown", reason });

const disconnectedConnection = (
  reason: "no_session" | "expired" | "disconnected",
): WalletConnectionData => Object.freeze({ status: "disconnected", reason });

const asCanonical = (value: WalletConnectionData): CanonicalJson =>
  value as unknown as CanonicalJson;

const sameConnection = (left: WalletConnectionData, right: WalletConnectionData): boolean =>
  canonicalJsonStringify(asCanonical(left)) === canonicalJsonStringify(asCanonical(right));

interface EvaluatedObservation {
  readonly observation: WalletConnectStableObservation;
  readonly sessions: readonly WalletSessionAdmission[];
  readonly connection: WalletConnectionData;
  readonly sessionSource?: WalletSessionSource;
}

export interface ActiveWalletReadSnapshot {
  readonly connection: WalletConnectionData;
  readonly connectionRevision: UnsignedDecimal;
  readonly sessionSource?: WalletSessionSource;
}

export interface ResolvedWalletAccount extends ActiveWalletReadSnapshot {
  readonly connection: Extract<WalletConnectionData, { status: "connected" }>;
  readonly sessionSource: WalletSessionSource;
  readonly account: EvmAccountIdentity;
  readonly selectionRevision: UnsignedDecimal;
  readonly permission: WalletBoundAccountReference;
}

export interface ActiveWalletReadPort {
  capture(signal?: AbortSignal): Promise<ActiveWalletReadSnapshot>;
  resolveAccount(input: Readonly<{chainId: EvmChainId; requiredMethods: readonly string[]}>, signal?: AbortSignal): Promise<ResolvedWalletAccount>;
  validateBoundAccount(reference: WalletBoundAccountReference, signal?: AbortSignal): Promise<ResolvedWalletAccount>;
  assertBoundAccountCurrent(reference: WalletBoundAccountReference): void;
}

interface WalletConnectionInvocationPorts extends InvocationBoundaryPorts {
  readonly walletSnapshot: ActiveWalletReadSnapshot;
  readonly evidenceAvailable: boolean;
}

interface CancellationSignal {
  readonly promise: Promise<void>;
  request(): void;
}

interface OperationEntry {
  readonly operationId: string;
  readonly kind: WalletOperationKind;
  readonly initiatedBy: WalletInitiator;
  readonly review: WalletReview;
  readonly connectionRevision: UnsignedDecimal;
  readonly actionExpiresAt: UtcTimestamp;
  state: WalletOperationState;
  result: WalletOperationResult | null;
  failure: WalletOperationFailure | null;
  peerRefusalCode: WalletPeerRefusalCode | null;
  qr?: WalletOperationPresentation["qr"];
  terminationIntent?: "cancelled" | "expired";
  readonly cancellation: CancellationSignal;
}

interface ActiveEffect {
  readonly operationId?: string;
  readonly work: Promise<void>;
}

type ConnectReconciliationHint =
  | Readonly<{ kind: "approved" }>
  | Readonly<{ kind: "cancelled" }>
  | Readonly<{ kind: "rejected"; peerRefusalCode: WalletPeerRefusalCode }>
  | Readonly<{ kind: "failed"; failureCode: WalletOperationFailureCode }>;

type ConnectScope =
  | Readonly<{status: "matched" | "partial"; session: AdmittedWalletSession}>
  | Readonly<{status: "unavailable"}>;

type CleanupResultInput =
  | Readonly<{kind: "management"; entry: OperationEntry; failureCode: WalletOperationFailureCode}>
  | Readonly<{kind: "expiry"; source: WalletSessionSource}>;

type StableRead =
  | { readonly status: "available"; readonly observation: WalletConnectStableObservation; readonly epoch: number;
      readonly effect: ActiveEffect | undefined; readonly productRecovery: WalletProductRecovery | null;
      readonly cleanupRecovery: WalletCleanupRecovery | null; readonly connectionRevision: UnsignedDecimal }
  | { readonly status: "unavailable" }
  | { readonly status: "stale" };

type ConnectedWalletConnection = Extract<WalletConnectionData, { readonly status: "connected" }>;

interface SessionAttribution {
  readonly source: WalletSessionSource;
  readonly connection: ConnectedWalletConnection;
}

type WalletAuthority =
  | Readonly<{
      status: "available";
      record: WalletConnectionRecord;
      sessionAttribution?: SessionAttribution;
    }>
  | Readonly<{
      status: "closed";
      record: WalletConnectionRecord;
      reason: "reconciling" | "observation_unavailable";
      sessionAttribution?: SessionAttribution;
    }>;

export interface WalletCoordinatorPort extends WalletManagementPort, WalletAccountSelectionPort {
  readonly walletConnection: WalletConnectionReadCapabilityPort;
  readonly activeWallet: ActiveWalletReadPort;
  close(): Promise<void>;
}

const unrefTimer = (timer: ReturnType<typeof setTimeout>): void => {
  if (
    typeof timer === "object" && timer !== null &&
    "unref" in timer && typeof timer.unref === "function"
  ) timer.unref();
};

const createCancellationSignal = (): CancellationSignal => {
  let requested = false;
  let resolve!: () => void;
  const promise = new Promise<void>((accept) => { resolve = accept; });
  return Object.freeze({
    promise,
    request: () => {
      if (requested) return;
      requested = true;
      resolve();
    },
  });
};

const failureCodeFor = (error: unknown): WalletOperationFailureCode => {
  if (isWalletConnectClientError(error)) {
    switch (error.code) {
      case "qr_encoding": return "wallet_pairing_code_unavailable";
      case "local_admission": return "state_conflict";
      case "sdk": return "walletconnect_unavailable";
      case "observation": return "runtime_state_unavailable";
      case "module_loading":
      case "configuration":
      case "deadline": return "internal_error";
    }
  }
  const failure = normalizeWalletError(error).failure;
  if (isWalletOperationFailureCode(failure.error.code)) return failure.error.code;
  return ["runtime", "state", "transport"].includes(failure.error.category)
    ? "runtime_state_unavailable"
    : "internal_error";
};

const operationFailureFor = (code: WalletOperationFailureCode): WalletOperationFailure =>
  operationFailure(createWalletFailure(code));

const withDeadline = async <Result>(
  work: Promise<Result>,
  milliseconds: number,
): Promise<Result> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new WalletOperationError("wallet_timeout")), milliseconds);
    unrefTimer(timer);
  });
  try { return await Promise.race([work, deadline]); }
  finally { if (timer !== undefined) clearTimeout(timer); }
};

export class WalletCoordinator implements WalletCoordinatorPort {
  readonly walletConnection: WalletConnectionReadCapabilityPort;
  readonly activeWallet: ActiveWalletReadPort;

  #observationEpoch = 0;
  readonly #revalidationSources = new Set<string>();
  readonly #permissions = new Map<string, Readonly<{connectionId: string; permission: WalletAccountPermission; expiresAt: string; revision: UnsignedDecimal}>>();
  #productRecovery: WalletProductRecovery | null = null;
  #cleanupRecovery: WalletCleanupRecovery | null = null;
  readonly #originalWork = new Set<Promise<unknown>>();
  #pendingExpiry: SessionAttribution | undefined;
  #operationCandidate: WalletOperationTransitionCommand | undefined;
  #recovering = false;
  readonly #client: WalletConnectClientPort;
  readonly #lifecycleSignal: AbortSignal;
  readonly #onLifecycleAbort: () => void;
  #getAvailability: WalletConnectClientActivation["getAvailability"] | undefined;
  #inheritedEntry: OperationEntry | undefined;
  #reconciliationWork: Promise<void> | undefined;
  readonly #wallet: WalletOwnerBootstrapPort;
  readonly #requirements: WalletConnectSessionRequirements;
  readonly #operations = new Map<string, OperationEntry>();
  readonly #persistenceBlockedOperations = new Set<string>();
  #authority: WalletAuthority;
  #effect: ActiveEffect | undefined;
  #operationWake: ReturnType<typeof setTimeout> | undefined;
  #expiryCleanupSourceId: string | undefined;
  #observedSessionSourceIds: readonly string[] = Object.freeze([]);
  #observedProposalCount = 0;
  #observedDisconnectTargets: readonly WalletDisconnectTarget[] = Object.freeze([]);
  #reconcilePending = false;
  #reconcileScheduled = false;
  #unsubscribe: (() => void) | undefined;
  #closing = false;
  #closed = false;
  #closeWork: Promise<void> | undefined;

  private constructor(client: WalletConnectClientPort, wallet: WalletOwnerBootstrapPort, lifecycleSignal: AbortSignal) {
    this.#client = client;
    this.#lifecycleSignal = lifecycleSignal;
    this.#onLifecycleAbort = () => {
      this.#invalidateAuthority("reconciling");
      if (this.#operationWake !== undefined) clearTimeout(this.#operationWake);
      this.#operationWake = undefined;
      this.#reconcilePending = false;
      for (const entry of this.#operations.values()) entry.qr = undefined;
    };
    this.#wallet = wallet;
    this.#requirements = readWalletConnectSessionRequirements(wallet.configuration);
    this.#authority = Object.freeze({
      status: "closed",
      record: wallet.projection.read(),
      reason: "reconciling",
    });

    for (const source of this.#authority.record.revalidationSourceIds) this.#revalidationSources.add(source);
    this.#productRecovery = this.#authority.record.productRecovery;
    this.#cleanupRecovery = this.#authority.record.cleanupRecovery;
    this.activeWallet = Object.freeze({
      capture: async (signal?: AbortSignal) => {
        const captured = await this.#captureActiveWallet(signal);
        if (captured.snapshot.connection.status !== "connected") return captured.snapshot;
        this.#assertCapturedAuthority(captured.snapshot, signal);
        return captured.snapshot;
      },
      resolveAccount: async (request: Readonly<{chainId: EvmChainId; requiredMethods: readonly string[]}>, signal?: AbortSignal) => {
        const captured = await this.#captureActiveWallet(signal);
        this.#assertCapturedAuthority(captured.snapshot, signal);
        return this.#resolveCapturedAccount(captured.snapshot, request.chainId, request.requiredMethods);
      },
      validateBoundAccount: async (reference: WalletBoundAccountReference, signal?: AbortSignal) => {
        const admitted = walletBoundAccountReferenceSchema.parse(reference);
        const captured = await this.#captureActiveWallet(signal);
        this.#assertCapturedAuthority(captured.snapshot, signal);
        const snapshot = captured.snapshot;
        const entry = this.#permissions.get(deriveCaip10Account(admitted.account));
        if (snapshot.connection.status !== "connected" || snapshot.sessionSource === undefined ||
            snapshot.connection.connectionId !== admitted.connectionId || entry === undefined || entry.connectionId !== admitted.connectionId ||
            entry.revision !== admitted.permissionRevision || !admitted.requiredMethods.every((method) => entry.permission.methods.includes(method))) {
          throw new WalletOperationError(snapshot.connection.status === "unknown" ? "runtime_state_unavailable" : "wallet_session_unusable");
        }
        const preference = this.#wallet.projection.readPreference(admitted.account.chainId);
        return Object.freeze({ ...snapshot, connection: snapshot.connection, sessionSource: snapshot.sessionSource,
          account: admitted.account, selectionRevision: preference.selectionRevision, permission: admitted });
      },
      assertBoundAccountCurrent: (reference: WalletBoundAccountReference): void => {
        this.#assertOpen();
        const admitted = walletBoundAccountReferenceSchema.parse(reference);
        const authority = this.#authority;
        const entry = this.#permissions.get(deriveCaip10Account(admitted.account));
        if (authority.status !== "available" || this.#inheritedEntry !== undefined || this.#effect !== undefined || this.#reconcilePending || (this.#productRecovery !== null || this.#cleanupRecovery !== null)) {
          throw new WalletOperationError("runtime_state_unavailable");
        }
        if (authority.record.connection.status !== "connected" || authority.record.connection.connectionId !== admitted.connectionId ||
            entry === undefined || entry.connectionId !== admitted.connectionId || entry.revision !== admitted.permissionRevision ||
            Date.parse(entry.expiresAt) <= Date.parse(this.#now()) ||
            !admitted.requiredMethods.every((method) => entry.permission.methods.includes(method))) throw new WalletOperationError("wallet_session_unusable");
      },
    });

    const binding: CapabilityBinding<typeof walletConnectionCapability> = bindCapability({
      definition: walletConnectionCapability,
      errorRegistry: walletErrorRegistry,
      invocationAuthority: wallet.capabilityAuthority.invocationAuthority,
      createInvocationPorts: async (_input, signal): Promise<WalletConnectionInvocationPorts> => {
        const captured = await this.#captureActiveWallet(signal);
        const walletSnapshot = captured.snapshot;
        return Object.freeze({
          ...wallet.capabilityAuthority.createInvocationPorts(walletSnapshot.sessionSource),
          walletSnapshot,
          evidenceAvailable: captured.evidenceAvailable,
        });
      },
      handler: async (
        _input: Record<string, never>,
        context: HandlerInvocationContext<WalletConnectionInvocationPorts>,
        observations: ObservationWriter,
      ) => {
        const snapshot = context.ports.walletSnapshot;
        if (!context.ports.evidenceAvailable) {
          return { status: "failure", code: "runtime_state_unavailable", issues: [] };
        }
        const sdk = observations.bind(walletConnectionEvidence.targets.sdk);
        observations.record(sdk.slot, {
          source: wallet.sourceAuthority.sdkStoreAuthority,
          claims: [{ role: sdk.roles.state, value: asCanonical(snapshot.connection) }],
        });
        if (snapshot.connection.status === "connected") {
          if (snapshot.sessionSource === undefined) {
            throw new TypeError("Connected wallet source is unavailable.");
          }
          const session = observations.bind(walletConnectionEvidence.targets.session);
          observations.record(session.slot, {
            source: snapshot.sessionSource.observationAuthority,
            claims: [{ role: session.roles.state, value: asCanonical(snapshot.connection) }],
          });
        }
        return { status: "success", data: snapshot.connection };
      },
    });
    this.walletConnection = Object.freeze({ connection: binding });
    Object.seal(this);
  }

  static async create(input: {
    readonly client: WalletConnectClientPort;
    readonly wallet: WalletOwnerBootstrapPort;
    readonly lifecycleSignal: AbortSignal;
  }): Promise<WalletCoordinator> {
    if (input.lifecycleSignal.aborted) throw new WalletOperationError("request_aborted");
    const coordinator = new WalletCoordinator(input.client, input.wallet, input.lifecycleSignal);
    const inherited = input.wallet.operations.readActive();
    if (inherited !== null) {
      coordinator.#inheritedEntry = coordinator.#entryFromOperation(inherited);
      coordinator.#operations.set(inherited.operationId, coordinator.#inheritedEntry);
    }
    input.lifecycleSignal.addEventListener("abort", coordinator.#onLifecycleAbort, {once: true});
    const activation = input.client.activate((event) => coordinator.#onClientEvent(event));
    coordinator.#getAvailability = () => activation.getAvailability();
    coordinator.#unsubscribe = activation.unsubscribe;
    coordinator.#closeAuthority("reconciling", false);
    if (activation.initialObservation.status === "available") {
      coordinator.#convergeObservation(activation.initialObservation.observation, "no_session", coordinator.#inheritedEntry === undefined);
    } else {
      try { coordinator.#closeAuthority("observation_unavailable", false); }
      catch { /* The in-memory authority remains closed. */ }
    }
    try { activation.releaseEvents(); }
    catch {
      try { coordinator.#closeAuthority("observation_unavailable", false); }
      catch { /* The in-memory authority remains closed. */ }
    }
    await coordinator.#convergePublicState();
    if (input.lifecycleSignal.aborted) {
      await coordinator.close();
      throw new WalletOperationError("request_aborted");
    }
    return coordinator;
  }

  #assertCaller(signal?: AbortSignal): void {
    this.#assertOpen();
    if (signal?.aborted) throw new WalletOperationError("request_aborted");
  }

  #assertCapturedAuthority(snapshot: ActiveWalletReadSnapshot, signal?: AbortSignal): void {
    this.#assertCaller(signal);
    const authority = this.#authority;
    if (authority.status !== "available" || this.#inheritedEntry !== undefined || this.#reconcilePending || this.#effect !== undefined || (this.#productRecovery !== null || this.#cleanupRecovery !== null)) {
      throw new WalletOperationError("runtime_state_unavailable");
    }
    if (authority.record.revision !== snapshot.connectionRevision ||
        !sameConnection(authority.record.connection, snapshot.connection) ||
        authority.sessionAttribution?.source.sourceId !== snapshot.sessionSource?.sourceId ||
        (snapshot.connection.status === "connected" && Date.parse(snapshot.connection.expiresAt) <= Date.parse(this.#now()))) {
      throw new WalletOperationError("wallet_session_unusable");
    }
  }

  #connectDecision() {
    const {additionalChains, requiredMethods, optionalMethods, requiredEvents} = this.#requirements;
    return { ...(additionalChains && { additionalChains }), requiredMethods, optionalMethods, requiredEvents };
  }

  #resolveCapturedAccount(snapshot: ActiveWalletReadSnapshot, chainId: EvmChainId, requiredMethods: readonly string[]): ResolvedWalletAccount {
    if (snapshot.connection.status !== "connected" || snapshot.sessionSource === undefined) {
      throw new WalletOperationError(snapshot.connection.status === "unknown" ? "runtime_state_unavailable" :
        snapshot.connection.status === "unresolved" ? "wallet_session_unusable" : "wallet_not_connected");
    }
    if (chainId !== this.#requirements.chain.chainId && !this.#requirements.additionalChains?.includes(chainId)) throw new WalletOperationError("wallet_account_unavailable");
    const eligible = eligibleWalletAccounts(snapshot.connection.namespaces, chainId, requiredMethods);
    const preference = this.#wallet.projection.readPreference(chainId);
    const connectionId = snapshot.connection.connectionId;
    const chosen = eligible.length === 1 ? eligible[0] : eligible.find((entry) =>
      preference.connectionId === connectionId && preference.account !== null && sameEvmAccountIdentity(entry.account, preference.account));
    if (chosen === undefined) throw new WalletOperationError(eligible.length === 0 ? "wallet_account_unavailable" : "wallet_account_selection_required");
    const entry = this.#permissions.get(deriveCaip10Account(chosen.account));
    if (entry === undefined || entry.connectionId !== snapshot.connection.connectionId) throw new WalletOperationError("runtime_state_unavailable");
    const permission = walletBoundAccountReferenceSchema.parse({ connectionId: entry.connectionId, account: chosen.account,
      requiredMethods: [...new Set(requiredMethods)].sort(compareCodePointSequences), permissionRevision: entry.revision });
    return Object.freeze({ ...snapshot, connection: snapshot.connection, sessionSource: snapshot.sessionSource,
      account: chosen.account, selectionRevision: preference.selectionRevision, permission });
  }

  async getAccountSelection(inputValue: WalletAccountSelectionInput, signal?: AbortSignal): Promise<WalletAccountSelection> {
    const input = walletAccountSelectionInputSchema.parse(inputValue);
    if (input.chainId !== this.#requirements.chain.chainId && !this.#requirements.additionalChains?.includes(input.chainId)) throw new WalletOperationError("invalid_input");
    const captured = await this.#captureActiveWallet(signal);
    this.#assertCaller(signal);
    const attribution = this.#authority.sessionAttribution;
    if (!(this.#productRecovery !== null || this.#cleanupRecovery !== null) && attribution !== undefined) {
      if (this.#revalidationSources.has(attribution.source.sourceId)) throw new WalletOperationError("wallet_session_unusable");
      if (Date.parse(attribution.connection.expiresAt) <= Date.parse(this.#now())) throw new WalletOperationError("wallet_not_connected");
    }
    this.#assertCapturedAuthority(captured.snapshot, signal);
    const snapshot = captured.snapshot;
    if (snapshot.connection.status !== "connected" || snapshot.sessionSource === undefined) {
      throw new WalletOperationError(snapshot.connection.status === "unknown" ? "runtime_state_unavailable" :
        snapshot.connection.status === "unresolved" ? "wallet_session_unusable" : "wallet_not_connected");
    }
    const eligible = eligibleWalletAccounts(snapshot.connection.namespaces, input.chainId, []);
    const preference = this.#wallet.projection.readPreference(input.chainId);
    const account = eligible.length === 1 ? eligible[0]!.account : preference.connectionId === snapshot.connection.connectionId &&
      eligible.some((entry) => preference.account !== null && sameEvmAccountIdentity(entry.account, preference.account)) ? preference.account : null;
    return walletAccountSelectionSchema.parse({ connectionId: snapshot.connection.connectionId, connectionRevision: snapshot.connectionRevision,
      chainId: input.chainId, account, selectionRevision: preference.selectionRevision, eligibleAccounts: eligible.map((entry) => entry.account) });
  }

  async selectAccount(inputValue: WalletSelectAccountInput, signal?: AbortSignal, cardAdmission?: CardDecisionAdmission): Promise<WalletSelectAccountSuccess> {
    const input = walletSelectAccountInputSchema.parse(inputValue);
    const state = await this.getAccountSelection({chainId: input.chainId}, signal);
    this.#assertCaller(signal);
    if (this.#authority.status !== "available" || this.#inheritedEntry !== undefined || this.#reconcilePending || this.#effect !== undefined || (this.#productRecovery !== null || this.#cleanupRecovery !== null)) {
      throw new WalletOperationError("runtime_state_unavailable");
    }
    if (state.connectionId !== input.connectionId || state.connectionRevision !== input.expectedConnectionRevision ||
        state.selectionRevision !== input.expectedSelectionRevision) throw new WalletOperationError("state_conflict");
    if (!state.eligibleAccounts.some((account) => sameEvmAccountIdentity(account, input.account))) throw new WalletOperationError("wallet_account_unavailable");
    // The final abort gate precedes the synchronous durable mutation. A committed result is never rewritten as an abort.
    return walletSelectAccountSuccessSchema.parse(this.#wallet.projection.selectAccount(input, cardAdmission));
  }

  async review(input: WalletReviewRequest): Promise<WalletReviewResult> {
    const value = await this.prepareReview(input);
    if (value.status !== "review") return value;
    try {
      const review = this.#wallet.reviews.commit(value.prepared);
      return walletManagementContracts.review.parsePublicSuccess(value.prepared.input, {status: "review", review});
    } finally { this.#wallet.reviews.discard(value.prepared); }
  }

  getReviewSource(operationId: string): Readonly<{input: WalletReviewRequest; result: Extract<WalletReviewResult, {status: "review"}>}> {
    this.#assertOpen();
    const source = this.#wallet.reviews.get(operationId);
    return Object.freeze({input: source.input, result: {status: "review", review: source.review}});
  }

  discardPreparedReview(prepared: WalletPreparedReview): void { this.#wallet.reviews.discard(prepared); }

  async prepareReview(input: WalletReviewRequest): Promise<WalletPreparedReviewResult> {
    this.#assertOpen();
    const request = walletManagementContracts.review.parseInput(input);
    const captured = await this.#captureActiveWallet();
    if (!captured.evidenceAvailable) throw new WalletOperationError("runtime_state_unavailable");
    if (
      this.#authority.status !== "available" || this.#effect !== undefined || this.#originalWork.size !== 0 ||
      this.#inheritedEntry !== undefined || this.#reconcilePending
    ) {
      throw new WalletOperationError("runtime_state_unavailable");
    }
    const record = this.#authority.record;
    if (request.kind === "connect") {
      if (record.connection.status === "connected") {
        return Object.freeze({
          status: "current_connection" as const,
          connectionRevision: record.revision,
          connectionId: record.connection.connectionId,
        });
      }
      if (
        record.connection.status !== "disconnected" ||
        this.#authority.sessionAttribution !== undefined
      ) {
        throw new WalletOperationError("wallet_session_unusable");
      }
    } else {
      if (record.connection.status === "disconnected") {
        return Object.freeze({
          status: "already_disconnected" as const,
          connectionRevision: record.revision,
          reason: record.connection.reason,
        });
      }
      if (
        (record.connection.status !== "connected" && record.connection.status !== "unresolved") ||
        this.#observedProposalCount !== 0 || this.#observedSessionSourceIds.length === 0
      ) throw new WalletOperationError("wallet_session_unusable");
    }
    const createdAt = this.#now();
    const withoutDigest = request.kind === "connect"
      ? {
          contractVersion: "1" as const,
          domain: "wallet" as const,
          kind: "connect" as const,
          operationId: operationIdFromBytes(randomBytes(32)),
          createdAt,
          actionExpiresAt: addUtcMilliseconds(createdAt, walletReviewActionLifetimeMilliseconds),
          target: { chainId: this.#requirements.chain.chainId },
          decision: this.#connectDecision(),
          precondition: {
            connectionRevision: record.revision,
            connection: record.connection,
          },
          fixedEvidence: { sessionSourceIds: [] as const },
        }
      : {
          contractVersion: "1" as const, domain: "wallet" as const, kind: "disconnect" as const,
          operationId: operationIdFromBytes(randomBytes(32)), createdAt,
          actionExpiresAt: addUtcMilliseconds(createdAt, walletReviewActionLifetimeMilliseconds),
          target: {chainId: this.#requirements.chain.chainId}, decision: {action: "disconnect_session" as const},
          precondition: {connectionRevision: record.revision,
            targetSet: {kind: "inline" as const, targets: this.#observedDisconnectTargets}},
        };
    const review = parseWalletReview({
      ...withoutDigest,
      reviewDigest: walletReviewDigest(withoutDigest),
    });
    const prepared = this.#wallet.reviews.prepare(request, review);
    return Object.freeze({status: "review", prepared});
  }

  async decide(input: WalletDirectAction, cardAdmission?: CardDecisionAdmission): Promise<WalletManagementOperation> {
    return this.#decide(parseWalletDirectAction(input), cardAdmission);
  }

  async get(operationId: string): Promise<WalletManagementOperation> {
    return this.#readExactOperation(operationId);
  }

  async cancel(input: WalletOperationCancellation): Promise<WalletManagementOperation> {
    return this.#cancel(parseWalletOperationCancellation(input));
  }

  readStoredOperation(operationId: string): WalletManagementOperation {
    this.#assertOpen();
    const operation = this.#wallet.operations.read(parseWalletOperationId(operationId));
    if (operation === null) throw new WalletOperationError("wallet_operation_not_found");
    return operation;
  }

  async getPresentation(operationId: string): Promise<WalletOperationPresentation> {
    return this.#readExactOperation(operationId, true);
  }

  #readExactOperation(operationId: string): Promise<WalletManagementOperation>;
  #readExactOperation(operationId: string, presentation: true): Promise<WalletOperationPresentation>;
  async #readExactOperation(operationId: string, presentation = false): Promise<WalletManagementOperation | WalletOperationPresentation> {
    let operation = this.readStoredOperation(operationId);
    if (!isWalletOperationTerminalState(operation.state)) {
      const convergence = this.#convergePublicState();
      if (convergence !== undefined) await convergence;
      operation = this.readStoredOperation(operationId);
    }
    if (this.#productRecovery !== null || this.#cleanupRecovery !== null) this.#scheduleReconcile();
    if (presentation) {
      const entry = this.#operations.get(operation.operationId);
      return parseWalletOperationPresentation({operation,
        ...(operation.state === "awaiting_wallet_approval" && entry?.qr !== undefined ? {qr: entry.qr} : {})});
    }
    return operation;
  }

  close(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (this.#closeWork !== undefined) return this.#closeWork;
    this.#closing = true;
    let resolveClose!: () => void;
    let rejectClose!: (reason: unknown) => void;
    const closeWork = new Promise<void>((resolve, reject) => {
      resolveClose = resolve;
      rejectClose = reject;
    });
    this.#closeWork = closeWork;
    void this.#performClose().then(
      () => {
        this.#closed = true;
        this.#operations.clear();
        this.#lifecycleSignal.removeEventListener("abort", this.#onLifecycleAbort);
        if (this.#closeWork === closeWork) this.#closeWork = undefined;
        resolveClose();
      },
      (error: unknown) => {
        if (this.#closeWork === closeWork) this.#closeWork = undefined;
        rejectClose(error);
      },
    );
    return closeWork;
  }

  async #decide(input: WalletDirectAction, cardAdmission?: CardDecisionAdmission): Promise<WalletManagementOperation> {
    this.#assertOpen();
    const review = this.#wallet.reviews.read(parseWalletReview(input.review));
    const existing = this.#wallet.operations.read(review.operationId);
    if (existing !== null) {
      if (
        existing.kind !== review.kind ||
        existing.review.reviewDigest !== review.reviewDigest ||
        canonicalJsonStringify(existing.review as unknown as CanonicalJson) !==
          canonicalJsonStringify(review as unknown as CanonicalJson)
      ) throw new WalletOperationError("state_conflict");
      if (cardAdmission !== undefined) throw new WalletOperationError("state_conflict");
      return review.kind === "connect"
        ? walletManagementContracts.connect.parsePublicSuccess(input, existing)
        : walletManagementContracts.disconnect.parsePublicSuccess(input, existing);
    }
    if (Date.parse(review.actionExpiresAt) <= Date.parse(this.#now())) {
      throw new WalletOperationError("wallet_operation_expired");
    }
    if (this.#wallet.operations.readActive() !== null || this.#effect !== undefined || this.#originalWork.size !== 0) {
      throw new WalletOperationError("state_conflict");
    }

    await this.#convergePublicState();

    const stable = await this.#readStableObservation();
    if (stable.status !== "available") {
      throw new WalletOperationError("runtime_state_unavailable");
    }
    const evaluated = this.#convergeObservation(stable.observation, "no_session", true, stable);
    if (this.#authority.status !== "available" || this.#effect !== undefined) {
      throw new WalletOperationError("runtime_state_unavailable");
    }
    const record = this.#authority.record;
    if (
      review.target.chainId !== this.#requirements.chain.chainId ||
      review.precondition.connectionRevision !== record.revision ||
      (review.kind === "connect" && !sameConnection(review.precondition.connection, record.connection))
    ) {
      throw new WalletOperationError("state_conflict");
    }

    if (review.kind === "connect") {
      if (
        record.connection.status !== "disconnected" ||
        evaluated.observation.proposalCount !== 0 || evaluated.sessions.length !== 0 ||
        review.target.chainId !== this.#requirements.chain.chainId ||
        canonicalJsonStringify(review.decision as unknown as CanonicalJson) !==
          canonicalJsonStringify(this.#connectDecision() as unknown as CanonicalJson)
      ) throw new WalletOperationError("state_conflict");
    } else {
      if (
        (record.connection.status !== "connected" && record.connection.status !== "unresolved") ||
        evaluated.observation.proposalCount !== 0 ||
        canonicalJsonStringify(this.#wallet.reviews.readTargets(review) as unknown as CanonicalJson) !==
          canonicalJsonStringify(this.#observedDisconnectTargets as unknown as CanonicalJson)
      ) throw new WalletOperationError("state_conflict");
    }

    const entry = this.#prepareOperation(input);
    this.#publishOperation(entry, cardAdmission);
    if (entry.kind === "disconnect" && this.#cleanupRecovery !== null) this.#cleanupRecovery = {kind: "management", operationId: entry.operationId};
    if (entry.kind === "connect") {
      this.#launchEffect(entry.operationId, () => this.#startConnectionEffect(entry));
    } else {
      this.#launchEffect(entry.operationId, () => this.#disconnectEffect(
        entry,
        this.#wallet.reviews.readTargets(entry.review as Extract<WalletReview, {kind: "disconnect"}>).map((target) => target.sourceId),
      ));
    }
    const operation = this.#operationValue(entry);
    return review.kind === "connect"
      ? walletManagementContracts.connect.parsePublicSuccess(input, operation)
      : walletManagementContracts.disconnect.parsePublicSuccess(input, operation);
  }

  #prepareOperation(input: WalletDirectAction): OperationEntry {
    const review = input.review;
    return {
      operationId: parseWalletOperationId(review.operationId),
      kind: review.kind,
      initiatedBy: input.initiatedBy,
      review,
      connectionRevision: review.precondition.connectionRevision,
      actionExpiresAt: review.actionExpiresAt,
      state: review.kind === "connect" ? "starting_connection" : "disconnecting",
      result: null,
      failure: null,
      peerRefusalCode: null,
      cancellation: createCancellationSignal(),
    };
  }

  #publishOperation(entry: OperationEntry, cardAdmission?: CardDecisionAdmission): void {
    const operation = this.#wallet.operations.create(
      this.#operationValue(entry) as WalletNonterminalManagementOperation,
      cardAdmission,
    );
    this.#syncEntry(entry, operation);
    this.#operations.set(entry.operationId, entry);
    this.#scheduleConvergence();
  }

  async #cancel(
    input: WalletOperationCancellation,
  ): Promise<WalletManagementOperation> {
    this.#assertOpen();
    const cancellation = parseWalletOperationCancellation(input);
    this.#convergeOperations();
    const entry = this.#entry(cancellation.operationId);
    if (this.#persistenceBlockedOperations.has(entry.operationId)) {
      throw new WalletOperationError("runtime_state_unavailable");
    }
    if (
      cancellation.connectionRevision !== entry.connectionRevision ||
      cancellation.reviewDigest !== entry.review.reviewDigest
    ) throw new WalletOperationError("state_conflict");
    if (entry.state === "cancelled") return this.#operationValue(entry);
    if (entry.kind === "connect" && entry.state === "cancelling") {
      return this.#operationValue(entry);
    }
    if (
      entry.kind !== "connect" ||
      entry.state !== cancellation.expectedState ||
      !isWalletOperationCancellableState(entry.state) ||
      (this.#effect?.operationId !== entry.operationId && this.#inheritedEntry !== entry)
    ) {
      throw new WalletOperationError("state_conflict");
    }
    this.#setState(entry, "cancelling", "cancelled");
    entry.qr = undefined;
    try { this.#closeAuthority("reconciling", false); }
    catch { /* Cancellation still proceeds under the already-closed in-memory authority. */ }
    entry.cancellation.request();
    if (this.#inheritedEntry === entry) this.#scheduleReconcile();
    return this.#operationValue(entry);
  }

  async #startConnectionEffect(entry: OperationEntry): Promise<void> {
    try { this.#closeAuthority("reconciling", false); }
    catch {
      this.#commitPostEffect(entry, () => this.#fail(entry, "runtime_state_unavailable"));
      return;
    }
    let attempt: WalletConnectConnectionAttemptPort;
    try {
      attempt = await withDeadline(
        this.#trackOriginalWork(this.#client.startConnection()),
        Math.max(1, Date.parse(entry.actionExpiresAt) - Date.parse(this.#now())),
      );
    }
    catch (error) {
      const code = isWalletConnectClientError(error) && error.code === "qr_encoding"
        ? "wallet_pairing_code_unavailable"
        : failureCodeFor(error);
      await this.#reconcileConnectEffect(entry, { kind: "failed", failureCode: code });
      return;
    }
    this.#convergeOperations();
    let outcome: WalletConnectAttemptOutcome;
    try {
      if (entry.terminationIntent !== undefined || isWalletOperationTerminalState(entry.state)) {
        outcome = await withDeadline(this.#trackOriginalWork(attempt.cancel()), effectSettlementMilliseconds);
      } else {
        this.#setState(entry, "awaiting_wallet_approval");
        entry.qr = attempt.qr;
        const selected = await Promise.race([
          this.#trackOriginalWork(attempt.wait()).then((value) => Object.freeze({ kind: "outcome" as const, value })),
          entry.cancellation.promise.then(() => Object.freeze({ kind: "cancel" as const })),
        ]);
        outcome = selected.kind === "cancel" || entry.terminationIntent !== undefined
          ? await withDeadline(this.#trackOriginalWork(attempt.cancel()), effectSettlementMilliseconds)
          : selected.value;
      }
    } catch (error) {
      await this.#reconcileConnectEffect(entry, {
        kind: "failed",
        failureCode: failureCodeFor(error),
      });
      return;
    }
    this.#convergeOperations();
    entry.qr = undefined;
    if (
      outcome.status === "approved" && entry.terminationIntent === undefined &&
      !isWalletOperationTerminalState(entry.state)
    ) {
      try { this.#setState(entry, "validating_session"); }
      catch {
        await this.#reconcileConnectEffect(entry, {
          kind: "failed",
          failureCode: "runtime_state_unavailable",
        });
        return;
      }
    }
    const hint: ConnectReconciliationHint = outcome.status === "approved"
      ? { kind: "approved" }
      : outcome.status === "rejected"
        ? { kind: "rejected", peerRefusalCode: outcome.peerRefusalCode }
        : outcome.status === "cancelled"
          ? { kind: "cancelled" }
          : { kind: "failed", failureCode: "walletconnect_unavailable" };
    await this.#reconcileConnectEffect(entry, hint);
  }

  #reviewedConnectSession(
    entry: OperationEntry,
    evaluated: EvaluatedObservation,
  ): AdmittedWalletSession | undefined {
    const scope = this.#classifyConnectScope(entry, evaluated);
    const session = scope.status === "matched" ? scope.session : undefined;
    if (session === undefined || this.#authority.status !== "available" || this.#productRecovery !== null ||
      this.#cleanupRecovery !== null || !sameConnection(this.#authority.record.connection, session.connection)) return undefined;
    return session;
  }

  #classifyConnectScope(entry: OperationEntry, evaluated: EvaluatedObservation): ConnectScope {
    if (entry.review.kind !== "connect" || evaluated.observation.proposalCount !== 0 ||
      evaluated.sessions.length !== 1) return {status: "unavailable"};
    const session = evaluated.sessions[0];
    if (session?.status !== "valid" || this.#revalidationSources.has(session.source.sourceId)) return {status: "unavailable"};
    const reviewedDecision = entry.review.decision;
    if (
      entry.review.target.chainId !== this.#requirements.chain.chainId ||
      canonicalJsonStringify(reviewedDecision as unknown as CanonicalJson) !==
        canonicalJsonStringify(this.#connectDecision() as unknown as CanonicalJson)
    ) return {status: "unavailable"};
    const matched = [entry.review.target.chainId, ...(reviewedDecision.additionalChains ?? [])].flatMap(chainId => walletAccountPermissions(session.connection.namespaces, chainId)).some((permission) =>
      reviewedDecision.requiredMethods.every((method) => permission.methods.includes(method)) &&
      reviewedDecision.requiredEvents.every((event) => permission.events.includes(event)));
    return {status: matched ? "matched" : "partial", session};
  }

  #blockOperationPersistence(entry: OperationEntry): void {
    entry.qr = undefined;
    this.#persistenceBlockedOperations.add(entry.operationId);
    this.#productRecovery = {operationId: entry.operationId};
    try { this.#closeAuthority("observation_unavailable"); }
    catch { /* The in-memory authority remains unavailable. */ }
  }

  #commitPostEffect(entry: OperationEntry, commit: () => void): boolean {
    if (this.#inheritedEntry === entry && (this.#lifecycleSignal.aborted || this.#closing || this.#closed)) return false;
    if (isWalletOperationTerminalState(entry.state)) return true;
    try {
      commit();
      return true;
    } catch {
      this.#blockOperationPersistence(entry);
      return false;
    }
  }

  #settleEmptyConnect(
    entry: OperationEntry,
    hint: ConnectReconciliationHint,
  ): void {
    if (entry.terminationIntent !== undefined) {
      this.#terminal(entry, entry.terminationIntent);
    } else if (hint.kind === "rejected") {
      this.#reject(entry, hint.peerRefusalCode);
    } else if (hint.kind === "cancelled") {
      this.#terminal(entry, "cancelled");
    } else {
      this.#fail(entry, hint.kind === "failed" ? hint.failureCode : "wallet_session_unusable");
    }
  }

  async #reconcileConnectEffect(
    entry: OperationEntry,
    hint: ConnectReconciliationHint,
  ): Promise<void> {
    entry.qr = undefined;
    this.#convergeOperations();
    if (isWalletOperationTerminalState(entry.state) ||
      this.#persistenceBlockedOperations.has(entry.operationId)) return;

    const initial = await this.#refreshAfterEffect();
    if (initial === "stale") return;
    const matching = initial === undefined ? undefined : this.#reviewedConnectSession(entry, initial);
    if (matching !== undefined && entry.terminationIntent === undefined && this.#originalWork.size === 0) {
      const record = this.#authority.record;
      this.#commitPostEffect(entry, () => this.#complete(entry, {
        kind: "connected",
        connectionRevision: record.revision,
        connectionId: matching.connection.connectionId,
      }));
      return;
    }

    if (hint.kind === "approved" && entry.terminationIntent === undefined && this.#productRecovery === null &&
        this.#cleanupRecovery === null && this.#originalWork.size === 0 && initial !== undefined &&
        this.#classifyConnectScope(entry, initial).status === "partial") {
      this.#commitPostEffect(entry, () => this.#fail(entry, "wallet_session_unusable"));
      return;
    }

    if (matching !== undefined && entry.terminationIntent !== undefined) {
      try {
        await withDeadline(
          this.#trackOriginalWork(this.#client.disconnectSession(matching.source.sourceId)),
          effectSettlementMilliseconds,
        );
      } catch { /* General containment below establishes the final postcondition. */ }
    }

    let contained = true;
    try {
      await withDeadline(
        this.#trackOriginalWork(this.#client.containPendingConnectionState()),
        effectSettlementMilliseconds,
      );
    } catch { contained = false; }

    const settled = await this.#refreshAfterEffect();
    if (settled === "stale") return;
    if (contained && settled !== undefined) {
      const adopted = this.#reviewedConnectSession(entry, settled);
      if (adopted !== undefined && entry.terminationIntent === undefined && this.#originalWork.size === 0) {
        const record = this.#authority.record;
        this.#commitPostEffect(entry, () => this.#complete(entry, {
          kind: "connected",
          connectionRevision: record.revision,
          connectionId: adopted.connection.connectionId,
        }));
        return;
      }
      if (this.#isCompleteEmpty(settled)) {
        this.#commitPostEffect(entry, () => this.#settleEmptyConnect(entry, hint));
        return;
      }
    }

    this.#cleanupRecovery = {kind: "management", operationId: entry.operationId};
    try { this.#closeAuthority("observation_unavailable"); }
    catch { /* The in-memory authority remains unavailable. */ }
    this.#commitPostEffect(entry, () => this.#fail(entry, "runtime_state_unavailable"));
  }

  async #disconnectEffect(entry: OperationEntry, sourceIds: readonly string[]): Promise<void> {
    try { this.#closeAuthority("reconciling", false); }
    catch {
      this.#commitPostEffect(entry, () => this.#fail(entry, "runtime_state_unavailable"));
      return;
    }
    let effectError: unknown;
    for (const sourceId of sourceIds) {
      const remaining = Date.parse(entry.actionExpiresAt) - Date.parse(this.#now());
      if (remaining <= 0) {
        effectError ??= new WalletOperationError("wallet_timeout");
        break;
      }
      try {
        await withDeadline(
          this.#trackOriginalWork(this.#client.disconnectSession(sourceId)),
          remaining,
        );
      }
      catch (error) { effectError ??= error; }
    }
    this.#convergeOperations();
    await this.#reconcileCleanupResult({kind: "management", entry,
      failureCode: effectError === undefined ? "runtime_state_unavailable" : failureCodeFor(effectError)});
  }

  async #reconcileCleanupResult(input: CleanupResultInput): Promise<void> {
    const effect = this.#effect;
    const priorCleanup = this.#cleanupRecovery;
    this.#invalidateAuthority("reconciling");
    const stable = await this.#readStableObservation();
    if (stable.status === "stale") return;
    if (this.#closing || this.#closed || effect !== this.#effect || priorCleanup !== this.#cleanupRecovery) return;
    let evaluated: EvaluatedObservation | undefined;
    if (stable.status === "available") {
      try { evaluated = this.#convergeObservation(stable.observation, input.kind === "expiry" ? "expired" : "disconnected", true, stable); }
      catch { /* Failed publication retains the independent product cause. */ }
    }
    if (evaluated === undefined || !this.#isCompleteEmpty(evaluated)) {
      // SDK settlement alone never proves the complete empty postcondition.
      this.#cleanupRecovery = input.kind === "management"
        ? {kind: "management", operationId: input.entry.operationId}
        : {kind: "expiry", sourceId: input.source.sourceId};
      try { this.#closeAuthority("observation_unavailable"); }
      catch { /* Exact cleanup correlation and product uncertainty remain closed in memory. */ }
      if (input.kind === "management") this.#commitPostEffect(input.entry, () => this.#fail(input.entry,
        evaluated === undefined ? "runtime_state_unavailable" : input.failureCode));
      return;
    }
    if (input.kind === "expiry") return;
    const entry = input.entry;
    if (!isWalletOperationTerminalState(entry.state)) {
      if (entry.terminationIntent !== undefined) {
        this.#commitPostEffect(entry, () => this.#terminal(entry, entry.terminationIntent!));
      } else {
        this.#commitPostEffect(entry, () => this.#complete(entry, {
          kind: "disconnected",
          connectionRevision: this.#authority.record.revision,
        }));
      }
    }
  }

  #operationValue(entry: OperationEntry): WalletManagementOperation {
    return parseWalletManagementOperation({
      contractVersion: "1",
      domain: "wallet",
      operationId: entry.operationId,
      kind: entry.kind,
      initiatedBy: entry.initiatedBy,
      review: entry.review,
      state: entry.state,
      terminationTarget: entry.state === "cancelling" ? entry.terminationIntent : null,
      result: entry.result,
      failure: entry.failure,
      peerRefusalCode: entry.peerRefusalCode,
    });
  }

  #entryFromOperation(operation: WalletManagementOperation): OperationEntry {
    return {
      operationId: operation.operationId,
      kind: operation.kind,
      initiatedBy: operation.initiatedBy,
      review: operation.review,
      connectionRevision: operation.review.precondition.connectionRevision,
      actionExpiresAt: operation.review.actionExpiresAt,
      state: operation.state,
      result: operation.result,
      failure: operation.failure,
      peerRefusalCode: operation.peerRefusalCode,
      ...(operation.state === "cancelling" && operation.terminationTarget !== null
        ? { terminationIntent: operation.terminationTarget }
        : {}),
      cancellation: createCancellationSignal(),
    };
  }

  #entry(operationId: string): OperationEntry {
    const cached = this.#operations.get(operationId);
    if (cached !== undefined) return cached;
    const operation = this.#wallet.operations.read(operationId);
    if (operation === null) throw new WalletOperationError("wallet_operation_not_found");
    return this.#entryFromOperation(operation);
  }

  #syncEntry(entry: OperationEntry, operation: WalletManagementOperation): void {
    entry.state = operation.state;
    entry.result = operation.result;
    entry.failure = operation.failure;
    entry.peerRefusalCode = operation.peerRefusalCode;
    if (operation.state === "cancelling" && operation.terminationTarget !== null) {
      entry.terminationIntent = operation.terminationTarget;
    } else {
      delete entry.terminationIntent;
    }
  }

  #transition(
    entry: OperationEntry,
    state: WalletOperationState,
    input: Readonly<{
      terminationTarget?: "cancelled" | "expired";
      result?: WalletOperationResult;
      failure?: WalletOperationFailure;
      peerRefusalCode?: WalletPeerRefusalCode;
    }> = {},
  ): WalletManagementOperation {
    if (this.#inheritedEntry === entry && (this.#lifecycleSignal.aborted || this.#closing || this.#closed)) throw new WalletOperationError("request_aborted");
    if (isWalletOperationTerminalState(entry.state)) return this.#operationValue(entry);
    const previousState = entry.state as WalletNonterminalManagementOperation["state"];
    const next = parseWalletManagementOperation({
      contractVersion: "1",
      domain: "wallet",
      operationId: entry.operationId,
      kind: entry.kind,
      initiatedBy: entry.initiatedBy,
      review: entry.review,
      state,
      terminationTarget: state === "cancelling" ? input.terminationTarget : null,
      result: state === "completed" ? input.result : null,
      failure: state === "failed" ? input.failure : null,
      peerRefusalCode: state === "rejected" ? input.peerRefusalCode : null,
    });
    const command: WalletOperationTransitionCommand = {
      operationId: entry.operationId,
      reviewDigest: entry.review.reviewDigest,
      expectedState: previousState,
      connectionRevision: entry.connectionRevision,
      operation: next,
    };
    let stored: WalletManagementOperation;
    try { stored = this.#wallet.operations.transition(command); }
    catch (error) { this.#operationCandidate = command; this.#blockOperationPersistence(entry); throw error; }
    this.#syncEntry(entry, stored);
    if (isWalletOperationTerminalState(stored.state)) this.#finishTerminal(entry);
    return stored;
  }

  #setState(
    entry: OperationEntry,
    state: WalletOperationState,
    terminationTarget?: "cancelled" | "expired",
  ): void {
    this.#transition(entry, state, { ...(terminationTarget === undefined ? {} : { terminationTarget }) });
  }

  #complete(entry: OperationEntry, result: WalletOperationResult): void {
    this.#transition(entry, "completed", { result });
  }

  #reject(entry: OperationEntry, code: WalletPeerRefusalCode): void {
    this.#transition(entry, "rejected", { peerRefusalCode: code });
  }

  #fail(entry: OperationEntry, code: WalletOperationFailureCode): void {
    this.#transition(entry, "failed", { failure: operationFailureFor(code) });
  }

  #failIfNonterminal(entry: OperationEntry, code: WalletOperationFailureCode): void {
    if (!isWalletOperationTerminalState(entry.state)) this.#fail(entry, code);
  }

  #terminal(entry: OperationEntry, state: "cancelled" | "expired"): void {
    this.#transition(entry, state);
  }

  #finishTerminal(entry: OperationEntry): void {
    if (this.#inheritedEntry === entry) this.#inheritedEntry = undefined;
    entry.qr = undefined;
    this.#persistenceBlockedOperations.delete(entry.operationId);
    this.#operations.delete(entry.operationId);
    this.#scheduleConvergence();
  }

  #convergeOperations(now: UtcTimestamp = this.#now()): void {
    const current = Date.parse(now);
    for (const entry of this.#operations.values()) {
      if (
        isWalletOperationTerminalState(entry.state) ||
        this.#inheritedEntry === entry ||
        this.#persistenceBlockedOperations.has(entry.operationId) ||
        Date.parse(entry.actionExpiresAt) > current
      ) continue;
      if (entry.terminationIntent !== undefined) continue;
      if (entry.kind === "connect") {
        try { this.#setState(entry, "cancelling", "expired"); }
        catch {
          this.#blockOperationPersistence(entry);
          continue;
        }
        entry.qr = undefined;
        try { this.#closeAuthority("reconciling", false); }
        catch { /* The in-memory authority was closed before the durable attempt. */ }
        entry.cancellation.request();
      }
    }
    this.#scheduleConvergence();
  }

  #scheduleConvergence(): void {
    if (this.#operationWake !== undefined) clearTimeout(this.#operationWake);
    this.#operationWake = undefined;
    if (this.#lifecycleSignal.aborted || this.#closing || this.#closed) return;
    const now = Date.parse(this.#now());
    let next: number | undefined;
    for (const entry of this.#operations.values()) {
      const candidate = !isWalletOperationTerminalState(entry.state) &&
        this.#inheritedEntry !== entry &&
        !this.#persistenceBlockedOperations.has(entry.operationId) &&
        entry.kind === "connect" && entry.terminationIntent === undefined
        ? entry.actionExpiresAt
        : undefined;
      if (candidate === undefined) continue;
      const timestamp = Date.parse(candidate);
      if (next === undefined || timestamp < next) next = timestamp;
    }
    const session = this.#pendingExpiry ?? this.#authority.sessionAttribution;
    if (this.#inheritedEntry === undefined && session !== undefined && (this.#pendingExpiry !== undefined || this.#authority.record.connection.status === "connected") &&
      this.#effect === undefined && this.#originalWork.size === 0 && this.#productRecovery === null && this.#cleanupRecovery === null &&
      this.#persistenceBlockedOperations.size === 0 &&
      this.#expiryCleanupSourceId !== session.source.sourceId) {
      const expiry = Date.parse(session.connection.expiresAt);
      if (next === undefined || expiry < next) next = expiry;
    }
    if (next === undefined) return;
    const wake = setTimeout(async () => {
      if (this.#operationWake === wake) this.#operationWake = undefined;
      if (this.#lifecycleSignal.aborted || this.#closing || this.#closed) return;
      try { await this.#convergePublicState(); }
      catch { /* Retain closed authority and the stored predecessor on failure. */ }
      finally {
        try { this.#scheduleConvergence(); }
        catch { this.#invalidateAuthority("observation_unavailable"); }
      }
    }, Math.min(maximumTimerDelayMilliseconds, Math.max(0, next - now)));
    unrefTimer(wake);
    this.#operationWake = wake;
  }

  async #reconcileDurableOperation(): Promise<void> {
    const entry = this.#inheritedEntry;
    if (entry === undefined || this.#lifecycleSignal.aborted || this.#closing || this.#closed) return;
    const availability = this.#getAvailability!();
    if (availability === "acquiring") return;
    if (availability === "unavailable") {
      this.#cleanupRecovery = {kind: "management", operationId: entry.operationId};
      try { this.#closeAuthority("observation_unavailable"); }
      catch { /* Both causes remain closed until trusted readmission. */ }
      this.#commitPostEffect(entry, () => this.#fail(entry, "runtime_state_unavailable"));
      return;
    }
    entry.qr = undefined;
    this.#invalidateAuthority("reconciling");
    if (entry.kind === "disconnect") {
      await this.#reconcileCleanupResult({kind: "management", entry, failureCode: "runtime_state_unavailable"});
      return;
    }
    const first = await this.#readStableObservation();
    if (first.status === "stale") return;
    if (first.status === "unavailable") {
      if (this.#lifecycleSignal.aborted || this.#closing || this.#closed) return;
      this.#cleanupRecovery = {kind: "management", operationId: entry.operationId};
      try { this.#closeAuthority("observation_unavailable"); }
      catch { /* Preserve the exact cleanup correlation and product cause. */ }
      this.#commitPostEffect(entry, () => this.#fail(entry, "runtime_state_unavailable"));
      return;
    }
    let initial: EvaluatedObservation;
    try { initial = this.#convergeObservation(first.observation, "no_session", true, first); }
    catch {
      if (this.#lifecycleSignal.aborted || this.#closing || this.#closed) return;
      this.#commitPostEffect(entry, () => this.#fail(entry, "runtime_state_unavailable"));
      return;
    }
    if (isWalletOperationTerminalState(entry.state)) return;
    const adopted = this.#reviewedConnectSession(entry, initial);
    if (adopted !== undefined && entry.terminationIntent === undefined) {
      this.#commitPostEffect(entry, () => this.#complete(entry, {
        kind: "connected",
        connectionRevision: this.#authority.record.revision,
        connectionId: adopted.connection.connectionId,
      }));
      return;
    }
    if (entry.state === "validating_session" && entry.terminationIntent === undefined &&
        this.#productRecovery === null && this.#cleanupRecovery === null && this.#originalWork.size === 0 &&
        this.#classifyConnectScope(entry, initial).status === "partial") {
      this.#commitPostEffect(entry, () => this.#fail(entry, "wallet_session_unusable"));
      return;
    }
    if (entry.terminationIntent === undefined) {
      if (!this.#commitPostEffect(entry, () => this.#setState(entry, "cancelling", "expired"))) {
        return;
      }
    }
    await this.#reconcileConnectEffect(entry, {
      kind: "failed",
      failureCode: "runtime_state_unavailable",
    });
  }

  #evaluateObservation(
    observation: WalletConnectStableObservation,
    emptyReason: "no_session" | "expired" | "disconnected",
    blocked: boolean,
  ): EvaluatedObservation {
    const sessions = Object.freeze(observation.sessions.map((session) =>
      admitWalletSession(session, this.#requirements, this.#now())));
    let connection: WalletConnectionData;
    let sessionSource: WalletSessionSource | undefined;
    if (observation.proposalCount !== 0 && sessions.length === 0) connection = unknownConnection("reconciling");
    else if (sessions.length === 0) connection = disconnectedConnection(emptyReason);
    else if (observation.proposalCount !== 0 || sessions.length !== 1 || sessions[0]?.status !== "valid" ||
      blocked || sessions.some((session) => this.#revalidationSources.has(session.source.sourceId))) {
      connection = parseCapabilityDataAt(walletConnectionCapability, {status: "unresolved", sessionCount: String(sessions.length)}, this.#now());
    } else { connection = sessions[0].connection; sessionSource = sessions[0].source; }
    return Object.freeze({observation, sessions, connection, ...(sessionSource === undefined ? {} : {sessionSource})});
  }

  async #readStableObservation(signal?: AbortSignal): Promise<StableRead> {
    for (;;) {
      const epoch = this.#observationEpoch;
      const effect = this.#effect;
      const product = this.#productRecovery;
      const cleanup = this.#cleanupRecovery;
      const connectionRevision = this.#authority.record.revision;
      const stopped = (): boolean => this.#lifecycleSignal.aborted || this.#closing || this.#closed || signal?.aborted === true;
      const stale = (): boolean => stopped() || epoch !== this.#observationEpoch || effect !== this.#effect ||
        product !== this.#productRecovery || cleanup !== this.#cleanupRecovery || connectionRevision !== this.#authority.record.revision;
      if (stopped()) return Object.freeze({status: "stale"});
      let observation: WalletConnectStableObservation | undefined;
      try { observation = await this.#client.observe(signal); }
      catch { /* Failure is classified only after the owning tuple is checked. */ }
      if (stale()) {
        if (!stopped() && effect === this.#effect && this.#reconcilePending &&
          (this.#inheritedEntry !== undefined || effect !== undefined)) {
          // Consume one wake already admitted during this read; do not repeat its SDK effect.
          this.#reconcilePending = false;
          continue;
        }
        return Object.freeze({status: "stale"});
      }
      if (observation !== undefined) return Object.freeze({status: "available", observation, epoch, effect,
        productRecovery: product, cleanupRecovery: cleanup, connectionRevision});
      try { this.#closeAuthority("observation_unavailable"); }
      catch { /* Store admission retains the independent product cause. */ }
      return Object.freeze({status: "unavailable"});
    }
  }

  #convergeObservation(
    observation: WalletConnectStableObservation,
    emptyReason: "no_session" | "expired" | "disconnected",
    allowExpiryCleanup = true,
    read?: Extract<StableRead, {status: "available"}>,
  ): EvaluatedObservation {
    if (this.#lifecycleSignal.aborted || this.#closing || this.#closed || (read !== undefined && (read.epoch !== this.#observationEpoch ||
        read.effect !== this.#effect || read.productRecovery !== this.#productRecovery || read.cleanupRecovery !== this.#cleanupRecovery ||
        read.connectionRevision !== this.#authority.record.revision))) throw new WalletOperationError("runtime_state_unavailable");
    if (this.#cleanupRecovery !== null &&
        JSON.stringify(this.#authority.record.cleanupRecovery) !== JSON.stringify(this.#cleanupRecovery)) {
      // Readmission first records an exact cause whose earlier write was uncertain.
      this.#closeAuthority("observation_unavailable");
    }
    const previous = this.#authority;
    const presentSources = Object.freeze([...new Set(observation.sessions.map((session) => session.source.sourceId))].sort(compareCodePointSequences));
    const present = new Set(presentSources);
    const nextLatches = new Set([...this.#revalidationSources].filter((source) => present.has(source)));
    const attribution = previous.sessionAttribution;
    const previousExpiry = this.#pendingExpiry ?? attribution;
    const refreshed = previousExpiry === undefined ? undefined : observation.sessions.find((session) => session.source.sourceId === previousExpiry.source.sourceId);
    const admittedRefresh = refreshed === undefined ? undefined : admitWalletSession(refreshed, this.#requirements, this.#now());
    const extended = admittedRefresh?.status === "valid" && previousExpiry !== undefined &&
      Date.parse(admittedRefresh.connection.expiresAt) > Date.parse(previousExpiry.connection.expiresAt);
    if (extended) this.#pendingExpiry = undefined;
    if (attribution !== undefined && present.has(attribution.source.sourceId) &&
        !extended && Date.parse(attribution.connection.expiresAt) <= Date.parse(this.#now())) this.#pendingExpiry = attribution;
    if (this.#pendingExpiry !== undefined && !present.has(this.#pendingExpiry.source.sourceId)) {
      this.#pendingExpiry = undefined;
      this.#expiryCleanupSourceId = undefined;
    }
    const priorProduct = this.#productRecovery;
    const priorCleanup = this.#cleanupRecovery;
    let transition: WalletOperationTransitionCommand | undefined;
    const empty = observation.proposalCount === 0 && observation.sessions.length === 0;
    if (empty && this.#originalWork.size === 0 && this.#cleanupRecovery?.kind === "management" &&
      this.#effect?.operationId === this.#cleanupRecovery.operationId) this.#cleanupRecovery = null;
    if (this.#effect === undefined && this.#originalWork.size === 0 && !this.#recovering) {
      this.#recovering = true;
      try {
        if (this.#cleanupRecovery !== null && empty) this.#cleanupRecovery = null;
        if (this.#productRecovery !== null) {
          let current = this.#wallet.projection.read();
          if (current.productRecovery === null) {
            current = this.#wallet.projection.replace(current.revision, unknownConnection("observation_unavailable"),
              this.#productRecovery, this.#cleanupRecovery, this.#now(), [...this.#revalidationSources].sort(compareCodePointSequences), null);
            this.#authority = Object.freeze({...this.#authority, record: current});
          }
          if (this.#productRecovery.operationId !== null) {
            const stored = this.#wallet.operations.read(this.#productRecovery.operationId);
            if (stored === null) throw new WalletOperationError("runtime_state_unavailable");
            if (!isWalletOperationTerminalState(stored.state)) {
              if (!allowExpiryCleanup) throw new WalletOperationError("runtime_state_unavailable");
              transition = this.#recoveryTransition(stored as WalletNonterminalManagementOperation, observation, nextWalletLocalRevision(current.revision));
            }
          }
          this.#productRecovery = null;
        }
      } catch {
        this.#productRecovery = priorProduct;
        this.#cleanupRecovery = priorCleanup;
      } finally { this.#recovering = false; }
    }
    const blocked = this.#productRecovery !== null || this.#cleanupRecovery !== null || this.#pendingExpiry !== undefined;
    const reason = empty && previous.record.connection.status === "disconnected" ? previous.record.connection.reason : emptyReason;
    const oldLatches = new Set(this.#revalidationSources);
    this.#revalidationSources.clear();
    for (const source of nextLatches) this.#revalidationSources.add(source);
    const evaluated = this.#evaluateObservation(observation, reason, blocked);
    const sessionAttribution = evaluated.connection.status === "connected" && evaluated.sessionSource !== undefined
      ? Object.freeze({source: evaluated.sessionSource, connection: evaluated.connection})
      : attribution !== undefined && present.has(attribution.source.sourceId) ? attribution : undefined;
    try {
      const record = this.#commitAuthority(evaluated.connection, sessionAttribution, presentSources, transition);
      if (transition !== undefined) {
        const stored = this.#wallet.operations.read(transition.operationId);
        if (stored === null || !isWalletOperationTerminalState(stored.state)) throw new WalletOperationError("runtime_state_unavailable");
        const entry = this.#operations.get(stored.operationId);
        if (entry !== undefined) { this.#syncEntry(entry, stored); this.#finishTerminal(entry); }
      }
      if (priorProduct !== null && record.productRecovery === null) {
        if (priorProduct.operationId !== null) this.#persistenceBlockedOperations.delete(priorProduct.operationId);
        this.#operationCandidate = undefined;
      }
    } catch (error) {
      this.#productRecovery = priorProduct?.operationId !== null && priorProduct?.operationId !== undefined
        ? priorProduct : this.#productRecovery ?? priorProduct ?? {operationId: null};
      this.#cleanupRecovery = priorCleanup;
      this.#revalidationSources.clear();
      for (const source of oldLatches) this.#revalidationSources.add(source);
      this.#latchProjectionFailure(previous.record);
      throw error;
    }
    this.#observedSessionSourceIds = presentSources;
    this.#observedDisconnectTargets = Object.freeze(evaluated.sessions.map((session): WalletDisconnectTarget =>
      session.status === "invalid" ? {status: "unavailable", sourceId: session.source.sourceId, reason: session.reason} :
      this.#revalidationSources.has(session.source.sourceId) ? {status: "unavailable", sourceId: session.source.sourceId, reason: "revalidation_required"} :
      {status: "available", sourceId: session.source.sourceId, connection: session.connection})
      .sort((left, right) => compareCodePointSequences(left.sourceId, right.sourceId)));
    this.#observedProposalCount = observation.proposalCount;
    if (!allowExpiryCleanup && this.#inheritedEntry !== undefined) this.#scheduleReconcile();
    if (allowExpiryCleanup && this.#inheritedEntry === undefined && this.#pendingExpiry !== undefined && this.#effect === undefined && this.#originalWork.size === 0 &&
        this.#productRecovery === null && this.#cleanupRecovery === null) this.#startExpiryCleanup(this.#pendingExpiry.source);
    this.#scheduleConvergence();
    return evaluated;
  }

  #recoveryTransition(stored: WalletNonterminalManagementOperation, observation: WalletConnectStableObservation,
    revision: UnsignedDecimal): WalletOperationTransitionCommand {
    const candidate = this.#operationCandidate;
    if (candidate !== undefined && candidate.operationId === stored.operationId && candidate.expectedState === stored.state &&
        candidate.reviewDigest === stored.review.reviewDigest && isWalletOperationTerminalState(candidate.operation.state)) return candidate;
    const evaluated = this.#evaluateObservation(observation, "no_session", false);
    const entry = this.#entryFromOperation(stored);
    const scope = this.#classifyConnectScope(entry, evaluated);
    const empty = observation.proposalCount === 0 && observation.sessions.length === 0;
    let state: WalletOperationState = "failed";
    let result: WalletOperationResult | null = null;
    let failure: WalletOperationFailure | null = operationFailureFor("runtime_state_unavailable");
    if (stored.kind === "connect" && scope.status === "matched" && stored.terminationTarget === null) {
      state = "completed"; failure = null;
      result = {kind: "connected", connectionRevision: revision, connectionId: scope.session.connection.connectionId};
    } else if (stored.kind === "disconnect" && empty) {
      state = "completed"; failure = null; result = {kind: "disconnected", connectionRevision: revision};
    } else if (stored.kind === "connect" && empty && stored.terminationTarget !== null) {
      state = stored.terminationTarget; failure = null;
    } else if (stored.state === "validating_session" && stored.terminationTarget === null && scope.status === "partial") {
      failure = operationFailureFor("wallet_session_unusable");
    } else if (!empty) this.#cleanupRecovery = {kind: "management", operationId: stored.operationId};
    const operation = parseWalletManagementOperation({...stored, state, terminationTarget: null, result, failure, peerRefusalCode: null});
    return {operationId: stored.operationId, reviewDigest: stored.review.reviewDigest, expectedState: stored.state,
      connectionRevision: stored.review.precondition.connectionRevision, operation};
  }

  #commitAuthority(connection: WalletConnectionData, sessionAttribution: SessionAttribution | undefined,
    observedSourceIds: readonly string[] | null = null, recoveryTransition?: WalletOperationTransitionCommand): WalletConnectionRecord {
    if (this.#lifecycleSignal.aborted || this.#closing || this.#closed) throw new WalletOperationError("runtime_state_unavailable");
    if (connection.status === "connected" && (this.#productRecovery !== null || this.#cleanupRecovery !== null ||
      sessionAttribution === undefined || !sameConnection(connection, sessionAttribution.connection))) {
      throw new TypeError("Wallet connection facts and execution closure must be admitted together.");
    }
    const previous = this.#authority;
    let current: WalletConnectionRecord;
    try { current = this.#wallet.projection.read(); }
    catch (error) { this.#latchProjectionFailure(previous.record); throw error; }
    const sameRecovery = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
    const latches = [...this.#revalidationSources].sort(compareCodePointSequences);
    const preferences = observedSourceIds === null ? [] : [this.#requirements.chain.chainId, ...(this.#requirements.additionalChains ?? [])].map(chainId => this.#wallet.projection.readPreference(chainId));
    const lostPermission = observedSourceIds !== null && (
      [...this.#permissions.values()].some((entry) => !observedSourceIds.includes(entry.connectionId)) ||
      preferences.some(preference => preference.connectionId !== null && !observedSourceIds.includes(preference.connectionId)));
    const sourceChanged = sessionAttribution?.source.sourceId !== previous.sessionAttribution?.source.sourceId;
    const unchanged = !sourceChanged && !lostPermission && recoveryTransition === undefined && sameConnection(current.connection, connection) &&
      sameRecovery(current.productRecovery, this.#productRecovery) && sameRecovery(current.cleanupRecovery, this.#cleanupRecovery) &&
      JSON.stringify(current.revalidationSourceIds) === JSON.stringify(latches);
    let record = current;
    if (!unchanged) {
      try { record = this.#wallet.projection.replace(current.revision, connection, this.#productRecovery, this.#cleanupRecovery,
        this.#now(), latches, observedSourceIds, recoveryTransition); }
      catch (error) {
        const after = this.#wallet.projection.read();
        if (after.revision === current.revision || !sameConnection(after.connection, connection) ||
          !sameRecovery(after.productRecovery, this.#productRecovery) || !sameRecovery(after.cleanupRecovery, this.#cleanupRecovery) ||
          JSON.stringify(after.revalidationSourceIds) !== JSON.stringify(latches)) {
          this.#latchProjectionFailure(after); throw error;
        }
        record = after;
      }
    }
    this.#authority = Object.freeze({status: "available", record, ...(sessionAttribution === undefined ? {} : {sessionAttribution})});
    this.#publishPermissions(record, observedSourceIds);
    return record;
  }

  #publishPermissions(record: WalletConnectionRecord, observedSourceIds: readonly string[] | null): void {
    if (observedSourceIds !== null) for (const [key, entry] of this.#permissions) {
      if (!observedSourceIds.includes(entry.connectionId)) this.#permissions.delete(key);
    }
    if (record.connection.status === "unknown" && record.productRecovery === null && record.cleanupRecovery === null) return;
    if (record.connection.status !== "connected" || record.productRecovery !== null || record.cleanupRecovery !== null) {
      this.#permissions.clear(); return;
    }
    const connection = record.connection;
    const next = new Map<string, Readonly<{connectionId: string; permission: WalletAccountPermission; expiresAt: string; revision: UnsignedDecimal}>>();
    for (const permission of [this.#requirements.chain.chainId, ...(this.#requirements.additionalChains ?? [])].flatMap(chainId => walletAccountPermissions(connection.namespaces, chainId))) {
      const key = deriveCaip10Account(permission.account);
      const previous = this.#permissions.get(key);
      const unchanged = previous !== undefined && previous.connectionId === connection.connectionId && previous.expiresAt === connection.expiresAt &&
        canonicalJsonStringify(previous.permission as unknown as CanonicalJson) === canonicalJsonStringify(permission as unknown as CanonicalJson);
      next.set(key, Object.freeze({connectionId: connection.connectionId, permission, expiresAt: connection.expiresAt,
        revision: unchanged ? previous.revision : record.revision}));
    }
    this.#permissions.clear();
    for (const [key, entry] of next) this.#permissions.set(key, entry);
  }

  #invalidateAuthority(reason: "reconciling" | "observation_unavailable"): void {
    const previous = this.#authority;
    this.#authority = Object.freeze({status: "closed", record: previous.record, reason,
      ...(previous.sessionAttribution === undefined ? {} : {sessionAttribution: previous.sessionAttribution})});
  }

  #closeAuthority(reason: "reconciling" | "observation_unavailable", productFailure = false): void {
    this.#invalidateAuthority(reason);
    if (productFailure) this.#productRecovery ??= {operationId: null};
    const current = this.#authority.record;
    const latches = [...this.#revalidationSources].sort(compareCodePointSequences);
    if (JSON.stringify(current.productRecovery) === JSON.stringify(this.#productRecovery) &&
        JSON.stringify(current.cleanupRecovery) === JSON.stringify(this.#cleanupRecovery) &&
        JSON.stringify(current.revalidationSourceIds) === JSON.stringify(latches)) return;
    if (this.#lifecycleSignal.aborted || this.#closing || this.#closed) return;
    try {
      const latest = this.#wallet.projection.read();
      const record = this.#wallet.projection.replace(latest.revision, unknownConnection(reason), this.#productRecovery,
        this.#cleanupRecovery, this.#now(), latches, null);
      this.#authority = Object.freeze({...this.#authority, status: "closed", record, reason});
      if (this.#productRecovery !== null || this.#cleanupRecovery !== null) this.#permissions.clear();
    } catch (error) { this.#latchProjectionFailure(current); throw error; }
  }

  #latchProjectionFailure(fallback: WalletConnectionRecord): void {
    this.#productRecovery ??= fallback.productRecovery ??
      (this.#operationCandidate === undefined ? {operationId: null} : {operationId: this.#operationCandidate.operationId});
    this.#permissions.clear();
    this.#authority = Object.freeze({status: "closed", record: fallback, reason: "observation_unavailable",
      ...(this.#authority.sessionAttribution === undefined ? {} : {sessionAttribution: this.#authority.sessionAttribution})});
    if (this.#lifecycleSignal.aborted || this.#closing || this.#closed) return;
    try {
      const current = this.#wallet.projection.read();
      const record = this.#wallet.projection.replace(current.revision, unknownConnection("observation_unavailable"),
        this.#productRecovery, this.#cleanupRecovery, this.#now(), [...this.#revalidationSources].sort(compareCodePointSequences), null);
      this.#authority = Object.freeze({...this.#authority, record});
    } catch { /* The unresolved durable outcome never opens in-memory authority. */ }
  }

  #trackOriginalWork<Value>(work: Promise<Value>): Promise<Value> {
    this.#originalWork.add(work);
    const settled = (): void => {
      this.#originalWork.delete(work);
      if (!this.#closing && !this.#closed && (this.#productRecovery !== null || this.#cleanupRecovery !== null)) this.#scheduleReconcile();
    };
    return work.then((value) => { settled(); return value; }, (error: unknown) => { settled(); throw error; });
  }

  async #refreshAfterEffect(): Promise<EvaluatedObservation | "stale" | undefined> {
    const stable = await this.#readStableObservation();
    if (stable.status === "stale") return "stale";
    if (stable.status === "unavailable") return undefined;
    try { return this.#convergeObservation(stable.observation, "no_session", true, stable); }
    catch { return undefined; }
  }

  #isCompleteEmpty(evaluated: EvaluatedObservation): boolean {
    return evaluated.observation.proposalCount === 0 &&
      evaluated.sessions.length === 0 &&
      this.#authority.status === "available" &&
      this.#authority.record.connection.status === "disconnected" &&
      this.#originalWork.size === 0 && this.#productRecovery === null && this.#cleanupRecovery === null;
  }

  async #captureActiveWallet(signal?: AbortSignal): Promise<Readonly<{
    snapshot: ActiveWalletReadSnapshot;
    evidenceAvailable: boolean;
  }>> {
    const now = this.#now();
    const current = this.#authority;
    const expired = current.record.connection.status === "connected" &&
      current.sessionAttribution !== undefined &&
      Date.parse(current.sessionAttribution.connection.expiresAt) <= Date.parse(now);
    if (expired) {
      this.#pendingExpiry = current.sessionAttribution;
      this.#invalidateAuthority(current.status === "closed" ? current.reason : "reconciling");
      this.#scheduleConvergence();
    }
    if (!expired && !this.#lifecycleSignal.aborted && !this.#closing && !this.#closed && this.#effect === undefined) {
      const stable = await this.#readStableObservation(signal);
      if (stable.status === "available" && !signal?.aborted) {
        try { this.#convergeObservation(stable.observation, "no_session", false, stable); }
        catch { this.#invalidateAuthority("observation_unavailable"); }
      }
    }
    const authority = this.#authority;
    if (signal?.aborted || this.#lifecycleSignal.aborted || authority.status === "closed" || this.#closing || this.#closed || this.#effect !== undefined ||
      this.#inheritedEntry !== undefined ||
      this.#reconcilePending || this.#originalWork.size !== 0 ||
      this.#productRecovery !== null) {
      return Object.freeze({
        snapshot: Object.freeze({
          connection: unknownConnection(authority.status === "closed" ? authority.reason : "reconciling"),
          connectionRevision: authority.record.revision,
        }),
        evidenceAvailable: false,
      });
    }
    return Object.freeze({
      snapshot: Object.freeze({
        connection: authority.record.connection,
        connectionRevision: authority.record.revision,
        ...(authority.record.connection.status !== "connected" ||
          authority.sessionAttribution === undefined
          ? {} : { sessionSource: authority.sessionAttribution.source }),
      }),
      evidenceAvailable: true,
    });
  }

  #convergePublicState(): Promise<void> | undefined {
    if (this.#reconciliationWork !== undefined) return this.#reconciliationWork;
    if (this.#lifecycleSignal.aborted || this.#closing || this.#closed) return;
    this.#convergeOperations();
    if (this.#effect !== undefined) return;
    const connection = this.#authority.record.connection;
    const connectionExpired = this.#pendingExpiry !== undefined || (this.#authority.status === "available" &&
      connection.status === "connected" && Date.parse(connection.expiresAt) <= Date.parse(this.#now()));
    if (this.#inheritedEntry === undefined && !this.#reconcilePending && this.#authority.status === "available" && !connectionExpired) {
      return;
    }
    let resolveWork!: () => void;
    let rejectWork!: (error: unknown) => void;
    const work = new Promise<void>((resolve, reject) => {
      resolveWork = resolve;
      rejectWork = reject;
    });
    this.#reconciliationWork = work;
    queueMicrotask(async () => {
      let failure: Readonly<{error: unknown}> | undefined;
      try {
        do {
          this.#reconcilePending = false;
          if (this.#lifecycleSignal.aborted || this.#closing || this.#closed || this.#effect !== undefined) break;
          if (this.#inheritedEntry !== undefined) await this.#reconcileDurableOperation();
          else {
            const stable = await this.#readStableObservation();
            if (stable.status === "available") this.#convergeObservation(stable.observation, "no_session", true, stable);
          }
        } while (this.#reconcilePending);
      } catch (error) {failure = {error};}
      finally {
        // Release this owner and settle its shared completion together, after the last wake check.
        if (this.#reconciliationWork === work) this.#reconciliationWork = undefined;
        if (failure === undefined) resolveWork();
        else rejectWork(failure.error);
      }
    });
    return work;
  }

  #startExpiryCleanup(source: WalletSessionSource): void {
    if (this.#lifecycleSignal.aborted || this.#inheritedEntry !== undefined || this.#effect !== undefined || this.#expiryCleanupSourceId === source.sourceId) return;
    this.#closeAuthority("reconciling", false);
    this.#expiryCleanupSourceId = source.sourceId;
    this.#launchEffect(undefined, async () => {
      try { await this.#trackOriginalWork(this.#client.disconnectSession(source.sourceId)); }
      catch { /* The shared result owner proves the postcondition independently. */ }
      await this.#reconcileCleanupResult({kind: "expiry", source});
    });
  }

  #onClientEvent(event: WalletConnectClientEvent): void {
    if (this.#lifecycleSignal.aborted || this.#closed || this.#closing) return;
    this.#observationEpoch += 1;
    try {
      if (event.kind === "observation_changed") {
        this.#closeAuthority("reconciling", false);
        this.#scheduleReconcile();
        return;
      }
      if (event.kind === "identity_unattributed") {
        this.#closeAuthority("reconciling", false);
        this.#scheduleReconcile();
        return;
      }
      const attributed = this.#observedSessionSourceIds.includes(event.sessionSourceId) ||
        this.#authority.sessionAttribution?.source.sourceId === event.sessionSourceId;
      if (event.kind === "identity_invalid" && attributed) {
        this.#revalidationSources.add(event.sessionSourceId);
        for (const [key, permission] of this.#permissions) if (permission.connectionId === event.sessionSourceId) this.#permissions.delete(key);
      }
      this.#closeAuthority("reconciling", false);
      this.#scheduleReconcile();
    } catch {
      try { this.#closeAuthority("observation_unavailable", true); }
      catch { /* The in-memory authority remains closed. */ }
    }
  }

  #scheduleReconcile(): void {
    if (this.#lifecycleSignal.aborted || this.#closing || this.#closed) return;
    this.#reconcilePending = true;
    if (this.#reconcileScheduled) return;
    this.#reconcileScheduled = true;
    queueMicrotask(async () => {
      this.#reconcileScheduled = false;
      if (this.#lifecycleSignal.aborted || this.#closing || this.#closed || !this.#reconcilePending) return;
      try { await this.#convergePublicState(); }
      catch { /* The authority owner already closed the failed projection. */ }
    });
  }

  #launchEffect(
    operationId: string | undefined,
    run: () => Promise<void>,
  ): void {
    if (this.#effect !== undefined) throw new WalletOperationError("state_conflict");
    let effect!: ActiveEffect;
    const work = Promise.resolve().then(run).catch(async (error: unknown) => {
      if (this.#closing || this.#closed) return;
      if (operationId !== undefined) this.#cleanupRecovery = {kind: "management", operationId};
      else if (this.#expiryCleanupSourceId !== undefined) this.#cleanupRecovery = {kind: "expiry", sourceId: this.#expiryCleanupSourceId};
      try { this.#closeAuthority("observation_unavailable"); }
      catch { /* The in-memory authority remains closed. */ }
      if (operationId !== undefined) {
        const entry = this.#operations.get(operationId);
        if (entry !== undefined && !isWalletOperationTerminalState(entry.state)) {
          if (entry.kind === "connect") {
            await this.#reconcileConnectEffect(entry, {
              kind: "failed",
              failureCode: failureCodeFor(error),
            });
          } else {
            this.#commitPostEffect(entry, () => this.#fail(entry, failureCodeFor(error)));
          }
        }
      }
      if (operationId === undefined || !this.#persistenceBlockedOperations.has(operationId)) {
        this.#reconcilePending = true;
      }
    }).finally(() => {
      if (this.#effect === effect) this.#effect = undefined;
      if (this.#closing || this.#closed) return;
      if (this.#reconcilePending || this.#productRecovery !== null || this.#cleanupRecovery !== null) this.#scheduleReconcile();
      this.#scheduleConvergence();
    });
    effect = {
      ...(operationId === undefined ? {} : { operationId }),
      work,
    };
    this.#effect = effect;
    this.#scheduleConvergence();
  }

  #assertOpen(): void {
    if (this.#lifecycleSignal.aborted || this.#closing || this.#closed) throw new WalletOperationError("runtime_state_unavailable");
  }

  #now(): UtcTimestamp {
    return this.#wallet.capabilityAuthority.clock.now();
  }

  async #performClose(): Promise<void> {
    if (this.#operationWake !== undefined) {
      clearTimeout(this.#operationWake);
      this.#operationWake = undefined;
    }
    const storedActive = this.#wallet.operations.readActive();
    if (storedActive !== null && storedActive.kind === "connect") {
      const active = this.#operations.get(storedActive.operationId) ??
        this.#entryFromOperation(storedActive);
      active.qr = undefined;
      if (
        this.#inheritedEntry !== active &&
        !this.#persistenceBlockedOperations.has(active.operationId) &&
        ["starting_connection", "awaiting_wallet_approval", "validating_session"].includes(active.state)
      ) {
        try { this.#setState(active, "cancelling", "expired"); }
        catch { this.#blockOperationPersistence(active); }
        active.cancellation.request();
      }
    }
    const previous = this.#authority;
    this.#authority = Object.freeze({
      status: "closed",
      record: previous.record,
      reason: "reconciling",
      ...(previous.sessionAttribution === undefined
        ? {}
        : { sessionAttribution: previous.sessionAttribution }),
    });
    const containment = this.#client.contain();
    if (this.#effect !== undefined) {
      try { await withDeadline(this.#effect.work, effectSettlementMilliseconds); }
      catch { /* Operating-system teardown contains external work that cannot be drained. */ }
    }
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    await containment;
    if (this.#reconciliationWork !== undefined) {
      try { await this.#reconciliationWork; }
      catch { /* Cleanup joins reconciliation without treating its admitted failure as release failure. */ }
    }
  }
}

export const createWalletCoordinator = (input: {
  readonly client: WalletConnectClientPort;
  readonly wallet: WalletOwnerBootstrapPort;
  readonly lifecycleSignal: AbortSignal;
}): Promise<WalletCoordinator> => WalletCoordinator.create(input);
