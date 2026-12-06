import {RuntimeOperationError, StoredRowReadError} from "../../../src/runtime/errors.js";
import {PresentationWorkBudget} from "../../../src/interfaces/presentation-work.js";
import Database from "better-sqlite3";
import {mkdtemp, rm} from "node:fs/promises";
import {createRequire} from "node:module";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import type {CallToolResult} from "@modelcontextprotocol/sdk/types.js";
import {canonicalJsonStringify, captureCanonicalJson, createCanonicalClock, parseUtcTimestamp} from "../../../src/core/index.js";
import {createOwnerInstanceId} from "../../../src/runtime/runtime-identity.js";
import {ProductDatabase} from "../../../src/runtime/database.js";
import {PresentationCardApplication} from "../../../src/interfaces/mcp-app/card-application.js";
import {cardControlContracts, cardPresentationMetadataKey, presentationCardMetadataKey, serializeCardActionPresentation, type CardRecord} from "../../../src/interfaces/mcp-app/card-contract.js";
import {cardToolContracts} from "../../../src/interfaces/mcp-app/card-tool-contracts.js";
import {operationToolContracts} from "../../../src/interfaces/operation-tool-contracts.js";
import {walletAccountToolContracts} from "../../../src/interfaces/wallet-account-tool-contracts.js";
import {withCardReference} from "../../../src/interfaces/mcp-app/server.js";
import {canonicalBase64FromBytes, createWalletOperationQrMetadata, snapshotIdFromUri, walletOperationQrMetadataKey} from "../../../src/interfaces/mcp-app/contracts.js";
import {mountCard, createCardOpenRequestId} from "../../../src/interfaces/mcp-app/view/card-lifecycle.js";
import {admitPresentationToolResult, type PresentationViewApp} from "../../../src/interfaces/mcp-app/view/lifecycle.js";
import {readWalletReviewTargets, walletObservationMilliseconds} from "../../../src/interfaces/mcp-app/view/operation-lifecycle.js";
import {createPresentationSnapshot} from "../../../src/runtime/presentation-snapshot-server.js";
import {presentationSnapshotLimits} from "../../../src/runtime/presentation-snapshot.js";
import {CardDomainError, type CardDomains} from "../../../src/interfaces/mcp-app/card-sources.js";
import {CardError} from "../../../src/interfaces/mcp-app/card-errors.js";
import {parseWalletManagementOperation, parseWalletReview, walletReviewDigest, type WalletNonterminalManagementOperation, type WalletManagementOperation} from "../../../src/wallet/contracts.js";
import {walletAccountSelectionSchema} from "../../../src/wallet/account-selection-contract.js";
import {walletConnectionDataSchema} from "../../../src/wallet/connection-contract.js";
import {walletDisconnectTargetSchema} from "../../../src/wallet/operation-contract.js";
import {evmAccountIdentitySchema} from "../../../src/evm/identities.js";
import {WalletOperationError, createWalletFailure} from "../../../src/wallet/operation-error.js";
import {normalizeWalletError} from "../../../src/wallet/errors.js";
import {stockTokenTradeHistoryUnavailableFixture} from "../stock-token-trade-history-fixture.js";

const createdAt = "2026-08-12T00:00:00.000Z";
const operationId = Buffer.alloc(32, 17).toString("base64url");
const connectionId = `wallet-session:${"A".repeat(43)}`;
const chainId = "eip155:4663";
const accounts = ["11", "22"].map((part) => evmAccountIdentitySchema.parse({chainId, address: `0x${part.repeat(20)}`}));
const connectionFor = (eligible: typeof accounts) => walletConnectionDataSchema.parse({status: "connected", connectionId, expiresAt: "2026-08-13T00:00:00.000Z",
  namespaces: [{key: "eip155", accounts: eligible.map((account) => `${chainId}:${account.address}`),
    methods: ["eth_sendTransaction"], events: ["accountsChanged", "chainChanged"]}]});
const connection = connectionFor(accounts);
const actionButton = (label: string) => [...document.querySelectorAll("button")].find(button => button.textContent === label);
const qr = {size: 21, rows: Array.from({length: 21}, (_, index) => index === 0 ? `1${"0".repeat(20)}` : "0".repeat(21))};
const cleanup: (() => Promise<void>)[] = [];
const {JSDOM} = createRequire(import.meta.url)("jsdom") as {JSDOM: new (html: string) => {window: Pick<Window, "document" | "close"> & {HTMLElement: typeof HTMLElement; Event: typeof Event}}};
let dom: InstanceType<typeof JSDOM>;
const setVisibility = (visibility: DocumentVisibilityState) => {
  Object.defineProperty(dom.window.document, "visibilityState", {configurable: true, value: visibility});
  dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"));
};
beforeEach(() => {vi.useFakeTimers(); vi.setSystemTime(new Date(createdAt)); dom = new JSDOM("<!doctype html><body></body>");
  setVisibility("visible");
  vi.stubGlobal("document", dom.window.document); vi.stubGlobal("HTMLElement", dom.window.HTMLElement); vi.stubGlobal("Event", dom.window.Event);});
afterEach(async () => {for (const close of cleanup.splice(0).reverse()) await close(); dom.window.close(); vi.unstubAllGlobals(); vi.useRealTimers();});
const unexpected = async (): Promise<never> => {throw new Error("Unexpected domain call.");};
const reply = (value: unknown, metadata: Record<string, unknown> = {}): CallToolResult => ({content: [],
  structuredContent: captureCanonicalJson(value) as Record<string, unknown>, _meta: metadata});

