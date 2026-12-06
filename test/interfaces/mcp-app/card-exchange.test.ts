import {contractAnalysisSchema, createContractAnalysisSourceClaim} from "../../../src/intelligence/analysis-contract.js";
import {requestReviewLimits} from "../../../src/review/request-limits.js";
import {canonicalJsonStringify,captureCanonicalJson} from "../../../src/core/client.js";
import {observeFixtureExchange, createFixtureReviewApplication} from "../../review/fixture.js";
import {transactionAttempt} from "../../wallet/transaction-attempt-fixture.js";
import {checkPrivateDiscard} from "./private-discard-check.js";
import {PresentationWorkBudget} from "../../../src/interfaces/presentation-work.js";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReceiptFixture } from "../../receipt-activity/fixture.js";
import { createSigningCodec } from "../../../src/chain/evm-standard.js";
import { exchangeReviewSchema } from "../../../src/review/contracts.js";
import {createOwnerInstanceId} from "../../../src/runtime/runtime-identity.js";
import { PresentationCardApplication } from "../../../src/interfaces/mcp-app/card-application.js";
import type { CardDomains } from "../../../src/interfaces/mcp-app/card-sources.js";
import type { WalletRequestResponse } from "../../../src/wallet/request-contract.js";
import type {CardPresentation} from "../../../src/interfaces/mcp-app/card-contract.js";
import {ChainOperationError} from "../../../src/chain/errors.js";

const closes: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });
const unexpected = async (): Promise<never> => { throw new Error("Unexpected domain call"); };
const setup = async (blocked = false) => {
  const base = await createReceiptFixture();
  base.database.ownerStore().publishOwner(createOwnerInstanceId(), Buffer.alloc(32, 7).toString("base64url"), base.deps.clock.now());
  let reply!: (value: WalletRequestResponse) => void;
  const response = new Promise<WalletRequestResponse>((resolve) => { reply = resolve; });
  let sent!: () => void;
  const started = new Promise<void>((resolve) => { sent = resolve; });
  const request = vi.fn(async () => { sent(); return transactionAttempt(base.deps.clock, response); });
  const readTransaction = vi.fn(base.transactions.readTransaction);
  const transactions = { ...base.transactions, readTransaction, nonce: vi.fn(base.transactions.nonce), ...(blocked ? { balance: async () => "0" } : {}) };
  const resolveAccount = vi.fn(base.deps.activeWallet.resolveAccount);
  const application = createFixtureReviewApplication({ preparation: { ...base.deps, transactions, activeWallet: {...base.deps.activeWallet, resolveAccount} },
    receiptInvocationPorts: base.invocationPorts, nativeUnitAuthority: base.nativeUnitAuthority,
    codec: base.codec, signingCodec: createSigningCodec(), walletRequests: { hasPendingRequest: () => false, startRequest: request },
    ledger: base.database.transactionLedgerStore() });
  const createReview = vi.fn(application.exchange.start);
  const domains: CardDomains = { exchange: {...application.exchange, start: createReview}, signing: application.signing,
    wallet: { prepareReview: unexpected, getReviewSource: () => {throw new Error("Unexpected Wallet source");}, discardPreparedReview: () => {},
      getAccountSelection: unexpected, selectAccount: unexpected, review: unexpected, decide: unexpected, get: unexpected, readStoredOperation: () => {throw new Error("Unexpected stored Wallet operation read.");}, getPresentation: unexpected, cancel: unexpected },
    token: { prepareReview: unexpected, getReviewSource: () => {throw new Error("Unexpected Token source");}, discardPreparedReview: () => {},
      review: unexpected, decide: unexpected, readStoredOperation: () => { throw new Error("Unexpected Token read"); } } };
  const readPresentation = vi.fn(application.presentations.readPresentation);
  const dependencies = {work: new PresentationWorkBudget(), ownerSignal: new AbortController().signal, clock: base.deps.clock, store: base.database.presentationCardStore(),
    admitReviewDiscard: application.admitReviewDiscard, snapshots: base.database.presentationSnapshotStore(), reviews: { readPresentation }, domains, readExecution: { execute: unexpected } };
  const cards = new PresentationCardApplication(dependencies);

  closes.push(async () => { reply({ status: "wallet_rejected" }); await cards.close(); await application.close(); await base.close(); });
  const start = async () => {
    const created = await cards.startDecision({kind: "transaction", source: {kind: "new", input: base.input.request}}, new AbortController().signal);
    const state = await cards.get({kind: "card", cardId: created.cardId}).then((delivery) => delivery.presentation.state);
    if (state.record === null || state.record.kind !== "transaction") throw new Error("Transaction card required");
    const review = exchangeReviewSchema.parse(blocked ? await createReview.mock.results[0]!.value : application.exchange.get(state.record.operationId));
    return { review, record: state.record, context: { cardId: state.record.cardId, cardOpenRequestId: Buffer.alloc(32, 91).toString("base64url") } };
  };
  return { base, cards, dependencies, application, request, started, reply, response, readTransaction, readPresentation, transactions, resolveAccount, start };
};

