import {createFixtureReviewApplication} from "../../review/fixture.js";
import {transactionAttempt} from "../../wallet/transaction-attempt-fixture.js";
import Database from "better-sqlite3";
import {stockTokenTradeHistoryAvailableFixture, stockTokenTradeHistoryGapFixture} from "../stock-token-trade-history-fixture.js";
import {stockTokenTradeHistoryHumanSummary} from "../../../src/interfaces/stock-token-trade-history-presentation.js";
import { normalizeRpcTransaction } from "../../../src/chain/normalization.js";
import { transactionRecordSections, transactionSectionsText } from "../../../src/interfaces/exchange-presentation.js";
import { presentationContracts } from "../../../src/interfaces/mcp-app/registry.js";
import { renderPresentation } from "../../../src/interfaces/mcp-app/view/renderers.js";
import {PresentationWorkBudget} from "../../../src/interfaces/presentation-work.js";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import { fireEvent } from "@testing-library/dom";
import { createInterfaceFailure } from "../../../src/interfaces/http-client.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {createOwnerInstanceId} from "../../../src/runtime/runtime-identity.js";
import { createReceiptFixture } from "../../receipt-activity/fixture.js";
import { toActivityTransactionRecord } from "../../../src/receipt-activity/contracts.js";
import { createSigningCodec } from "../../../src/chain/evm-standard.js";
import { exchangeReviewSchema } from "../../../src/review/contracts.js";
import { captureCanonicalJson } from "../../../src/core/index.js";
import { PresentationCardApplication } from "../../../src/interfaces/mcp-app/card-application.js";
import { cardActionEnvelopeSchema, cardControlContracts, serializeCardActionPresentation, cardPresentationMetadataKey, presentationCardMetadataKey } from "../../../src/interfaces/mcp-app/card-contract.js";
import { cardToolContracts } from "../../../src/interfaces/mcp-app/card-tool-contracts.js";
import {canonicalBase64FromBytes, presentationSnapshotChunkSchema, snapshotIdFromUri} from "../../../src/interfaces/mcp-app/contracts.js";
import {presentationSnapshotLimits} from "../../../src/runtime/presentation-snapshot.js";
import { withCardReference } from "../../../src/interfaces/mcp-app/server.js";
import { admitPresentationToolResult } from "../../../src/interfaces/mcp-app/view/lifecycle.js";
import { mountCard, createCardOpenRequestId } from "../../../src/interfaces/mcp-app/view/card-lifecycle.js";
import { activityToolContracts } from "../../../src/interfaces/exchange-tool-contracts.js";
import type { WalletRequestResponse } from "../../../src/wallet/request-contract.js";
import { receiptApplicationContracts } from "../../../src/receipt-activity/application-contracts.js";
import { createMcpToolResult } from "../../../src/interfaces/mcp-result.js";

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string) => { window: Pick<Window, "document" | "close"> & { HTMLElement: typeof HTMLElement; Event: typeof Event } };
};
let dom: InstanceType<typeof JSDOM>;
const cleanup: (() => Promise<void>)[] = [];
beforeEach(() => {
  dom = new JSDOM("<!doctype html><body></body>");
  vi.stubGlobal("document", dom.window.document); vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
});
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  dom.window.close(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

const fixture = async (options: { tools?: boolean; loseReply?: boolean; approval?: boolean; detailFailure?: "known" | "changed" | "missing" } = {}) => {
  const base = await createReceiptFixture(options.approval ? "erc20_approval" : "swap");
  base.database.ownerStore().publishOwner(createOwnerInstanceId(), Buffer.alloc(32, 7).toString("base64url"), base.deps.clock.now());
  let reply!: (value: WalletRequestResponse) => void;
  let sent!: () => void;
  const walletResponse = new Promise<WalletRequestResponse>((resolve) => { reply = resolve; });
  const sentRequest = new Promise<void>((resolve) => { sent = resolve; });
  const send = vi.fn(async () => { sent(); return transactionAttempt(base.deps.clock, walletResponse); });
  const application = createFixtureReviewApplication({ preparation: { ...base.deps, transactions: base.transactions },
    receiptInvocationPorts: base.invocationPorts, nativeUnitAuthority: base.nativeUnitAuthority,
    codec: base.codec, signingCodec: createSigningCodec(), walletRequests: { hasPendingRequest: () => false, startRequest: send },
    ledger: base.database.transactionLedgerStore() });
  const unexpected = async (): Promise<never> => { throw new Error("Unexpected domain call."); };
  const cards = new PresentationCardApplication({work: new PresentationWorkBudget(), ownerSignal: new AbortController().signal, readExecution: { execute: async () => { throw new Error("No chart read expected."); } }, clock: base.deps.clock, store: base.database.presentationCardStore(),
    admitReviewDiscard: application.admitReviewDiscard, snapshots: base.database.presentationSnapshotStore(), reviews: application.presentations,
    domains: { signing: application.signing, exchange: application.exchange,
      wallet: { prepareReview: unexpected, discardPreparedReview: () => {}, getReviewSource: () => { throw new Error("Unexpected wallet Review source."); }, getAccountSelection: unexpected, selectAccount: unexpected, review: unexpected, decide: unexpected, get: unexpected, readStoredOperation: () => {throw new Error("Unexpected stored Wallet operation read.");}, getPresentation: unexpected, cancel: unexpected },
      token: { prepareReview: unexpected, discardPreparedReview: () => {}, getReviewSource: () => { throw new Error("Unexpected Token Review source."); }, review: unexpected, decide: unexpected, readStoredOperation: () => { throw new Error("Unexpected Token read."); } },
    } });
  const signal = new AbortController();
  const pendingActions: Promise<unknown>[] = [];
  cleanup.push(async () => { signal.abort(); reply({ status: "wallet_rejected" }); await cards.close();
    await Promise.allSettled(pendingActions); await application.close(); await base.close(); });
  const created = await cards.startDecision({kind: "transaction", source: {kind: "new", input: base.input.request}}, signal.signal);
  const record = base.database.presentationCardStore().read(created.cardId);
  if (record?.kind !== "transaction") throw new Error("Transaction card required.");
  const review = exchangeReviewSchema.parse(application.exchange.get(record.operationId));
  if (review.state !== "ready_for_wallet_review") throw new Error("Ready transaction required.");
  vi.spyOn(Date, "now").mockReturnValue(Date.parse(review.observation.data.createdAt));
  const creating = withCardReference({content: [], structuredContent: captureCanonicalJson(created) as Record<string, unknown>,
    _meta: {[presentationCardMetadataKey]: {kind: "card", cardId: created.cardId}}});
  let rejectReply: (error: Error) => void = () => { throw new Error("No pending response."); };
  const calls = vi.fn(async (request: { name: string; arguments?: Record<string, unknown> }, requestOptions?: { signal?: AbortSignal; timeout?: number; maxTotalTimeout?: number; resetTimeoutOnProgress?: boolean }): Promise<CallToolResult> => {
    let value: unknown;
    let metadata: Record<string, unknown> = {};
    const key = (Object.keys(cardToolContracts) as (keyof typeof cardToolContracts)[]).find((key) => request.name === cardToolContracts[key].mcp.name);
    if (key !== undefined) {
      const input = cardControlContracts[key].parseInput(request.arguments);
      const delivery = key === "read" ? await cards.get(input) : key === "open" ? await cards.open(input)
        : key === "discard" ? await cards.cancelDecision(input) : await cards.cancelWait(input);
      value = delivery.presentation;
    } else if (request.name === "presentation_get_snapshot_chunk") {
      const source = application.presentations.readPresentation(record.operationId);
      if (source.status !== "available" || snapshotIdFromUri(request.arguments?.["snapshotUri"]) !== source.value.snapshot.snapshotId) throw new Error("Exact temporary source required.");
      const index = request.arguments?.["index"];
      if (typeof index !== "number") throw new Error("Chunk index required.");
      value = presentationSnapshotChunkSchema.parse({kind: "presentation_snapshot_chunk", snapshotId: source.value.snapshot.snapshotId, index,
        canonicalBase64: canonicalBase64FromBytes(source.value.snapshot.resultBytes.slice(index * presentationSnapshotLimits.resultChunkBytes,
          (index + 1) * presentationSnapshotLimits.resultChunkBytes))});
    } else if (request.name === "exchange_request_transaction") {
      const envelope = cardActionEnvelopeSchema.parse(request.arguments);
      const pending = cards.action({ cardId: envelope.cardId, cardOpenRequestId: envelope.cardOpenRequestId }, envelope.decision, requestOptions?.signal ?? signal.signal);
      pendingActions.push(pending);
      if (options.loseReply) {
        void pending.catch(() => undefined);
        return new Promise((_resolve, reject) => { rejectReply = reject; });
      }
      const delivery = await pending;
      value = delivery.result;
      metadata = { [cardPresentationMetadataKey]: serializeCardActionPresentation(delivery.presentation) };
    } else if (request.name === activityToolContracts.get.mcp.name) {
      if (options.detailFailure !== undefined && options.detailFailure !== "missing") {
        const failure = createInterfaceFailure("runtime_state_unavailable");
        return { isError: true, content: [], structuredContent: captureCanonicalJson(options.detailFailure === "known" ? failure
          : { ...failure, error: { ...failure.error, message: "untrusted detail error" } }) as Record<string, unknown> };
      }
      value = options.detailFailure === "missing" ? null : application.activity.get(receiptApplicationContracts.get.parseInput(request.arguments));
    }
    else throw new Error("No unrelated query or Wallet request is allowed.");
    return { ...createMcpToolResult(request.name, captureCanonicalJson(value), false), _meta: metadata };
  });
  const app = { getHostCapabilities: () => options.tools === false ? {} : { serverTools: {} },
    getHostVersion: () => ({ name: "standard", version: "1" }), callServerTool: calls,
    readServerResource: unexpected };
  const admission = await admitPresentationToolResult(app, creating, signal.signal);
  if (admission.status !== "card") throw new Error("Card admission required.");
  await mountCard(app, admission.card, createCardOpenRequestId(), document.body, signal.signal);
  const reopen = async (root: HTMLElement) => {
    signal.abort();
    const controller = new AbortController();
    cleanup.push(async () => {controller.abort();});
    await mountCard(app, admission.card, createCardOpenRequestId(), root, controller.signal);
  };
  return { base, application, cards, calls, send, sentRequest, reply, reopen,
    rejectReply: () => rejectReply(new Error("Lost response")),
    accept: () => fireEvent.click([...document.querySelectorAll("button")].find((node) => node.textContent === "Request wallet approval")!),
  };
};

describe("transaction card View", () => {
  it.each(["swap", "replace_fees"] as const)("opens a blocked %s from SQLite with its original chain and action", async action => {
    const test = await fixture();
    const base = test.base.input.request;
    const input = action === "swap"
      ? {chainId:"eip155:1",account:base.account,direction:"buy",fees:base.fees,poolId:test.base.hash,deadline:"2026-09-08T00:05:00.000Z",
        conditions:{basis:"sent",inputRelation:"equal",inputAmount:"1",outputRelation:"at_least",outputAmount:"1"}}
      : {chainId:"eip155:1",kind:"replace_fees",fees:base.fees,account:base.account,transactionHash:test.base.hash};
    const account = vi.spyOn(test.base.deps.activeWallet, "resolveAccount");
    const block = vi.spyOn(test.base.deps.reads, "resolveBlock");
    const created = await test.cards.startDecision({kind:"transaction",source:{kind:"new",input}},new AbortController().signal);
    const stored = test.base.database.presentationCardStore().read(created.cardId);
    expect(stored).toMatchObject({inputState:"input_closed",snapshotId:null,
      context:{requestedChainId:"eip155:1",requestedAction:action,account:null},outcome:{failureCode:"exchange_chain_action_unsupported"}});
    const creating = withCardReference({content:[],structuredContent:captureCanonicalJson(created) as Record<string,unknown>,
      _meta:{[presentationCardMetadataKey]:{kind:"card",cardId:created.cardId}}});
    const app = {getHostCapabilities:()=>({serverTools:{}}),getHostVersion:()=>({name:"standard",version:"1"}),callServerTool:test.calls,
      readServerResource:async (): Promise<never> => {throw new Error("No temporary Review is available.");}};
    const display = action === "swap" ? "Ethereum Mainnet · Swap review unavailable" : "Ethereum Mainnet · Fee replacement unavailable";
    for (let view = 0; view < 2; view++) {
      const controller = new AbortController();
      const root = document.createElement("main");
      const admission = await admitPresentationToolResult(app, creating, controller.signal);
      if (admission.status !== "card") throw new Error("Saved card required.");
      test.calls.mockClear();
      await mountCard(app, admission.card, createCardOpenRequestId(), root, controller.signal);
      expect(root.textContent).toContain(display);
      expect(root.textContent).toContain("exchange_chain_action_unsupported");
      expect(root.textContent).toContain("This exchange action is unavailable on the requested network.");
      expect(test.calls.mock.calls.map(([request])=>request.name)).toEqual([cardToolContracts.open.mcp.name]);
      controller.abort();
    }
    expect(account).not.toHaveBeenCalled();
    expect(block).not.toHaveBeenCalled();
    expect(test.send).not.toHaveBeenCalled();
  });

  it.each(["failed", "recorded", "unknown"] as const)("reopens a %s wallet outcome in a fresh DOM using saved facts", async mode => {
    const test = await fixture();
    const raw = new Database(test.base.path);
    try {
      if (mode === "failed") raw.exec("CREATE TRIGGER refuse_hash BEFORE INSERT ON transaction_ledger BEGIN SELECT RAISE(ABORT, 'local ledger fault'); END");
      test.accept(); await test.sentRequest;
      test.reply(mode === "unknown" ? {status:"delivery_unknown",reason:"sdk_error"} : {status:"hash_returned",transactionHash:test.base.hash});
      const failure = "The transaction hash could not be saved to local activity.";
      if (mode === "failed") await vi.waitFor(() => expect(document.body.textContent).toContain(failure));
      await vi.waitFor(() => expect(raw.prepare("SELECT record_json FROM presentation_card").all().some(row =>
        JSON.stringify(row).includes(mode === "unknown" ? "delivery_unknown" : "hash_returned"))).toBe(true));
      const before = test.base.activity.currentRevision(test.base.reference.account);
      const chainRead = vi.spyOn(test.base.transactions,"readTransaction");
      test.calls.mockClear();
      const fresh = document.createElement("div");
      await test.reopen(fresh);
      expect(fresh.textContent!.includes(test.base.hash)).toBe(mode !== "unknown");
      expect(fresh.textContent!.includes(failure)).toBe(mode === "failed");
      if (mode === "failed") {
        expect(fresh.textContent).toContain("Chain lookup was not started.");
        expect(fresh.textContent).toContain("Execution has not been confirmed.");
        expect(test.base.activity.get(test.base.reference.account,test.base.hash)).toBeNull();
      }
      expect(test.calls.mock.calls.map(([call])=>call.name)).toEqual([cardToolContracts.open.mcp.name]);
      expect(chainRead).not.toHaveBeenCalled();
      expect(test.send).toHaveBeenCalledOnce();
      expect(test.base.activity.currentRevision(test.base.reference.account)).toBe(before);
    } finally {raw.close();}
  });
  it.each(["known", "changed", "missing"] as const)("preserves the received hash when its detail read is %s", async (detailFailure) => {
    const test = await fixture({ detailFailure });
    test.accept(); await test.sentRequest;
    test.reply({ status: "hash_returned", transactionHash: test.base.hash });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Details unavailable"));
    expect(document.body.textContent).toContain("Not confirmed");
    expect(document.body.textContent).toContain("A transaction hash was received. Execution has not been confirmed.");
    expect(document.body.textContent).toContain("Some details could not be displayed. The confirmed information is still shown.");
    expect(document.body.textContent).not.toMatch(/Request failed|Succeeded|Transaction failed/u);
    expect(document.body.textContent).toContain(test.base.hash);
    expect(document.querySelectorAll("h1")).toHaveLength(1);
    expect(document.querySelectorAll("article.card article.card")).toHaveLength(0);
    expect(document.body.textContent).not.toContain("untrusted detail error");
    if (detailFailure === "known") {
      expect(document.body.textContent).toContain("runtime_state_unavailable");
      expect(document.body.textContent).toContain("Local runtime state is unavailable.");
    } else expect(document.body.textContent).not.toContain("runtime_state_unavailable");
    expect(test.send).toHaveBeenCalledOnce();
    expect(test.calls.mock.calls.filter(([call]) => call.name === "activity_get_transaction")).toHaveLength(1);
  });

  it("keeps the initial receipt lookup failure visible after reading the stored receipt", async () => {
    const test = await fixture();
    test.accept();
    await test.sentRequest;
    vi.spyOn(test.base.deps.reads, "readTokenDecimals").mockRejectedValueOnce(new Error("Token metadata unavailable."));
    test.reply({status: "hash_returned", transactionHash: test.base.hash});
    await vi.waitFor(() => expect(document.body.textContent).toContain("Effect check: Unavailable."));
    const actionIndex = test.calls.mock.calls.findIndex(([call]) => call.name === "exchange_request_transaction");
    const action = await test.calls.mock.results[actionIndex]!.value;
    expect(action.structuredContent).toMatchObject({
      kind: "wallet_result", outcome: {status: "hash_returned", transactionHash: test.base.hash, recording: "recorded", lookup: "failed"},
    });
    expect(document.body.textContent).toContain("Chain lookup did not complete.");
    expect(document.body.textContent).toContain(test.base.hash);
    expect(test.calls.mock.calls.filter(([call]) => call.name === "activity_get_transaction")).toHaveLength(1);
    expect(test.calls.mock.calls.filter(([call]) => call.name === "activity_inspect_transaction")).toHaveLength(0);
    expect(test.send).toHaveBeenCalledOnce();
    expect(document.body.textContent).not.toContain("Token approval confirmed.");
  });
  it("shows the exact approval decision and reopens its outcome without starting a swap", async () => {
    const test = await fixture({approval: true});
    expect(document.querySelector("h1")?.textContent).toBe("Token approval");
    const approval = document.querySelector("table[aria-label='Token approval']")!;
    expect(approval.textContent).toContain("Allowance limit");
    expect(approval.textContent).toContain("Permit2");
    expect(test.send).not.toHaveBeenCalled();
    test.accept();
    await test.sentRequest;
    expect(document.body.textContent).not.toContain("Token approval confirmed.");
    test.reply({status: "hash_returned", transactionHash: test.base.hash});
    await vi.waitFor(() => expect(document.body.textContent).toContain("Token approval · Succeeded"));
    expect(document.body.textContent).not.toMatch(/fresh swap review/iu);
    const fresh = document.createElement("div");
    await test.reopen(fresh);
    expect(fresh.textContent).not.toMatch(/fresh swap review/iu);
    expect(fresh.textContent).toContain(test.base.hash);
    expect(test.send).toHaveBeenCalledOnce();
  });

  it("shows the original recorded result after one decision using only the local activity read", async () => {
    const test = await fixture();
    expect(document.querySelector("h1")?.textContent).toBe("Swap");
    const table = document.querySelector("table[aria-label='Swap review']")!;
    const firstRows = [...table.querySelectorAll("tr")].slice(0, 4);
    expect(firstRows.map(row => row.querySelector("th[scope='row']")?.textContent))
      .toEqual(["Send exactly", "Expected to receive", "Receive at least", "Maximum network fee"]);
    expect(firstRows.map(row => row.querySelector("td")?.textContent?.split(" ")[0]))
      .toEqual(["10", "20", "19", "0.000000000001"]);
    expect(document.body.textContent).not.toContain("Your decision is needed");
    expect(document.querySelector("details > summary")?.textContent).toBe("Transaction details");
    expect(test.send).not.toHaveBeenCalled(); test.accept(); await vi.waitFor(() => expect(test.send).toHaveBeenCalledOnce());
    test.reply({ status: "hash_returned", transactionHash: test.base.hash });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Request check: Matches. Effect check: Matches."));
    expect(document.body.textContent).toContain("Gas charged:");
    expect([...document.querySelectorAll("table[aria-label='Transaction amounts and fees'] th[scope='row']")].map(node => node.textContent))
      .toEqual(["Sent", "Received", "Network fee"]);
    expect(test.calls.mock.calls.filter(([call]) => call.name === "exchange_request_transaction")).toHaveLength(1);
    expect(test.calls.mock.calls.filter(([call]) => call.name === "activity_get_transaction")).toHaveLength(1);
    expect(test.send).toHaveBeenCalledOnce();
  });
  it("uses the owned response window and preserves admitted work when only its direct response is lost", async () => {
    const test = await fixture({ loseReply: true });
    test.accept(); await vi.waitFor(() => expect(test.send).toHaveBeenCalledOnce());
    expect(document.body.textContent).toContain("Submitting…");
    expect(document.body.textContent).not.toContain("Waiting for wallet approval");
    const call = test.calls.mock.calls.find(([call]) => call.name === "exchange_request_transaction")!;
    // The Review's five minutes plus the separately owned 89-second initial lookup.
    expect(call[1]).toMatchObject({ timeout: 389_000, maxTotalTimeout: 389_000, resetTimeoutOnProgress: false });
    test.rejectReply();
    await vi.waitFor(() => expect([...document.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Reload saved card"]));
    expect(test.calls.mock.calls.filter(([call]) => call.name === "presentation_cancel_wait")).toHaveLength(0);
    const cardId = cardActionEnvelopeSchema.parse(call[0].arguments).cardId;
    expect((await test.cards.get({ kind: "card", cardId })).presentation.state.record).toMatchObject({ inputState: "input_closed", closeReason: "submitted", outcome: null });
    [...document.querySelectorAll("button")].find(button => button.textContent === "Reload saved card")!.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Checking result…"));
    expect(document.body.textContent).toContain("Your request was accepted. Its result has not been confirmed yet.");
    expect(document.body.textContent).not.toMatch(/Completed|Request ended|Waiting for wallet approval/u);
    expect(test.send).toHaveBeenCalledOnce();
    test.reply({ status: "wallet_rejected" });
    await vi.waitFor(async () => expect((await test.cards.get({ kind: "card", cardId })).presentation.state.record)
      .toMatchObject({ inputState: "input_closed", outcome: { kind: "transaction", result: { status: "wallet_rejected" } } }));
    expect(test.send).toHaveBeenCalledOnce();
  });
  it("does not expose an action without the Host control capability", async () => {
    const test = await fixture({ tools: false });
    expect(test.calls).not.toHaveBeenCalled(); expect(test.send).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Unavailable");
    expect(document.querySelectorAll("button")).toHaveLength(0);
  });
});

describe("stored results and user next actions", () => {
  it("distinguishes complete empty intervals from partial and unavailable gaps without inventing no trades", async () => {
    for (const value of [stockTokenTradeHistoryAvailableFixture(), await stockTokenTradeHistoryGapFixture()]) {
      const data = value.data;
      if (data.status !== "available") throw new Error("Available history fixture required.");
      const entry = presentationContracts.stockTokenTradeHistory;
      const admitted = entry.parseResult(entry.parseInput({symbol: data.symbol, period: data.period}), value);
      const before = captureCanonicalJson(admitted);
      const rendered = renderPresentation(entry, admitted).node;
      const details = rendered.querySelector("details")!;
      details.open = true;
      const chartData = [...details.querySelectorAll("details")].find(section => section.querySelector("summary")?.textContent === "Chart data")!;
      chartData.open = true; chartData.dispatchEvent(new dom.window.Event("toggle"));
      const rows = [...chartData.querySelectorAll("tbody tr")];
      const expectations = {
        complete: "No qualifying trades occurred in this complete interval.",
        partial: "Data is incomplete for this interval. No-trade status is not confirmed.",
        unavailable: "Published data is unavailable for this interval. No-trade status is not confirmed.",
      } as const;
      for (const coverage of ["complete", "partial", "unavailable"] as const) {
        const index = data.positions.findIndex(position => position.coverage === coverage && position.candle === null);
        if (index < 0) continue;
        expect(rows[index]?.textContent).toContain(expectations[coverage]);
        if (coverage !== "complete") expect(rows[index]?.textContent).not.toContain("No qualifying trades occurred");
      }
      if (data.period.unit === "year") {
        expect(data.positions.some(position => position.coverage === "partial" && position.candle === null)).toBe(true);
        expect(data.positions.some(position => position.coverage === "unavailable" && position.candle === null)).toBe(true);
        expect(data.positions.every(position => position.candle === null)).toBe(true);
        expect(stockTokenTradeHistoryHumanSummary(data, value.meta.evaluatedAt)).toContain("No-trade status is not confirmed for the entire requested period.");
        expect(rendered.textContent).not.toContain("No qualifying trades occurred in the requested period.");
      } else expect(data.positions.some(position => position.coverage === "complete" && position.candle === null)).toBe(true);
      expect(captureCanonicalJson(admitted)).toEqual(before);
    }
  });

  it("offers pending-query guidance for the exact individual record without inspecting again or leaking App instructions to text", async () => {
    const fixture = await createReceiptFixture();
    try {
      const pending = normalizeRpcTransaction({...fixture.tx, blockHash: null, blockNumber: null, transactionIndex: null}, fixture.reference.account.chainId);
      let reads = 0;
      fixture.transactions.readTransaction = async () => { reads++; return {status: "pending", transaction: pending}; };
      fixture.receive();
      const subject = {account: fixture.reference.account, transactionHash: fixture.hash};
      const controller = new AbortController();
      const query = fixture.activity.inspect(subject.account, subject.transactionHash, controller.signal);
      await vi.waitFor(() => expect(fixture.activity.get(subject.account, subject.transactionHash)?.inspection?.data.status).toBe("pending"));
      controller.abort();
      await query;
      const record = fixture.activity.get(subject.account, subject.transactionHash);
      if (!record) throw new Error("The pending transaction must have been recorded.");
      const before = captureCanonicalJson(record);
      const activityRecord = toActivityTransactionRecord(record);
      const entry = presentationContracts.activityTransaction;
      const admitted = entry.parseResult(entry.parseInput(subject), activityRecord);
      expect(admitted).toMatchObject({requestComparison:"matched",inspection:{data:{status:"pending"}}});
      const readCount = reads;
      for (let view = 0; view < 2; view++) {
        const rendered = renderPresentation(entry, admitted);
        expect(rendered.node.textContent).toContain("The transaction is pending according to the recorded network response.");
        expect(rendered.node.textContent).toContain("Ask in chat to check the current result for this transaction.");
        expect(rendered.node.textContent).toContain(fixture.hash);
        expect(rendered.node.textContent).toContain(subject.account.address);
        expect(rendered.node.querySelectorAll("button")).toHaveLength(0);
      }
      expect(reads).toBe(readCount);
      expect(captureCanonicalJson(fixture.activity.get(subject.account, subject.transactionHash))).toEqual(before);
      expect(transactionSectionsText(transactionRecordSections(activityRecord))).not.toContain("Ask in chat");
      const page = fixture.activity.list(subject.account);
      const listed = renderPresentation(presentationContracts.activityTransactions, captureCanonicalJson({
        ...page,records:page.records.map(toActivityTransactionRecord),
      }));
      expect(listed.node.textContent).not.toContain("Ask in chat");
      expect(listed.node.textContent).toContain("Pending");
      expect(listed.node.querySelectorAll("details:not(details details)")).toHaveLength(1);
      const transaction = listed.node.querySelector("details")!;
      expect(transaction.querySelector("summary")?.textContent).toBe("Transaction details");
      expect(transaction.open).toBe(false);
      expect(transaction.querySelector(".identifier-full")?.textContent).toBe(fixture.hash);
    } finally { await fixture.close(); }
  });
});