const fixture = async (kind: "wallet" | "wallet_selection" | "read" = "wallet", options: {mount?: boolean; lostOpening?: boolean; lostAction?: boolean; badQr?: boolean; rejectBeforeStart?: boolean; tools?: boolean; soleAccount?: boolean; unavailableChunks?: boolean; actionFailure?: "wallet_session_unusable" | "walletconnect_unavailable"; review?: import("../../../src/wallet/contracts.js").WalletReview; snapshots?: readonly import("../../../src/runtime/presentation-snapshot.js").PresentationSnapshotRecord[]} = {}) => {
  const directory = await mkdtemp(join(tmpdir(), "littlejohn-view-card-"));
  const database = await ProductDatabase.open(join(directory, "product.sqlite3"), parseUtcTimestamp(createdAt));
  database.ownerStore().publishOwner(createOwnerInstanceId(), Buffer.alloc(32, 7).toString("base64url"), parseUtcTimestamp(createdAt));
  database.configuredChainStore().insertConfiguredChainIfAbsent(accounts[0]!.chainId);
  const walletStore = database.walletStore();
  const initial = walletStore.read();
  const observedSources = options.review?.kind === "disconnect" ? (options.review.precondition.targetSet.kind === "inline"
    ? options.review.precondition.targetSet.targets.map((target) => target.sourceId)
    : (options.snapshots ?? []).filter((snapshot) => snapshot.contractId === "wallet.disconnect_target")
      .map((snapshot) => walletDisconnectTargetSchema.parse(JSON.parse(new TextDecoder().decode(snapshot.resultBytes))).sourceId)).sort()
    : kind === "wallet_selection" ? [connectionId] : [];
  const eligibleAccounts = options.soleAccount ? accounts.slice(0, 1) : accounts;
  const initialConnection = walletConnectionDataSchema.parse(kind === "wallet_selection" ? connectionFor(eligibleAccounts) : options.review?.kind === "disconnect"
    ? {status: "unresolved", sessionCount: "2"} : {status: "disconnected", reason: "no_session"});
  walletStore.replace(initial.revision, initialConnection, null, null, parseUtcTimestamp(createdAt), [], observedSources);
  const current = walletStore.read();
  const unsigned = {contractVersion: "1", domain: "wallet", kind: "connect", operationId, createdAt,
    actionExpiresAt: "2026-08-12T00:05:00.000Z", target: {chainId},
    decision: {requiredMethods: ["eth_sendTransaction"], optionalMethods: ["personal_sign", "eth_signTypedData_v4"], requiredEvents: ["accountsChanged", "chainChanged"]},
    precondition: {connectionRevision: current.revision, connection: {status: "disconnected", reason: "no_session"}}, fixedEvidence: {sessionSourceIds: []}};
  const review = options.review ?? parseWalletReview({...unsigned, reviewDigest: walletReviewDigest(unsigned)});
  for (const snapshot of options.snapshots ?? []) {
    const committed = database.presentationSnapshotStore().commit({contractId: snapshot.contractId, contractVersion: snapshot.contractVersion,
      normalizedInput: JSON.parse(new TextDecoder().decode(snapshot.inputBytes)), admittedResult: JSON.parse(new TextDecoder().decode(snapshot.resultBytes))});
    if (committed.status !== "available" || committed.value.snapshotId !== snapshot.snapshotId) throw new Error("Exact fixture snapshot required.");
  }
  const reviews = database.walletReviewStore();
  const operations = database.walletOperationStore();
  const getReviewSource = vi.fn((id: string) => {
    const source = reviews.get(id);
    return {input: source.input, result: {status: "review" as const, review: source.review}};
  });
  const prepareReview = vi.fn(async () => ({status: "review" as const, prepared: reviews.prepare({kind: review.kind}, review)}));
  const decide = vi.fn(async (input: Parameters<CardDomains["wallet"]["decide"]>[0], admission?: Parameters<CardDomains["wallet"]["decide"]>[1]) => {
    const value = parseWalletManagementOperation({contractVersion: "1", domain: "wallet", kind: input.review.kind, operationId,
      initiatedBy: input.initiatedBy, review: input.review, state: input.review.kind === "connect" ? "awaiting_wallet_approval" : "disconnecting", terminationTarget: null,
      result: null, failure: null, peerRefusalCode: null}) as WalletNonterminalManagementOperation;
    const created = operations.create(value, admission);
    return options.actionFailure === undefined ? created : transition(parseWalletManagementOperation({
      ...created, state: "failed", failure: createWalletFailure(options.actionFailure),
    }));
  });
  const get = vi.fn(async (id: string) => {const value = operations.read(id); if (value === null) throw new WalletOperationError("wallet_operation_not_found"); return value;});
  const transition = (next: WalletManagementOperation) => {
    const before = operations.read(next.operationId);
    if (before === null || before.state === "completed") throw new Error("Active operation required.");
    return operations.transition({operationId: next.operationId, reviewDigest: before.review.reviewDigest,
      connectionRevision: before.review.precondition.connectionRevision, expectedState: before.state as WalletNonterminalManagementOperation["state"], operation: next});
  };
  const cancel = vi.fn(async (command: Parameters<CardDomains["wallet"]["cancel"]>[0]) => operations.transition({
    ...command, operation: parseWalletManagementOperation({...operations.read(command.operationId), state: "cancelling", terminationTarget: "cancelled"}),
  }));
  const getAccountSelection = vi.fn(async () => {
    const state = walletStore.read(); const preference = walletStore.readPreference(accounts[0]!.chainId);
    if (state.connection.status !== "connected") throw new WalletOperationError("wallet_not_connected");
    return walletAccountSelectionSchema.parse({connectionId: state.connection.connectionId, connectionRevision: state.revision, chainId,
      selectionRevision: preference.selectionRevision, account: preference.account, eligibleAccounts});
  });
  const selectAccount = vi.fn(async (input: Parameters<CardDomains["wallet"]["selectAccount"]>[0], _signal?: AbortSignal, admission?: Parameters<CardDomains["wallet"]["selectAccount"]>[2]) => walletStore.selectAccount(input, admission));
  let chunkFailure: boolean | string = options.unavailableChunks ?? false;
  const snapshots = database.presentationSnapshotStore();
  const readSnapshot = vi.fn(snapshots.read);
  const readStoredOperation: CardDomains["wallet"]["readStoredOperation"] = (id) => {
    const operation = operations.read(id);
    if (operation === null) throw new WalletOperationError("wallet_operation_not_found");
    return operation;
  };
  const storedOperation = vi.fn(readStoredOperation);
  let controlFailure = false;
  let lostOpening = options.lostOpening ?? false;
  let readResolve!: (value: ReturnType<typeof stockTokenTradeHistoryUnavailableFixture>) => void;
  const readPending = new Promise<ReturnType<typeof stockTokenTradeHistoryUnavailableFixture>>((resolve) => {readResolve = resolve;});
  const readExecution = vi.fn(async () => captureCanonicalJson(await readPending));
  const cards = new PresentationCardApplication({work: new PresentationWorkBudget(),ownerSignal: new AbortController().signal, clock: createCanonicalClock(() => new Date().toISOString()),
    admitReviewDiscard: () => {throw new Error("Unexpected private discard");}, store: database.presentationCardStore(), snapshots: {...snapshots, read: readSnapshot}, reviews: {readPresentation: () => {throw new Error("No private source is required.");}}, readExecution: {execute: readExecution}, domains: {
      wallet: {prepareReview, discardPreparedReview: reviews.discard, getReviewSource,
        review: unexpected, decide, get, readStoredOperation: storedOperation, cancel, getAccountSelection, selectAccount, getPresentation: async (id) => {const operation = await get(id); return {operation, ...(operation.state === "awaiting_wallet_approval" ? {qr} : {})};}},
      token: {prepareReview: unexpected, discardPreparedReview: () => {}, getReviewSource: () => {throw new Error("Unexpected Token source.");}, review: unexpected, decide: unexpected, readStoredOperation: () => {throw new Error("Unexpected Token operation.");}},
      signing: {prepareConfirm: unexpected, start: unexpected, confirm: unexpected, get: () => {throw new Error("Unexpected signing source.");}, cancel: () => {throw new Error("Unexpected signing cancellation.");}},
      exchange: {prepareConfirm: unexpected, start: unexpected, confirm: unexpected, get: () => {throw new Error("Unexpected transaction source.");}, cancel: () => {throw new Error("Unexpected transaction cancellation.");}},
    }});
  const created = kind === "read" ? await cards.startRead({capabilityId: "market.trade_history", input: {symbol: "AAPL", period: {count: 1, unit: "day"}}}, new AbortController().signal)
    : await cards.startDecision({kind, source: {kind: "new", input: kind === "wallet" ? {kind: review.kind} : {chainId}}}, new AbortController().signal);
  const creating = withCardReference(reply(created, {[presentationCardMetadataKey]: {kind: "card", cardId: created.cardId}}));
  const calls = vi.fn(async (request: {name: string; arguments?: Record<string, unknown>}, config?: {signal?: AbortSignal}): Promise<CallToolResult> => {
    const key = (Object.keys(cardToolContracts) as (keyof typeof cardToolContracts)[]).find((key) => request.name === cardToolContracts[key].mcp.name);
    if (key !== undefined) {
      if (controlFailure) return {...reply(createWalletFailure("runtime_state_unavailable")), isError: true};
      const input = cardControlContracts[key].parseInput(request.arguments);
      const delivery = key === "read" ? await cards.get(input) : key === "open" ? await cards.open(input) : key === "discard" ? await cards.cancelDecision(input) : await cards.cancelWait(input);
      if (key === "open" && lostOpening) {lostOpening = false; throw new Error("Opening reply lost.");}
      return reply(delivery.presentation, delivery.qr === undefined ? {} : {[walletOperationQrMetadataKey]: delivery.qr});
    }
    if (request.name === "presentation_get_snapshot_chunk") {
      const snapshotId = snapshotIdFromUri(request.arguments?.["snapshotUri"]);
      if (chunkFailure === true || chunkFailure === snapshotId) return reply({kind: "presentation_unavailable", status: "unavailable", reason: "snapshot_missing"});
      const chunk = database.presentationSnapshotStore().readResultChunk({snapshotId, index: request.arguments?.["index"] as number});
      if (chunk.status !== "available") throw new Error("Exact saved chunk is required.");
      return reply({kind: "presentation_snapshot_chunk", snapshotId: chunk.value.snapshotId, index: chunk.value.index, canonicalBase64: canonicalBase64FromBytes(chunk.value.bytes)});
    }
    const walletAction = review.kind === "connect" ? operationToolContracts.walletConnect : operationToolContracts.walletDisconnect;
    if (request.name !== walletAction.mcp.name && request.name !== walletAccountToolContracts.select.mcp.name) throw new Error("No unrelated call is allowed.");
    if (request.name === walletAction.mcp.name && options.rejectBeforeStart) {
      return {...reply(createWalletFailure("state_conflict")), isError: true};
    }
    try {
      const input = request.arguments!;
      const delivery = await cards.action({cardId: input["cardId"], cardOpenRequestId: input["cardOpenRequestId"]}, input["decision"], config?.signal ?? new AbortController().signal);
      if (options.lostAction) throw new Error("Admitted action reply lost.");
      const metadata: Record<string, unknown> = {[cardPresentationMetadataKey]: serializeCardActionPresentation(delivery.presentation)};
      if (delivery.qr !== undefined) metadata[walletOperationQrMetadataKey] = options.badQr ? {...delivery.qr, resultSha256: "0".repeat(64)} : delivery.qr;
      return reply(delivery.result, metadata);
    } catch (error) {
      if (options.lostAction) throw error;
      const failure = error instanceof CardError || error instanceof CardDomainError ? error.failure : normalizeWalletError(error).failure;
      return {...reply(failure), isError: true};
    }
  });
  const app = {getHostCapabilities: () => options.tools === false ? {} : {serverTools: {}},
    getHostVersion: () => ({name: "standard", version: "1"}), callServerTool: calls, readServerResource: unexpected};
  const controllers: AbortController[] = [];
  const mount = async (root: HTMLElement = document.body, received: CallToolResult = creating) => {
    if (root === document.body) controllers.forEach((controller) => controller.abort());
    const controller = new AbortController(); controllers.push(controller);
    const admitted = await admitPresentationToolResult(app, received, controller.signal);
    if (admitted.status !== "card") throw new Error("Card acknowledgement required.");
    await mountCard(app, admitted.card, createCardOpenRequestId(), root, controller.signal);
  };
  const stored = (): CardRecord | null => database.presentationCardStore().read(created.cardId);
  cleanup.push(async () => {controllers.forEach((controller) => controller.abort()); readResolve(stockTokenTradeHistoryUnavailableFixture()); await cards.close(); database.close(); await rm(directory, {recursive: true, force: true});});
  if (options.mount !== false) await mount();
  return {database, path: join(directory, "product.sqlite3"), cards, created, creating, stored, calls, decide, get, storedOperation, readSnapshot, getReviewSource, review, prepareReview, selectAccount, cancel, mount, accounts, getAccountSelection, readExecution,
    controlsFailed: (value: boolean) => {controlFailure = value;}, chunksFailed: (value: boolean | string) => {chunkFailure = value;}, completeRead: () => readResolve(stockTokenTradeHistoryUnavailableFixture()),
    changePreference: () => {const state = walletStore.read(); const preference = walletStore.readPreference(accounts[0]!.chainId); return walletStore.selectAccount({connectionId, chainId: accounts[0]!.chainId,
      account: accounts[1]!, expectedConnectionRevision: state.revision, expectedSelectionRevision: preference.selectionRevision});},
    changeConnection: () => {if (connection.status !== "connected") throw new Error("Connected fixture required."); const state = walletStore.read(); walletStore.replace(state.revision, {...connection, expiresAt: parseUtcTimestamp("2026-08-14T00:00:00.000Z")}, null, null, parseUtcTimestamp(createdAt), [], [connectionId]);},
    complete: () => {
      const connecting = review.kind === "connect";
      const settled = walletStore.replace(walletStore.read().revision, connecting ? connection : {status: "disconnected", reason: "disconnected"},
        null, null, parseUtcTimestamp(createdAt), [], connecting ? [connectionId] : []);
      const result = connecting ? {kind: "connected", connectionId, connectionRevision: settled.revision} : {kind: "disconnected", connectionRevision: settled.revision};
      return transition(parseWalletManagementOperation({...operations.read(operationId), state: "completed", terminationTarget: null, result}));
    },
    fail: () => transition(parseWalletManagementOperation({...operations.read(operationId), state: "failed", failure: createWalletFailure("wallet_pairing_code_unavailable")})),
    accept: () => actionButton("Disconnect wallet")!.click(),
    choose: () => {const select = document.querySelector("select")!; select.value = `${chainId}:${accounts[0]!.address}`; select.dispatchEvent(new Event("change", {bubbles: true}));
      [...document.querySelectorAll("button")].find((button) => button.textContent === "Use this account")!.click();},
  };
};