describe("transaction card handoff", () => {
  it("classifies complete Review and direct input capacity before publishing the card", async () => {
    const t = await setup();
    const inspect = t.base.inspect.getMockImplementation()!;
    let members = 0;
    const targets = new Map<string, number>();
    t.base.inspect.mockImplementation(async (...args) => {
      const execution = await inspect(...args);
      const address = args[2];
      if (!targets.has(address)) targets.set(address, targets.size);
      const count = Math.max(0, Math.min(32, members - targets.get(address)! * 32));
      if (!count || execution.analysis.declaredFunctions.status !== "observed") return execution;
      const signatures = [...new Set([...execution.analysis.declaredFunctions.signatures, "DEFAULT_ADMIN_ROLE()",
        "hasRole(bytes32,address)", "getRoleAdmin(bytes32)", "grantRole(bytes32,address)", "revokeRole(bytes32,address)",
        "renounceRole(bytes32,address)", "getRoleMember(bytes32,uint256)", "getRoleMemberCount(bytes32)"])].sort();
      const analysis = contractAnalysisSchema.parse({...execution.analysis, declaredFunctions:{status:"observed",signatures},
        controls:{...execution.analysis.controls, defaultAdmins:{status:"observed",
          members:Array.from({length:count}, (_,i) => "0x" + (i+1).toString(16).padStart(40,"0"))}}});
      return {...execution, analysis, sourceObservations:execution.sourceObservations.map(source => ({
        ...source, claim:createContractAnalysisSourceClaim(analysis, source.role)}))};
    });
    const signal = new AbortController().signal;
    const byteCount = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
    const limit = requestReviewLimits.reviewUtf8Bytes;
    const sizes = new Set<string>();
    for (members of [100, 104, 105, 106, 108]) {
      const observed = await observeFixtureExchange(t.base.deps, t.base.input, signal, t.base.permission);
      if (!observed.ok) throw Error("Expected an admitted observation.");
      const review = {state:"ready_for_wallet_review", observation:observed.review, expectedEffect:observed.expectedEffect};
      const tooLarge = byteCount({review,initiatedBy:"mcp_app"}) > limit;
      sizes.add(byteCount(review) > limit ? "review" : tooLarge ? "decision" : "fits");
      const {cardId} = await t.cards.startDecision({kind:"transaction",source:{kind:"new",input:t.base.input.request}},signal);
      const {presentation} = await t.cards.open({cardId,cardOpenRequestId:Buffer.alloc(32,92).toString("base64url")});
      const record = presentation.state.record;
      if (record?.kind !== "transaction" || !record.operationId) throw Error("Expected a transaction card.");
      if (tooLarge) {
        expect(record.outcome).toEqual({kind:"review",state:"blocked",failureCode:"exchange_capacity_exceeded"});
        expect(presentation.actions).toEqual([]);
        expect(t.application.exchange.get(record.operationId)).toBeNull();
      } else {
        expect(presentation.display.kind).toBe("decision");
        t.application.exchange.cancel(record.operationId);
      }
      expect(t.request).not.toHaveBeenCalled();
    }
    expect(sizes).toEqual(new Set(["fits","decision","review"]));
  });

  it.each(["consistent", "conflicting"] as const)("retains the reviewed nonce when reconciliation sees a %s old head", async mode => {
    const t = await setup();
    const observations: string[] = [];
    t.transactions.nonce.mockImplementation(async (_context, block) => {
      const scanning = observations.length === 2;
      const confirmed = scanning && mode === "conflicting" ? "1" : "3";
      observations.push(block.anchor.blockNumber + "/" + confirmed);
      if (scanning) t.base.advanceBlock();
      return {confirmed, pending:"3"};
    });
    const {review,record,context} = await t.start();
    if (review.state !== "ready_for_wallet_review") throw Error("Expected a ready Review.");
    t.request.mockImplementation(async () => transactionAttempt(t.base.deps.clock, Promise.resolve({status:"wallet_rejected"})));
    const action = t.cards.action(context,{review,initiatedBy:"mcp_app"},new AbortController().signal);
    if (mode === "conflicting") {
      await expect(action).rejects.toMatchObject({failure:{error:{code:"source_inconsistent"}}});
      expect(observations).toEqual(["100/3","100/3","100/1"]);
      expect((await t.cards.open(context)).presentation.state.record).toEqual(record);
      expect(t.request).not.toHaveBeenCalled();
    } else {
      expect(await action).toMatchObject({result:{outcome:{status:"wallet_rejected"}}});
      expect(observations).toEqual(["100/3","100/3","100/3","101/3"]);
      expect(t.request).toHaveBeenCalledOnce();
    }
  });

  it.each(["before deadline", "during account lookup", "after reservation"] as const)(
    "reopens the transaction preparation result: %s", async phase => {
      const t = await setup();
      const deadline = "2026-09-08T00:00:05.000Z";
      t.resolveAccount.mockImplementationOnce(async (...args) => {
        const account = await t.base.deps.activeWallet.resolveAccount(...args);
        t.base.setTime(phase === "during account lookup" ? deadline : "2026-09-08T00:00:04.999Z");
        return account;
      });
      if (phase === "after reservation") {
        t.transactions.nonce.mockImplementationOnce(async (...args) => {
          t.base.setTime(deadline);
          return t.base.transactions.nonce(...args);
        });
      }
      const created = await t.cards.startDecision({kind: "transaction", source: {kind: "new",
        input: {...t.base.input.request, deadline}}}, new AbortController().signal);
      const opened = await t.cards.open({cardId: created.cardId, cardOpenRequestId: Buffer.alloc(32, 92).toString("base64url")});
      const record = opened.presentation.state.record;
      if (record?.kind !== "transaction" || record.operationId === null) throw Error("Expected a stored transaction card.");
      if (phase === "before deadline") {
        expect(record.inputState).toBe("input_pending");
        expect(opened.presentation.display.kind).toBe("decision");
        expect(t.application.exchange.get(record.operationId)?.observation.data.actionExpiresAt).toBe(deadline);
      } else {
        expect(record).toMatchObject({inputState: "input_closed", outcome: {kind: "review", state: "blocked", failureCode: "review_expired"}});
        expect(opened.presentation).toMatchObject({display: {kind: "summary"}, actions: []});
        expect(t.application.exchange.get(record.operationId)).toBeNull();
      }
      expect(t.resolveAccount).toHaveBeenCalledOnce();
      expect(t.request).not.toHaveBeenCalled();
    },
  );

  it("reopens a closed source-v1 transaction card without re-admitting its retired Review",async()=>{
    const t=await setup(true);
    const {record,context}=await t.start();
    expect(record).toMatchObject({contractVersion:"2",inputState:"input_closed",outcome:{kind:"review",state:"blocked"}});
    const raw=new Database(t.base.path);
    try {
      const old={...record,contractVersion:"1"};
      raw.prepare("UPDATE presentation_card SET record_json=? WHERE card_id=?").run(canonicalJsonStringify(captureCanonicalJson(old)),record.cardId);
      t.readPresentation.mockClear();
      expect((await t.cards.open(context)).presentation).toMatchObject({state:{record:old},display:{kind:"summary"}});
      expect(t.readPresentation).not.toHaveBeenCalled();
      expect(t.request).not.toHaveBeenCalled();
    } finally {raw.close();}
  });

  it("preserves a shared transaction Review when COMMIT fails and discards it only on a successful retry", async () => {
    const test = await setup();
    await checkPrivateDiscard(test.dependencies, test.base.path, "transaction", test.base.input.request, "COMMIT");
    expect(test.request).not.toHaveBeenCalled();
  });

  it("does not let direct cancellation discard a prepared transaction", async () => {
    const test = await setup(); const {review} = await test.start();
    if (review.state !== "ready_for_wallet_review") throw new Error("Ready transaction required.");
    const id = review.observation.data.operationId;
    const prepared = await test.application.exchange.prepareConfirm({review, initiatedBy: "mcp_app"}, new AbortController().signal);
    try {
      expect(test.application.presentations.readPresentation(id)).toEqual({status: "unavailable", reason: "runtime_unavailable"});
      expect(test.application.exchange.cancel(id)).toEqual({operationId: id, status: "unavailable"});
      expect(test.application.exchange.get(id)).toEqual(review);
      expect(test.request).not.toHaveBeenCalled();
      test.reply({status: "wallet_rejected"});
      expect(await prepared.execute()).toMatchObject({kind: "wallet_result", outcome: {status: "wallet_rejected"}});
      expect(test.request).toHaveBeenCalledOnce();
    } finally {prepared.discard();}
  });

  it("retains the original transaction source after a temporary RPC denial and sends only after fresh explicit input", async () => {
    const test = await setup(); const {review, record, context} = await test.start();
    if (review.state !== "ready_for_wallet_review") throw new Error("Ready fixture required.");
    vi.spyOn(test.transactions, "balance").mockRejectedValueOnce(new ChainOperationError("chain_response_unavailable"));
    await expect(test.cards.action(context, {review, initiatedBy: "mcp_app"}, new AbortController().signal))
      .rejects.toMatchObject({failure: {error: {code: "chain_response_unavailable"}}});
    expect(test.base.database.presentationCardStore().read(record.cardId)).toEqual(record);
    expect(test.application.exchange.get(record.operationId)).toEqual(review);
    expect(test.request).not.toHaveBeenCalled();
    void test.started.then(() => test.reply({status: "wallet_rejected"}));
    expect(await test.cards.action(context, {review, initiatedBy: "mcp_app"}, new AbortController().signal))
      .toMatchObject({result: {kind: "wallet_result", outcome: {status: "wallet_rejected"}}});
    expect(test.request).toHaveBeenCalledOnce();
  });

  it("retains a real blocked decision's state without its response-only request or a live slot", async () => {
    const test = await setup(true); const { review, record } = await test.start();
    expect(review.state).toBe("blocked");
    expect(record).toMatchObject({ inputState: "input_closed", closeReason: "invalidated", outcome: { kind: "review", state: "blocked" }, snapshotId: null });
    expect(record).not.toHaveProperty("request");
    expect(JSON.stringify(record)).not.toContain('"conditions":');
    const raw = new Database(test.base.path, { readonly: true });
    try { expect(raw.prepare("SELECT count(*) AS count FROM presentation_snapshot").get()).toEqual({ count: 0 }); }
    finally { raw.close(); }
    test.readPresentation.mockClear();
    expect(await test.cards.open({ cardId: record.cardId, cardOpenRequestId: Buffer.alloc(32, 91).toString("base64url") }).then((delivery) => delivery.presentation.state)).toMatchObject({ mode: "static" });
    expect(test.readPresentation).not.toHaveBeenCalled(); expect(test.request).not.toHaveBeenCalled();
  });

  it("adopts an actual refresh-required response without enabling the old decision", async () => {
    const test = await setup(); const { review, record, context } = await test.start();
    if (review.state !== "ready_for_wallet_review") throw new Error("Ready fixture required");
    await test.cards.open(context).then((delivery) => delivery.presentation.state); test.base.replaceConnection();
    expect(await test.cards.action(context, { review, initiatedBy: "mcp_app" }, new AbortController().signal).then((delivery) => delivery.result))
      .toMatchObject({ kind: "review", review: { state: "refresh_required" } });
    expect(test.base.database.presentationCardStore().read(record.cardId)).toMatchObject({inputState: "input_closed", closeReason: "invalidated", dispatchId: null,
      outcome: {kind: "review", state: "refresh_required"}});
    test.readPresentation.mockClear();
    expect(await test.cards.open({ cardId: record.cardId, cardOpenRequestId: Buffer.alloc(32, 89).toString("base64url") }).then((delivery) => delivery.presentation.state))
      .toMatchObject({ mode: "static", record: { outcome: { kind: "review", state: "refresh_required" } } });
    expect(test.readPresentation).not.toHaveBeenCalled(); expect(test.request).not.toHaveBeenCalled();
  });

  it("ends only the original wait, then records a late hash without receipt lookup or card resurrection", async () => {
    const test = await setup(); const { review, record, context } = await test.start();
    if (review.state !== "ready_for_wallet_review") throw new Error("Ready fixture required");
    await test.cards.open(context).then((delivery) => delivery.presentation.state);
    const result = test.cards.action(context, { review, initiatedBy: "mcp_app" }, new AbortController().signal).then((delivery) => delivery.result);
    expect(await Promise.race([test.started.then(() => ({status: "started"})), result.then((value) => ({status: "result", value}))])).toEqual({status: "started"});
    expect((await test.cards.get({kind: "card", ...context})).presentation.actions).toEqual(["stop"]);
    let savedEnd: CardPresentation["state"] | undefined;
    const ending = test.cards.cancelWait({cardId: record.cardId}).then((delivery) => {savedEnd = delivery.presentation.state; return savedEnd;});
    void ending.catch(() => undefined);
    await new Promise<void>((resolve) => setImmediate(resolve));
    try { expect(savedEnd).toMatchObject({mode: "static", record: {outcome: {kind: "transaction", result: {status: "delivery_unknown"}}}}); }
    catch (error) {test.reply({status: "wallet_rejected"}); await Promise.allSettled([ending, result]); throw error;}
    const ended = await ending;
    expect(await result).toMatchObject({ kind: "wallet_result", outcome: { status: "delivery_unknown" } });
    const readsBefore = test.readTransaction.mock.calls.length;
    const account = review.observation.data.intent.account;
    expect(test.base.database.transactionLedgerStore().read(account, test.base.hash)).toBeNull();
    test.reply({ status: "hash_returned", transactionHash: test.base.hash });
    await test.response; await new Promise<void>((resolve) => setImmediate(resolve));
    expect(test.base.database.transactionLedgerStore().read(account, test.base.hash)).not.toBeNull();
    expect(test.readTransaction).toHaveBeenCalledTimes(readsBefore);
    expect(await test.cards.get({ kind: "card", cardId: record.cardId }).then((delivery) => delivery.presentation.state)).toEqual(ended);
    expect(test.request).toHaveBeenCalledOnce();
  });
});