describe("card View source and input lifecycle", () => {
  it("leaves a ready Wallet decision unchanged when Close request cannot check for an operation", async () => {
    const test = await fixture("wallet", {mount: false});
    const {cardId} = test.created;
    const opening = {cardId, cardOpenRequestId: createCardOpenRequestId()};
    expect((await test.cards.open(opening)).presentation.actions).toEqual(["confirm", "discard"]);
    const before = test.stored();
    test.get.mockRejectedValueOnce(new WalletOperationError("runtime_busy"));
    await expect(test.cards.cancelDecision({cardId})).rejects.toMatchObject({failure: {error: {code: "runtime_state_unavailable"}}});
    expect(test.stored()).toEqual(before);
    expect(test.database.walletOperationStore().read(operationId)).toBeNull();
    const closed = await test.cards.cancelDecision({cardId});
    expect(closed.presentation.state.record).toMatchObject({cardId, inputState: "input_closed", closeReason: "discarded", outcome: null});
    expect(await test.cards.cancelDecision({cardId})).toEqual(closed);
    expect(test.decide).not.toHaveBeenCalled();
  });

  it("uses only the cancellable operation admitted for the current click", async () => {
    const test = await fixture("wallet", {mount: false});
    const {cardId} = test.created;
    const opening = {cardId, cardOpenRequestId: createCardOpenRequestId()};
    await test.cards.open(opening);
    await test.cards.action(opening, {review: test.review, initiatedBy: "mcp_app"}, new AbortController().signal);
    expect((await test.cards.open(opening)).presentation.actions).toEqual(["stop"]);
    const store = test.database.walletOperationStore();
    const before = store.read(operationId);
    const cardBefore = test.stored();
    expect(before?.state).toBe("awaiting_wallet_approval");
    test.getReviewSource.mockImplementationOnce(() => {throw new WalletOperationError("runtime_busy");});
    test.get.mockClear();
    await expect(test.cards.cancelWait({cardId})).rejects.toMatchObject({failure: {error: {code: "runtime_state_unavailable"}}});
    expect(test.get).not.toHaveBeenCalled();
    expect(test.cancel).not.toHaveBeenCalled();
    expect(store.read(operationId)).toEqual(before);
    expect(test.stored()).toEqual(cardBefore);
    const accepted = await test.cards.cancelWait({cardId});
    expect(accepted.presentation.display).toMatchObject({kind: "operation", value: {operationId, state: "cancelling"}});
    expect(test.cancel).toHaveBeenCalledExactlyOnceWith({operationId, expectedState: "awaiting_wallet_approval",
      reviewDigest: test.review.reviewDigest, connectionRevision: test.review.precondition.connectionRevision});
    expect(test.get.mock.invocationCallOrder.filter(order => order < test.cancel.mock.invocationCallOrder[0]!)).toHaveLength(1);
    expect(await test.cards.cancelWait({cardId})).toEqual(accepted);
    // Wallet completion wins independently of the card control.
    test.complete();
    expect((await test.cards.cancelWait({cardId})).presentation.display).toMatchObject({kind: "operation", value: {operationId, state: "completed"}});
    expect(test.cancel).toHaveBeenCalledOnce();
    expect(test.decide).toHaveBeenCalledOnce();
  });

  it("starts one pairing when a hidden connect View becomes visible", async () => {
    setVisibility("hidden");
    const test = await fixture(); const before = test.stored();
    await test.mount();
    expect(test.stored()).toEqual(before); expect(before).toMatchObject({inputState: "input_pending", closeReason: null});
    expect(actionButton("Connect wallet")).toBeUndefined();
    expect(test.prepareReview).toHaveBeenCalledOnce(); expect(test.decide).not.toHaveBeenCalled();
    setVisibility("visible");
    await vi.waitFor(() => expect(document.querySelector(".qr-region svg")).not.toBeNull());
    expect(test.decide).toHaveBeenCalledOnce();
  });
  it("keeps a connect card read-only when the host cannot call App actions", async () => {
    const test = await fixture("wallet", {tools: false});
    expect(test.calls).not.toHaveBeenCalled();
    expect(test.decide).not.toHaveBeenCalled();
    expect(document.querySelector("button, svg")).toBeNull();
  });
  it("shows the same pairing in two Views without starting a second operation", async () => {
    const test = await fixture("wallet", {mount: false});
    const first = document.createElement("main");
    const second = document.createElement("main");
    document.body.append(first, second);
    await Promise.all([test.mount(first), test.mount(second)]);
    await vi.waitFor(() => {
      expect(first.querySelector(".qr-region svg")).not.toBeNull();
      expect(second.querySelector(".qr-region svg")).not.toBeNull();
    });
    expect(test.decide).toHaveBeenCalledOnce();
  });
  it("lets the user close a rejected automatic start without trying to pair again", async () => {
    const test = await fixture("wallet", {rejectBeforeStart: true});
    await vi.waitFor(() => expect(document.body.textContent).toContain("state_conflict"));
    expect(test.stored()).toMatchObject({inputState: "input_pending"});
    await vi.advanceTimersByTimeAsync(1000);
    const attempts = test.calls.mock.calls.filter(([call]) => call.name === operationToolContracts.walletConnect.mcp.name);
    expect(attempts).toHaveLength(1);
    expect(test.decide).not.toHaveBeenCalled();
    expect(document.querySelector("svg")).toBeNull();
    const close = actionButton("Close request");
    expect(close?.disabled).toBe(false);
    close!.click();
    await vi.waitFor(() => expect(test.stored()).toMatchObject({inputState: "input_closed", closeReason: "discarded"}));
    await test.mount();
    expect(test.calls.mock.calls.filter(([call]) => call.name === operationToolContracts.walletConnect.mcp.name)).toHaveLength(1);
    expect(document.querySelector("button, svg")).toBeNull();
  });
  it("puts an owner-confirmed expiry before supporting Review facts and keeps the same state on reopen", async () => {
    setVisibility("hidden");
    const test = await fixture();
    const facts = document.querySelector(".request-facts")!;
    const originalFacts = facts.textContent;
    vi.setSystemTime(new Date(test.review.actionExpiresAt));
    await vi.advanceTimersByTimeAsync(walletObservationMilliseconds);
    expect(test.stored()).toMatchObject({inputState: "input_closed", closeReason: "expired", outcome: null});
    expect(document.body.textContent).toContain("This request has expired and cannot be submitted from this card.");
    const article = document.querySelector("article.card")!;
    expect([...article.children].indexOf(article.querySelector(".operation-region")!)).toBeLessThan([...article.children].indexOf(facts));
    expect(facts.textContent).toBe(originalFacts);
    expect(document.querySelectorAll("button, svg")).toHaveLength(0);
    await test.mount();
    expect(document.body.textContent).toContain("Expired");
    expect(document.body.textContent).not.toMatch(/Completed|Cancelled|Declined/u);
    expect(test.prepareReview).toHaveBeenCalledOnce(); expect(test.decide).not.toHaveBeenCalled();
  });

  it("shows only the terminal fact when a fresh View cannot read that operation's result details", async () => {
    const test = await fixture();
    await vi.waitFor(() => expect(document.querySelector("svg")).not.toBeNull());
    test.complete(); await vi.advanceTimersByTimeAsync(walletObservationMilliseconds);
    expect(test.stored()).toMatchObject({outcome: {kind: "operation"}});
    test.get.mockRejectedValue(new RuntimeOperationError("runtime_state_unavailable", {cause: new StoredRowReadError("unavailable")}));
    await test.mount();
    expect(document.body.textContent).toContain("Request ended");
    expect(document.body.textContent).toContain("This request ended, but its result details could not be confirmed.");
    expect(document.body.textContent).not.toMatch(/Completed|Cancelled|Declined/u);
    expect([...document.querySelectorAll("button")].map(node => node.textContent)).toEqual(["Reload saved card"]);
    expect(test.decide).toHaveBeenCalledOnce(); expect(test.prepareReview).toHaveBeenCalledOnce();
  });
  it("re-admits the same live card from its public link without a creating ACK or another Review", async () => {
    const test = await fixture("wallet", {mount: false});
    const before = test.stored();
    expect(before).toMatchObject({inputState: "input_pending"});
    expect(test.decide).not.toHaveBeenCalled();
    const linkOnly = {content: test.creating.content.filter(item => item.type === "resource_link")};
    await test.mount(document.body, linkOnly);
    expect(actionButton("Connect wallet")).toBeUndefined();
    expect(test.prepareReview).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(document.querySelector("svg")).not.toBeNull());
    await test.mount(document.body, linkOnly);
    expect(document.querySelector("svg")).not.toBeNull();
    expect(test.decide).toHaveBeenCalledOnce();
    test.complete(); await vi.advanceTimersByTimeAsync(500);
    await vi.waitFor(() => expect(document.body.textContent).toContain("A wallet connection was established for this request."));
    await test.mount(document.body, linkOnly);
    expect(document.body.textContent).toContain("A wallet connection was established for this request.");
    expect(document.querySelector("svg")).toBeNull();
    expect(test.prepareReview).toHaveBeenCalledOnce();
    expect(test.decide).toHaveBeenCalledOnce();
  });
  it("keeps input closed while the original Wallet operation remains pending, restores its private QR on remount, and settles once", async () => {
    const test = await fixture("wallet", {mount: false});
    expect(test.decide).not.toHaveBeenCalled();
    await test.mount();
    const originalReview = document.querySelector(".request-facts")!;
    const permissions = originalReview.querySelector("details")!;
    expect(permissions.querySelector("summary")?.textContent).toBe("Requested permissions");
    expect(permissions.open).toBe(false);
    expect(permissions.textContent).toContain("Transaction approval requests");
    expect(permissions.textContent).toContain("Message signature requests, Typed data signature requests");
    await vi.waitFor(() => expect(document.querySelector("svg")).not.toBeNull());
    expect(test.stored()).toMatchObject({inputState: "input_closed", closeReason: "submitted", outcome: null});
    await test.mount(); expect(document.querySelector("svg")).not.toBeNull(); expect(document.body.textContent).toContain("Waiting for wallet approval");
    expect(document.body.textContent).toContain("Robinhood Chain");
    const progress = document.querySelector(".operation-region")!;
    const pendingReview = document.querySelector(".request-facts")!;
    expect(progress.nextElementSibling).toBe(pendingReview);
    expect(pendingReview.textContent).toBe(originalReview.textContent);
    expect(progress.textContent?.match(/Waiting for wallet approval/gu)).toHaveLength(1);
    expect(progress.textContent).toContain("Scan with your wallet, then approve the connection.");
    expect(progress.textContent).toContain(test.review.actionExpiresAt);
    expect([...document.querySelectorAll("button")].some((button) => button.textContent === "Connect wallet")).toBe(false);
    expect(JSON.stringify(test.stored())).not.toContain('"rows"');
    test.complete(); await vi.advanceTimersByTimeAsync(500);
    await vi.waitFor(() => expect(document.body.textContent).toContain("A wallet connection was established for this request."));
    expect(document.querySelector("svg")).toBeNull(); expect(test.stored()).toMatchObject({inputState: "input_closed", outcome: {kind: "operation"}});
    const calls = test.calls.mock.calls.length; await vi.advanceTimersByTimeAsync(2000); expect(test.calls).toHaveBeenCalledTimes(calls);
    await test.mount(); expect(document.body.textContent).toContain("A wallet connection was established for this request."); expect(document.body.textContent).toContain("Robinhood Chain");
    expect(test.prepareReview).toHaveBeenCalledOnce(); expect(test.decide).toHaveBeenCalledOnce();
  });
  it("lets the user cancel the automatically started pairing from the same card", async () => {
    const test = await fixture();
    await vi.waitFor(() => expect(document.querySelector(".qr-region svg")).not.toBeNull());
    expect(test.decide).toHaveBeenCalledOnce();
    actionButton("Cancel connection")!.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Cancelling connection"));
    expect(test.cancel).toHaveBeenCalledOnce();
    expect(document.querySelector(".qr-region")).toBeNull();
    expect(test.decide).toHaveBeenCalledOnce();
  });
  it("rejects an uncorrelated QR while preserving the admitted operation", async () => {
    const test = await fixture("wallet", {badQr: true});
    await vi.waitFor(() => expect(document.body.textContent).toContain("Waiting for wallet approval"));
    expect(document.querySelector("svg")).toBeNull(); expect(test.decide).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain("Open your wallet to approve or decline this request.");
    expect(document.body.textContent).not.toContain("Scan with your wallet");
  });
  it.each([
    ["wallet_session_unusable", "The WalletConnect session cannot satisfy this request."],
    ["walletconnect_unavailable", "WalletConnect could not complete the wallet action."],
  ] as const)("retains an immediate %s connection failure and its original requested scope on remount", async (code, message) => {
    const test = await fixture("wallet", {actionFailure: code});
    await vi.waitFor(() => expect(document.body.textContent).toContain("Request failed"));
    const terminal = test.stored();
    expect(terminal).toMatchObject({inputState: "input_closed", closeReason: "submitted", outcome: {kind: "operation"}});
    const assertResult = () => {
      expect(document.body.textContent).toContain(code);
      expect(document.body.textContent).toContain(message);
      expect(document.body.textContent).toContain("Robinhood Chain");
      const permissions = document.querySelector(".request-facts details")!;
      expect(permissions.textContent).toContain("Transaction approval requests");
      expect(permissions.textContent).toContain("Message signature requests, Typed data signature requests");
      expect(permissions.textContent).toContain("accountsChanged, chainChanged");
      expect(document.body.textContent).not.toContain(operationId);
      expect(document.body.textContent).not.toContain("A wallet connection was established for this request.");
      expect(document.querySelectorAll("button, svg")).toHaveLength(0);
      expect(document.body.textContent).not.toContain("disconnect it, then connect again");
    };
    assertResult();
    await test.mount(); assertResult();
    expect(test.stored()).toEqual(terminal);
    expect(test.database.walletReviewStore().get(operationId).review).toEqual(test.review);
    expect(test.prepareReview).toHaveBeenCalledOnce(); expect(test.decide).toHaveBeenCalledOnce(); expect(test.cancel).not.toHaveBeenCalled();
  });
  it("removes active QR and controls when the saved original connection fails, then reopens that same terminal source", async () => {
    const test = await fixture();
    await vi.waitFor(() => expect(document.querySelector("svg")).not.toBeNull());
    test.fail(); await vi.advanceTimersByTimeAsync(500);
    await vi.waitFor(() => expect(document.body.textContent).toContain("Request failed"));
    const terminal = test.stored();
    expect(terminal).toMatchObject({inputState: "input_closed", outcome: {kind: "operation"}});
    expect(document.body.textContent).toContain("wallet_pairing_code_unavailable");
    expect(document.body.textContent).toContain("The wallet pairing code could not be created.");
    expect(document.body.textContent).not.toContain("missing permissions");
    expect(document.querySelectorAll("button, svg")).toHaveLength(0);
    const calls = test.calls.mock.calls.length; await vi.advanceTimersByTimeAsync(2000); expect(test.calls).toHaveBeenCalledTimes(calls);
    await test.mount();
    expect(document.body.textContent).toContain("Request failed");
    expect(document.body.textContent).toContain("wallet_pairing_code_unavailable");
    expect(document.body.textContent).toContain("The wallet pairing code could not be created.");
    expect(document.body.textContent).toContain("Robinhood Chain"); expect(document.body.textContent).toContain("Transaction approval requests");
    expect(document.querySelectorAll("button, svg")).toHaveLength(0);
    expect(test.stored()).toEqual(terminal); expect(test.database.walletReviewStore().get(operationId).review).toEqual(test.review);
    expect(test.prepareReview).toHaveBeenCalledOnce(); expect(test.decide).toHaveBeenCalledOnce(); expect(test.cancel).not.toHaveBeenCalled();
  });
  it("retries a lost opening with the same correlation before starting a pairing", async () => {
    const test = await fixture("wallet", {lostOpening: true}); const before = test.stored();
    expect(document.querySelector("button")?.textContent).toBe("Retry opening");
    expect(document.querySelectorAll("h1")).toHaveLength(1);
    expect(before).toMatchObject({inputState: "input_pending"});
    expect(test.decide).not.toHaveBeenCalled();
    document.querySelector<HTMLButtonElement>("button")!.click();
    await vi.waitFor(() => expect(document.querySelector(".qr-region svg")).not.toBeNull());
    const inputs = test.calls.mock.calls.filter(([request]) => request.name === "presentation_start_view").map(([request]) => request.arguments);
    expect(inputs).toHaveLength(2); expect(inputs[1]).toEqual(inputs[0]);
    expect(test.stored()).toMatchObject({closeReason: "submitted"}); expect(test.decide).toHaveBeenCalledOnce();
  });
  it("waits for a successful exact read before starting a pairing after a read failure", async () => {
    setVisibility("hidden");
    const test = await fixture(); const before = test.stored(); test.controlsFailed(true); await vi.advanceTimersByTimeAsync(500);
    expect(document.body.textContent).toContain("runtime_state_unavailable"); expect(document.querySelector<HTMLButtonElement>("button")!.textContent).toBe("Reload saved card");
    expect(document.querySelectorAll("h1")).toHaveLength(1);
    expect(document.querySelectorAll("article.card article.card")).toHaveLength(0);
    expect(test.stored()).toEqual(before); expect(test.decide).not.toHaveBeenCalled();
    test.controlsFailed(false); setVisibility("visible");
    document.querySelector<HTMLButtonElement>("button")!.click();
    await vi.waitFor(() => expect(document.querySelector(".qr-region svg")).not.toBeNull());
    expect(test.decide).toHaveBeenCalledOnce();
  });
  it("recovers a lost action reply from saved work without repeating the decision", async () => {
    const test = await fixture("wallet", {lostAction: true});
    await vi.waitFor(() => expect(document.body.textContent).toContain("The saved information for this card could not be read."));
    const count = test.calls.mock.calls.length; await vi.advanceTimersByTimeAsync(1000); expect(test.calls).toHaveBeenCalledTimes(count);
    document.querySelector<HTMLButtonElement>("button")!.click(); await vi.waitFor(() => expect(document.body.textContent).toContain("Waiting for wallet approval"));
    expect(test.decide).toHaveBeenCalledOnce(); expect(actionButton("Connect wallet")).toBeUndefined();
  });
  it("keeps a read card readonly during preparation and presents its exact saved result", async () => {
    const test = await fixture("read"); expect(test.stored()).toMatchObject({preparationState: "pending"}); expect(test.stored()).not.toHaveProperty("inputState");
    expect(document.querySelectorAll("button")).toHaveLength(0); test.completeRead(); await vi.advanceTimersByTimeAsync(500);
    await vi.waitFor(() => expect(document.body.textContent).toContain("Trade history is unavailable."));
    expect(test.stored()).toMatchObject({preparationState: "completed", outcome: {kind: "snapshot"}}); expect(test.readExecution).toHaveBeenCalledOnce();
    await test.mount(); expect(test.readExecution).toHaveBeenCalledOnce(); expect(document.querySelectorAll("button")).toHaveLength(0);
  });
  it("retains stored read completion when chunks are unavailable and retries only those same bytes", async () => {
    const test = await fixture("read", {mount: false}); test.completeRead(); await vi.waitFor(() => expect(test.stored()).toMatchObject({preparationState: "completed"}));
    const before = test.stored(); test.chunksFailed(true); await test.mount();
    expect(document.body.textContent).toContain("The saved information for this card could not be read.");
    expect([...document.querySelectorAll("h1, h2")].filter(node => node.textContent === "Couldn't load this result")).toHaveLength(1);
    expect(document.body.textContent).not.toMatch(/Saved result|Details unavailable/u);
    test.chunksFailed(false); document.querySelector<HTMLButtonElement>("button")!.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Trade history is unavailable."));
    expect(test.stored()).toEqual(before); expect(test.readExecution).toHaveBeenCalledOnce();
  });
});

describe("local Wallet account controls", () => {
  it("lets the user confirm the sole eligible account with one click", async () => {
    const test = await fixture("wallet_selection", {soleAccount: true});
    const action = actionButton("Use this account")!;
    expect(document.querySelector("select")).toBeNull();
    expect(document.querySelector(".decision-group .identifier-full")?.textContent).toBe(accounts[0]!.address);
    expect(action.disabled).toBe(false);
    expect(test.selectAccount).not.toHaveBeenCalled();
    action.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.selectAccount).toHaveBeenCalledOnce();
    expect(test.selectAccount.mock.calls[0]![0]).toMatchObject({account: accounts[0]});
    expect(test.stored()).toMatchObject({outcome: {kind: "wallet_selection", value: {account: accounts[0]}}});
  });

  it("preserves an explicit choice across an identical state observation and submits it once", async () => {
    const test = await fixture("wallet_selection");
    const before = test.stored();
    const select = document.querySelector<HTMLSelectElement>("select")!;
    const button = [...document.querySelectorAll("button")].find(value => value.textContent === "Use this account")!;
    select.value = `${chainId}:${accounts[0]!.address}`;
    select.dispatchEvent(new Event("change", {bubbles: true}));
    const observedBefore = test.getAccountSelection.mock.calls.length;
    await vi.advanceTimersByTimeAsync(walletObservationMilliseconds);
    expect(test.getAccountSelection.mock.calls.length).toBeGreaterThan(observedBefore);
    expect(test.stored()).toEqual(before);
    expect(document.querySelector("select")).toBe(select);
    expect(select.value).toBe(`${chainId}:${accounts[0]!.address}`);
    expect(button.disabled).toBe(false);
    button.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.selectAccount).toHaveBeenCalledOnce();
    expect(test.selectAccount.mock.calls[0]![0]).toMatchObject({account: accounts[0], expectedSelectionRevision: "0"});
    expect(test.stored()).toMatchObject({inputState: "input_closed", outcome: {kind: "wallet_selection", value: {account: accounts[0]}}});
    expect(document.body.textContent).toContain("This account was selected for new requests.");
    expect(test.decide).not.toHaveBeenCalled();
    await test.mount();
    const networks = [...document.querySelectorAll("dt")].filter(node => node.textContent === "Network");
    expect(networks).toHaveLength(1);
    expect(networks[0]?.nextElementSibling?.textContent).toBe("Robinhood Chain");
    expect(document.body.textContent).not.toContain("eip155:4663");
    expect(document.querySelectorAll("button, select")).toHaveLength(0);
    expect(test.selectAccount).toHaveBeenCalledOnce();
  });

  it("ignores an old control after observing a changed selection and uses only the new explicit choice", async () => {
    const test = await fixture("wallet_selection");
    const select = document.querySelector<HTMLSelectElement>("select")!;
    const button = [...document.querySelectorAll("button")].find(value => value.textContent === "Use this account")!;
    select.value = `${chainId}:${accounts[0]!.address}`;
    select.dispatchEvent(new Event("change", {bubbles: true}));
    const changed = test.changePreference();
    await vi.advanceTimersByTimeAsync(walletObservationMilliseconds);
    expect(document.querySelector("select")).not.toBe(select);
    button.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.selectAccount).not.toHaveBeenCalled();
    test.choose();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.selectAccount).toHaveBeenCalledOnce();
    expect(test.selectAccount.mock.calls[0]![0]).toMatchObject({account: accounts[0], expectedSelectionRevision: changed.selectionRevision});
    expect(test.stored()).toMatchObject({inputState: "input_closed", outcome: {kind: "wallet_selection", value: {account: accounts[0]}}});
  });

  it.each(["disconnected", "expired"] as const)("closes the original input when its owner confirms the connection is %s", async (reason) => {
    const test = await fixture("wallet_selection");
    const projection = test.database.walletStore(); const current = projection.read();
    if (reason === "expired") vi.setSystemTime(new Date("2026-08-13T00:00:00.001Z"));
    projection.replace(current.revision, {status: "disconnected", reason}, null, null, parseUtcTimestamp(new Date().toISOString()), [], []);
    await vi.advanceTimersByTimeAsync(500);
    expect(test.stored()).toMatchObject({inputState: "input_closed", closeReason: "invalidated", outcome: null});
    expect(document.querySelector("select")).toBeNull(); expect(document.body.textContent).toContain("The information for this request is no longer valid.");
    const article = document.querySelector("article.card")!;
    expect([...article.children].indexOf(article.querySelector(".operation-region")!)).toBeLessThan([...article.children].indexOf(article.querySelector(".request-facts")!));
    expect(test.selectAccount).not.toHaveBeenCalled(); expect(test.decide).not.toHaveBeenCalled();
  });
  it("keeps transiently unavailable observation pending and restores controls only after the same source is available", async () => {
    const test = await fixture("wallet_selection"); const before = test.stored();
    const read = test.getAccountSelection.getMockImplementation();
    if (read === undefined) throw new Error("Canonical account selection producer required.");
    const initial = await test.getAccountSelection();
    const command = {connectionId: initial.connectionId, chainId, account: accounts[0], expectedConnectionRevision: initial.connectionRevision,
      expectedSelectionRevision: initial.selectionRevision};
    const {cardId} = test.created;
    test.getAccountSelection.mockRejectedValue(new WalletOperationError("runtime_state_unavailable"));
    await vi.advanceTimersByTimeAsync(500);
    expect(test.stored()).toEqual(before); expect(test.stored()).toMatchObject({inputState: "input_pending", closeReason: null});
    expect(document.querySelector("select")).toBeNull(); expect(document.body.textContent).toContain("Input is unavailable in this card.");
    expect(actionButton("Use this account")).toBeUndefined();
    expect([...document.querySelectorAll(".account-context li")].map(node => node.textContent)).toEqual(accounts.map(account => account.address));
    expect(test.selectAccount).not.toHaveBeenCalled();
    const unavailable = {failure: {error: {code: "runtime_state_unavailable"}}};
    await expect(test.cards.cancelDecision({cardId})).rejects.toMatchObject(unavailable);
    await expect(test.cards.action({cardId, cardOpenRequestId: createCardOpenRequestId()}, command, new AbortController().signal))
      .rejects.toMatchObject(unavailable);
    expect(test.stored()).toEqual(before);
    expect(test.selectAccount).not.toHaveBeenCalled();
    test.getAccountSelection.mockImplementation(read); await vi.advanceTimersByTimeAsync(500);
    expect(test.stored()).toEqual(before); expect(document.querySelector("select")).not.toBeNull();
    test.choose(); await vi.waitFor(() => expect(document.body.textContent).toContain("This account was selected for new requests."));
    expect(test.selectAccount).toHaveBeenCalledOnce();
  });
  it("keeps healthy input pending after a stale selection revision and admits a new explicit choice from the latest read", async () => {
    const test = await fixture("wallet_selection"); const original = test.stored(); const changed = test.changePreference(); test.choose();
    await vi.waitFor(() => expect(document.body.textContent).toContain("state_conflict"));
    expect(test.stored()).toEqual(original); expect(test.selectAccount).toHaveBeenCalledOnce();
    expect(test.selectAccount.mock.calls[0]![0].expectedSelectionRevision).toBe("0");
    expect(document.querySelector<HTMLSelectElement>("select")!.disabled).toBe(false);
    test.choose(); await vi.waitFor(() => expect(document.body.textContent).toContain("This account was selected for new requests."));
    expect(test.selectAccount).toHaveBeenCalledTimes(2);
    expect(test.selectAccount.mock.calls[1]![0].expectedSelectionRevision).toBe(changed.selectionRevision);
    expect(test.stored()).toMatchObject({inputState: "input_closed", outcome: {kind: "wallet_selection", value: {account: accounts[0]}}});
  });
  it("uses the immutable account list and latest selection revision after another writer changes only the preference", async () => {
    const test = await fixture("wallet_selection"); const original = test.stored(); const changed = test.changePreference();
    expect(original).toMatchObject({expiresAt: null}); expect(document.querySelector(".deadline-copy")).toBeNull();
    await vi.advanceTimersByTimeAsync(500); expect(test.stored()).toEqual(original); test.choose();
    await vi.waitFor(() => expect(document.body.textContent).toContain("This account was selected for new requests."));
    expect(test.selectAccount).toHaveBeenCalledOnce(); expect(test.selectAccount.mock.calls[0]![0]).toMatchObject({account: accounts[0], expectedSelectionRevision: changed.selectionRevision});
    expect(test.stored()).toMatchObject({inputState: "input_closed", outcome: {kind: "wallet_selection", value: {account: accounts[0]}}}); expect(test.decide).not.toHaveBeenCalled();
  });
  it("does not retarget a selection card after its connection facts change", async () => {
    const test = await fixture("wallet_selection"); test.changeConnection(); await vi.advanceTimersByTimeAsync(500);
    expect(test.stored()).toMatchObject({inputState: "input_closed", closeReason: "invalidated"}); expect(document.querySelector("select")).toBeNull();
    expect(test.selectAccount).not.toHaveBeenCalled();
  });
  it("recovers a lost local selection reply from the committed card and does not infer success from current preference", async () => {
    const test = await fixture("wallet_selection", {lostAction: true}); test.choose();
    await vi.waitFor(() => expect(document.body.textContent).toContain("The saved information for this card could not be read.")); test.changePreference();
    document.querySelector<HTMLButtonElement>("button")!.click(); await vi.waitFor(() => expect(document.body.textContent).toContain("This account was selected for new requests."));
    expect(document.body.textContent).toContain(accounts[0]!.address); expect(test.stored()).toMatchObject({outcome: {kind: "wallet_selection", value: {account: accounts[0]}}});
    expect(test.selectAccount).toHaveBeenCalledOnce();
  });
});

describe("immutable Wallet disconnection target delivery", () => {
  const targets = () => {
    const ethConnection = walletConnectionDataSchema.parse({...connection, namespaces: [{key: "eip155",
      accounts: [`eip155:1:${accounts[0]!.address}`], methods: ["eth_sendTransaction", "wallet_getCapabilities"], events: []}]});
    const target = {status: "available" as const, sourceId: connectionId, connection: ethConnection};
    const facts = createPresentationSnapshot({contractId: "wallet.disconnect_target", contractVersion: "1", normalizedInput: {sourceId: connectionId}, admittedResult: captureCanonicalJson(target)});
    if (facts.status !== "available") throw new Error("Exact target facts required.");
    const reference = (value: typeof facts.value) => ({snapshotId: value.snapshotId, contractId: value.contractId as "wallet.disconnect_target" | "wallet.disconnect_targets",
      contractVersion: "1" as const, resultDigest: value.resultDigest, resultLength: value.resultBytes.length});
    const secondId = `wallet-session:${Buffer.alloc(32, 2).toString("base64url")}`;
    const second = {status: "available" as const, sourceId: secondId, connection: {...ethConnection, connectionId: secondId}};
    const secondFacts = createPresentationSnapshot({contractId: "wallet.disconnect_target", contractVersion: "1", normalizedInput: {sourceId: secondId}, admittedResult: captureCanonicalJson(second)});
    if (secondFacts.status !== "available") throw new Error("Second exact target required.");
    const manifest = createPresentationSnapshot({contractId: "wallet.disconnect_targets", contractVersion: "1", normalizedInput: {operationId, connectionRevision: "1"},
      admittedResult: [{sourceId: connectionId, facts: reference(facts.value)}, {sourceId: secondId, facts: reference(secondFacts.value)}]});
    if (manifest.status !== "available") throw new Error("Exact manifest required.");
    const unsigned = {contractVersion: "1", domain: "wallet", kind: "disconnect", operationId, createdAt, actionExpiresAt: "2026-08-12T00:05:00.000Z",
      target: {chainId}, decision: {action: "disconnect_session"}, precondition: {connectionRevision: "1", targetSet: {kind: "snapshot", reference: reference(manifest.value)}}};
    const review = parseWalletReview({...unsigned, reviewDigest: walletReviewDigest(unsigned)});
    if (review.kind !== "disconnect") throw new Error("Disconnect Review required.");
    return {target, second, review, facts: facts.value, secondFacts: secondFacts.value, manifest: manifest.value, unsigned};
  };
  it("remounts the original complete disconnect subjects beside the submitted operation without preparing another Review", async () => {
    const source = targets();
    const test = await fixture("wallet", {review: source.review, snapshots: [source.manifest, source.facts, source.secondFacts]});
    test.accept();
    await vi.waitFor(() => expect(test.stored()).toMatchObject({inputState: "input_closed", closeReason: "submitted"}));
    const reopened = await test.cards.open({cardId: test.created.cardId, cardOpenRequestId: Buffer.alloc(32, 91).toString("base64url")});
    if (reopened.presentation.display.kind !== "operation" || reopened.presentation.display.review === undefined) throw new Error("Original operation source required.");
    expect(reopened.presentation.display.review.normalizedInput).toEqual({kind: "disconnect"});
    expect(Buffer.byteLength(canonicalJsonStringify(captureCanonicalJson(reopened)), "utf8")).toBeLessThanOrEqual(65_535);
    await test.mount();
    expect(document.body.textContent).toContain("Ethereum Mainnet");
    expect(document.body.textContent).not.toContain("Robinhood Chain");
    const details = document.querySelector<HTMLDetailsElement>(".wallet-disconnect-targets > details")!;
    expect(details.querySelector("summary")?.textContent).toBe("Details");
    expect([...details.querySelectorAll(":scope > details > summary")].map(label => label.textContent))
      .toEqual([source.target.sourceId, source.second.sourceId]);
    expect(details.querySelector("details[open]")).toBeNull();
    for (const target of [source.target, source.second]) {
      expect(document.body.textContent).toContain(target.sourceId);
      if (target.connection.status !== "connected") throw new Error("The exact fixture target must carry connected facts.");
      for (const namespace of target.connection.namespaces) for (const account of namespace.accounts) {
        expect(document.body.textContent).toContain(account.slice(account.lastIndexOf(":") + 1));
      }
    }
    expect(document.body.textContent).toContain("Disconnecting");
    expect([...document.querySelectorAll("button")].some((button) => button.textContent === "Disconnect wallet")).toBe(false);
    expect(test.prepareReview).toHaveBeenCalledOnce(); expect(test.decide).toHaveBeenCalledOnce();
    expect(test.calls.mock.calls.some(([request]) => request.name === "presentation_get_snapshot_chunk" &&
      snapshotIdFromUri(request.arguments?.["snapshotUri"]) === source.secondFacts.snapshotId)).toBe(true);
  });
  it("distinguishes a conflicting stored Wallet row from contention on the original Review query", async () => {
    const test = await fixture("wallet", {mount: false});
    const opening = {cardId: test.created.cardId, cardOpenRequestId: createCardOpenRequestId()};
    test.get.mockRejectedValueOnce(new WalletOperationError("runtime_busy"));
    await expect(test.cards.action(opening, {review: test.review, initiatedBy: "mcp_app"}, new AbortController().signal))
      .rejects.toMatchObject({failure: {error: {code: "runtime_state_unavailable"}}});
    expect(test.decide).not.toHaveBeenCalled();
    await test.mount();
    await vi.waitFor(() => expect(test.stored()).toMatchObject({closeReason: "submitted"}));
    test.complete();
    const open = async () => (await test.cards.open(opening)).presentation;
    const terminal = {display: {kind: "operation", value: {operationId, state: "completed"}}, actions: []};
    expect(await open()).toMatchObject(terminal);
    const sql = new Database(test.path);
    try {
      const write = sql.prepare("UPDATE wallet_review SET review_json = ? WHERE operation_id = ?");
      const bytes = (value: unknown) => Buffer.from(canonicalJsonStringify(captureCanonicalJson(value)));
      const {reviewDigest: _originalDigest, ...subject} = test.review;
      const different = {...subject, operationId: Buffer.alloc(32, 88).toString("base64url")};
      const foreign = parseWalletReview({...different, reviewDigest: walletReviewDigest(different)});
      expect(write.run(bytes(foreign), operationId).changes).toBe(1);
      await expect(open()).rejects.toMatchObject({failure: {error: {code: "presentation_inconsistent"}}});
      write.run(bytes(test.review), operationId);
      const state = sql.prepare("UPDATE wallet_operation SET state = ? WHERE operation_id = ?");
      expect(state.run("expired", operationId).changes).toBe(1);
      await expect(open()).rejects.toMatchObject({failure: {error: {code: "presentation_inconsistent"}}});
      state.run("completed", operationId);
    } finally {sql.close();}

    const prepare = Database.prototype.prepare;
    const busy = vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, sql: string) {
      if (sql.includes("FROM wallet_review WHERE")) throw new Database.SqliteError("Fixture read contention", "SQLITE_BUSY");
      return prepare.call(this, sql);
    });
    try {
      const partial = await open();
      expect(partial).toMatchObject(terminal);
      expect(partial.display).not.toHaveProperty("review");
    } finally {busy.mockRestore();}
    const restored = await open();
    expect(restored).toMatchObject(terminal);
    expect(restored.display).toHaveProperty("review");
    test.getReviewSource.mockImplementationOnce(() => {throw new WalletOperationError("runtime_state_unavailable");});
    await expect(open()).rejects.toMatchObject({failure: {error: {code: "runtime_state_unavailable"}}});
    expect(test.decide).toHaveBeenCalledOnce();
    expect(test.cancel).not.toHaveBeenCalled();
  });

  it("reopens a disconnected wallet from its stored operation when the backend cannot read the original snapshot", async () => {
    const source = targets();
    const test = await fixture("wallet", {review: source.review, snapshots: [source.manifest, source.facts, source.secondFacts]});
    test.readSnapshot.mockReturnValueOnce({status: "unavailable", reason: "runtime_unavailable"});
    await expect(test.cards.open({cardId: test.created.cardId, cardOpenRequestId: createCardOpenRequestId()}))
      .rejects.toMatchObject({failure: {error: {code: "runtime_state_unavailable"}}});
    expect(test.storedOperation).not.toHaveBeenCalled();
    test.accept();
    await vi.waitFor(() => expect(test.stored()).toMatchObject({inputState: "input_closed", closeReason: "submitted"}));
    const cardId = test.created.cardId;
    const opening = {cardId, cardOpenRequestId: createCardOpenRequestId()};
    test.readSnapshot.mockReturnValue({status: "unavailable", reason: "runtime_unavailable"});
    test.get.mockClear();
    const waiting = await test.cards.open(opening);
    expect(waiting.presentation).toMatchObject({state: {record: {outcome: null}}, display: {kind: "summary"}, actions: []});
    expect(waiting.qr).toBeUndefined();
    test.complete();
    test.getReviewSource.mockImplementationOnce(() => {throw new RuntimeOperationError("runtime_state_unavailable", {cause: new StoredRowReadError("unavailable")});});
    const reopened = await test.cards.open(opening);
    expect(reopened.presentation).toMatchObject({state: {record: {cardId, outcome: {kind: "operation"}}},
      display: {kind: "operation", value: {kind: "wallet", operationId, state: "completed"}}, actions: []});
    expect(reopened.presentation.display).not.toHaveProperty("review");
    expect(reopened.qr).toBeUndefined();
    expect(await test.cards.get({kind: "card", cardId})).toEqual(reopened);
    await test.mount();
    expect(document.body.textContent).toContain("The listed wallet connections were disconnected");
    expect(document.body.textContent).toContain("Details unavailable");
    expect(document.body.textContent).not.toContain(source.second.sourceId);
    expect(document.querySelector(".decision-group, .qr-region")).toBeNull();
    expect(test.get).not.toHaveBeenCalled();
    const reload = () => [...document.querySelectorAll("button")].find(button => button.textContent === "Reload saved card")!.click();

    // A confirmed missing snapshot needs a second source that proves its reference.
    test.readSnapshot.mockReturnValueOnce({status: "unavailable", reason: "snapshot_missing"});
    test.getReviewSource.mockImplementationOnce(() => {throw new RuntimeOperationError("runtime_state_unavailable", {cause: new StoredRowReadError("unavailable")});});
    expect((await test.cards.get({kind: "card", cardId})).presentation.display).toEqual({kind: "summary"});

    // An unavailable operation cannot erase a result already displayed in this View.
    test.storedOperation.mockImplementationOnce(() => {throw new RuntimeOperationError("runtime_state_unavailable", {cause: new StoredRowReadError("unavailable")});});
    reload();
    await vi.waitFor(() => {
      expect(test.calls.mock.lastCall?.[0].name).toBe(cardToolContracts.read.mcp.name);
      expect([...document.querySelectorAll("button")].some(button => button.textContent === "Reload saved card" && !button.disabled)).toBe(true);
    });
    expect(document.body.textContent).toContain("The listed wallet connections were disconnected");

    // A fresh View with just the card's terminal marker has less evidence.
    test.storedOperation.mockImplementationOnce(() => {throw new RuntimeOperationError("runtime_state_unavailable", {cause: new StoredRowReadError("unavailable")});});
    await test.mount();
    expect(document.body.textContent).toContain("Request ended");
    expect(document.body.textContent).not.toContain("The listed wallet connections were disconnected");
    expect(document.querySelector(".decision-group, .qr-region")).toBeNull();

    test.readSnapshot.mockReset();
    reload();
    await vi.waitFor(() => expect(document.body.textContent).toContain(source.second.sourceId));
    expect(document.body.textContent).toContain("The listed wallet connections were disconnected");
    expect(document.body.textContent).not.toContain("Details unavailable");
    expect(test.decide).toHaveBeenCalledOnce();
    expect(test.cancel).not.toHaveBeenCalled();
    expect(test.prepareReview).toHaveBeenCalledOnce();
  });

  it("requires all disconnect targets before input and retains the confirmed outcome if those same details later fail", async () => {
    const source = targets();
    const test = await fixture("wallet", {mount: false, review: source.review, snapshots: [source.manifest, source.facts, source.secondFacts]});
    test.chunksFailed(source.secondFacts.snapshotId);
    await test.mount();
    expect(document.querySelector(".decision-group")).toBeNull();
    expect(test.decide).not.toHaveBeenCalled();
    test.chunksFailed(false);
    await test.mount();
    expect(document.body.textContent).toContain(source.second.sourceId);
    expect(document.body.textContent).toContain("Ethereum Mainnet");
    expect(document.body.textContent).not.toContain("Robinhood Chain");
    test.accept();
    await vi.waitFor(() => expect(test.stored()).toMatchObject({inputState: "input_closed", closeReason: "submitted"}));
    test.complete();
    test.chunksFailed(source.secondFacts.snapshotId);
    await test.mount();
    expect(document.body.textContent).toContain("The listed wallet connections were disconnected");
    expect(document.body.textContent).toContain("Details unavailable");
    expect(document.body.textContent).not.toContain(source.target.sourceId);
    expect(document.querySelector(".decision-group")).toBeNull();
    test.chunksFailed(false);
    await test.mount();
    expect(document.body.textContent).toContain("The listed wallet connections were disconnected");
    expect(document.body.textContent).toContain(source.second.sourceId);
    expect(document.body.textContent).not.toContain("Robinhood Chain");
    expect(test.prepareReview).toHaveBeenCalledOnce();
    expect(test.decide).toHaveBeenCalledOnce();
  });

  it("admits the complete manifest and exact source facts before returning the disconnection subjects", async () => {
    const source = targets();
    const calls = vi.fn(async (request: Parameters<PresentationViewApp["callServerTool"]>[0]) => {
      const id = snapshotIdFromUri(request.arguments?.["snapshotUri"]);
      const record = [source.manifest, source.facts, source.secondFacts].find((record) => record.snapshotId === id);
      if (record === undefined) throw new Error("An exact immutable target snapshot is required.");
      const index = request.arguments?.["index"] as number;
      return reply({kind: "presentation_snapshot_chunk", snapshotId: id, index, canonicalBase64: canonicalBase64FromBytes(record.resultBytes.slice(
        index * presentationSnapshotLimits.resultChunkBytes, (index + 1) * presentationSnapshotLimits.resultChunkBytes))});
    });
    const app = {getHostCapabilities: () => ({serverTools: {}}), getHostVersion: () => ({name: "standard", version: "1"}), callServerTool: calls, readServerResource: unexpected};
    expect(await readWalletReviewTargets(app, source.review, new AbortController().signal)).toEqual({ok: true, value: [source.target, source.second]});
    expect(calls.mock.calls.map(([request]) => snapshotIdFromUri(request.arguments?.["snapshotUri"]))).toEqual([source.manifest.snapshotId, source.facts.snapshotId, source.secondFacts.snapshotId]);
    const changed = {...source.unsigned, operationId: Buffer.alloc(32, 39).toString("base64url")};
    const wrongReview = parseWalletReview({...changed, reviewDigest: walletReviewDigest(changed)});
    if (wrongReview.kind !== "disconnect") throw new Error("Disconnect Review required.");
    calls.mockClear();
    await expect(readWalletReviewTargets(app, wrongReview, new AbortController().signal)).rejects.toThrow("does not belong to this input");
    expect(calls).not.toHaveBeenCalled();
  });
  it("preserves unavailable fact delivery without returning a usable prefix of the target set", async () => {
    const source = targets();
    const app = {getHostCapabilities: () => ({serverTools: {}}), getHostVersion: () => ({name: "standard", version: "1"}), readServerResource: unexpected,
      callServerTool: async (request: Parameters<PresentationViewApp["callServerTool"]>[0]) => {
        const id = snapshotIdFromUri(request.arguments?.["snapshotUri"]);
        const record = id === source.manifest.snapshotId ? source.manifest : id === source.facts.snapshotId ? source.facts : undefined;
        return record === undefined ? reply({kind: "presentation_unavailable", status: "unavailable", reason: "snapshot_missing"})
          : reply({kind: "presentation_snapshot_chunk", snapshotId: id, index: 0, canonicalBase64: canonicalBase64FromBytes(record.resultBytes)});
      }};
    expect(await readWalletReviewTargets(app, source.review, new AbortController().signal)).toEqual({ok: false,
      issue: {kind: "presentation", unavailable: {kind: "presentation_unavailable", status: "unavailable", reason: "snapshot_missing"}}});
  });
});
