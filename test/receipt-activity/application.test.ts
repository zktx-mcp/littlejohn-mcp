import {createFixtureReviewApplication} from "../review/fixture.js";
import {transactionAttempt} from "../wallet/transaction-attempt-fixture.js";
import { createSigningCodec } from "../../src/chain/evm-standard.js";
import { mkdtemp, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import {canonicalJsonStringify, captureCanonicalJson, parseUnsignedDecimal, parseHash32, parseHexBytes} from "../../src/core/index.js";
import {evmChainIdSchema, parseEvmAddress} from "../../src/evm/identities.js";
import {keccak256FromUtf8} from "../../src/evm/keccak256.js";
import { normalizeIncludedTransaction, normalizeRpcTransaction } from "../../src/chain/normalization.js";
import { serializeDynamicFeeRequest, type TransactionChainReadPort } from "../../src/chain/transaction-reads.js";
import { ProductDatabase } from "../../src/runtime/database.js";
import { ReceiptActivity } from "../../src/receipt-activity/application.js";
import { receiptActivityFailureCode } from "../../src/receipt-activity/errors.js";
import { getRuntimeOperationFailure } from "../../src/runtime/errors.js";
import { createReadyExchangeReview } from "../../src/review/contracts.js";
import { createReviewedRequestReference } from "../../src/review/request-reference.js";
import { createExchangeFixture } from "../review/fixture.js";
import { uniswapV4ContractAddresses } from "../../src/protocols/uniswap-v4/client.js";

import type {TransactionDependencyEvent} from "../../src/receipt-activity/admission.js";
import { createReceiptFixture as fixture, reserveFixtureSend } from "./fixture.js";
const reconcile = async (test: Awaited<ReturnType<typeof fixture>>) => {
  const events: TransactionDependencyEvent[] = [];
  await test.activity.reconcileAccount(test.reference.account, new AbortController().signal, event => events.push(event));
  expect(events[0]?.kind).toBe("begin");
  expect(events.at(-1)?.kind).toBe("complete");
  return events.flatMap(event => event.kind === "dependency" ? [event.value] : []);
};
const qty = (value: string | bigint) => `0x${BigInt(value).toString(16)}`;
describe("transaction ledger and receipt process", () => {
  it.each(["legacy", "dynamic"] as const)("retains the receipt gas charge for a discounted %s transaction", async kind => {
    const test = await fixture();
    try {
      if (kind === "dynamic") {
        test.receive();
        // The reviewed type-2 request has a priority cap of one wei per gas.
        test.receipt.effectiveGasPrice = "0x0";
      } else {
        Object.assign(test.tx, {type: "0x1", gasPrice: "0x9"});
        test.receipt.type = "0x1";
        test.receipt.effectiveGasPrice = "0x3";
      }
      const {account} = test.reference;
      const result = await test.activity.inspect(account, test.hash, new AbortController().signal);
      expect(result).toMatchObject({status: "observed", record: {inspection: {data: {
        status: "included", execution: "success", requestComparison: kind === "dynamic" ? "matched" : "unavailable",
        fees: {gasUsed: "21000", effectiveGasPrice: kind === "dynamic" ? "0" : "3",
          amount: {raw: kind === "dynamic" ? "0" : "63000"}},
      }}}});
      await test.reopen();
      expect(test.activity.get(account, test.hash)).toEqual(result.record);
      expect(test.activity.list(account).records).toEqual([result.record]);
    } finally { await test.close(); }
  });

  it("reads a large ledger and rejects corrupt or orphaned rows when accessed", async () => {
    const test = await fixture(); const raw = new Database(test.path);
    try {
      test.receive(); const original = test.activity.get(test.reference.account, test.hash)!;
      const insert = raw.prepare("INSERT INTO transaction_ledger(chain_id, transaction_hash, account_address, record_json) VALUES (?, ?, ?, ?)");
      raw.transaction(() => {
        for (let id = 0; id < 16_385; id += 1) {
          const hash = `0x${id.toString(16).padStart(64, "0")}`;
          insert.run(original.account.chainId, hash, original.account.address, canonicalJsonStringify(captureCanonicalJson({...original, transactionHash: hash})));
        }
        raw.prepare("UPDATE transaction_ledger_revision SET revision = 16386").run();
      })();
      await test.reopen();
      expect(test.activity.get(original.account, test.hash)).toEqual(original);
      expect(test.activity.list(original.account).records).toHaveLength(25);
      const badHash = parseHash32(`0x${"0".repeat(64)}`);
      raw.pragma("ignore_check_constraints = ON");
      raw.prepare("UPDATE transaction_ledger SET record_json = '{}' WHERE transaction_hash = ?").run(badHash);
      await test.reopen();
      expect(test.activity.get(original.account, test.hash)).toEqual(original);
      expect(() => test.activity.get(original.account, badHash)).toThrow();
      raw.pragma("foreign_keys = OFF"); raw.prepare("DELETE FROM transaction_ledger_revision").run();
      expect(() => test.activity.currentRevision(original.account)).toThrow("unavailable");
      expect(() => test.activity.list(original.account)).toThrow("unavailable");
    } finally {raw.close(); await test.close();}
  });
  it("commits exact signed-64 revisions with rows, preserves identical writes and rejects stale or exhausted writers", async () => {
    const test = await fixture(); const raw = new Database(test.path);
    try {
      const store = test.database.transactionLedgerStore(); const account = test.reference.account;
      expect(store.revision(account)).toBe("0");
      test.receive(); const original = store.read(account, test.hash)!;
      expect(store.revision(account)).toBe("1");
      expect(store.write(original, "1")).toBe("1");
      raw.prepare("UPDATE transaction_ledger_revision SET revision = ?").run(9_007_199_254_740_992n);
      expect(store.revision(account)).toBe("9007199254740992");
      const next = {...original, transactionHash: parseHash32(`0x${"ae".repeat(32)}`)};
      expect(store.write(next, "9007199254740992")).toBe("9007199254740993");
      const rejected = {...original, transactionHash: parseHash32(`0x${"af".repeat(32)}`)};
      expect(() => store.write(rejected, "9007199254740992")).toThrow("changed");
      expect(store.read(account, rejected.transactionHash)).toBeNull();
      raw.prepare("UPDATE transaction_ledger_revision SET revision = ?").run(9_223_372_036_854_775_807n);
      expect(() => store.write(rejected)).toThrow("unavailable");
      expect(store.read(account, rejected.transactionHash)).toBeNull();
      expect(store.revision(account)).toBe("9223372036854775807");
      raw.exec("CREATE TRIGGER refuse_ledger BEFORE INSERT ON transaction_ledger BEGIN SELECT RAISE(ABORT, 'disk write refused'); END");
      raw.prepare("UPDATE transaction_ledger_revision SET revision = 1").run();
      expect(() => store.write(rejected)).toThrow();
      expect(store.revision(account)).toBe("1");
      expect(store.read(account, rejected.transactionHash)).toBeNull();
    } finally {raw.close(); await test.close();}
  });

  it("does not complete a reconciliation when another writer intervenes after begin", async () => {
    const test = await fixture();
    try {
      test.receive(); const events: TransactionDependencyEvent[] = [];
      const original = test.activity.get(test.reference.account, test.hash)!;
      await expect(test.activity.reconcileAccount(test.reference.account, new AbortController().signal, event => {
        events.push(event);
        if (event.kind === "begin") test.database.transactionLedgerStore().write({...original,
          transactionHash: parseHash32(`0x${"ae".repeat(32)}`)});
      })).rejects.toThrow("changed");
      expect(events.map(event => event.kind)).toEqual(["begin"]);
    } finally {await test.close();}
  });

  it("does not classify malformed observed identity or nonce as a settled dependency", async () => {
    const test = await fixture(); const raw = new Database(test.path);
    try {
      test.receive();
      for (const observedTransaction of [{sender: 42, nonce: "1"}, {sender: `0x${"22".repeat(20)}`, nonce: "01"}]) {
        const original = test.activity.get(test.reference.account, test.hash);
        if (original === null) throw new Error("A retained Wallet hash is required.");
        raw.prepare("UPDATE transaction_ledger SET record_json = ? WHERE transaction_hash = ?")
          .run(canonicalJsonStringify(captureCanonicalJson({...original, observedTransaction})), test.hash);
        expect(raw.prepare("SELECT reconciliation_candidate AS candidate FROM transaction_ledger WHERE transaction_hash = ?")
          .get(test.hash)).toEqual({candidate: 1});
        const events: TransactionDependencyEvent[] = [];
        await expect(test.activity.reconcileAccount(test.reference.account, new AbortController().signal, event => events.push(event))).rejects.toThrow();
        expect(events.map(event => event.kind)).toEqual(["begin"]);
        raw.prepare("UPDATE transaction_ledger SET record_json = ? WHERE transaction_hash = ?")
          .run(canonicalJsonStringify(captureCanonicalJson(original)), test.hash);
      }
    } finally {raw.close(); await test.close();}
  });

  it("consumes reconciliation pages without a retained-history limit and validates each page revision", async () => {
    const test = await fixture();
    try {
      test.receive(); const store = test.database.transactionLedgerStore();
      const original = store.read(test.reference.account, test.hash)!;
      // 26 admitted missing hashes exercise the 25-row boundary; no expected
      // dependency is produced by the inspection computation itself.
      for (let id = 0; id < 26; id += 1) store.write({...original,
        transactionHash: parseHash32(`0x${id.toString(16).padStart(64, "0")}`)});
      vi.spyOn(test.transactions, "readTransaction").mockResolvedValue({status: "not_found"});
      const unresolved = await reconcile(test);
      expect(unresolved).toHaveLength(27);
      expect(unresolved.every(value => value.status === "not_found" && value.nonce === null)).toBe(true);
      expect(unresolved.map(value => value.transactionHash)).toEqual([
        ...Array.from({length: 26}, (_, id) => `0x${id.toString(16).padStart(64, "0")}`), test.hash]);
    } finally {await test.close();}
  });
  it("hands the same command through Review, one Wallet request, the ledger and its public read contract", async () => {
    const test = await fixture();
    const request = vi.fn(async () => transactionAttempt(test.deps.clock, Promise.resolve({status:"hash_returned",transactionHash:test.hash})));
    const app = createFixtureReviewApplication({ preparation: { ...test.deps, transactions: test.transactions },
      receiptInvocationPorts: test.invocationPorts, nativeUnitAuthority: test.nativeUnitAuthority,
      codec: test.codec, signingCodec: createSigningCodec(), walletRequests: { hasPendingRequest: () => false, startRequest: request },
      ledger: test.database.transactionLedgerStore() });
    try {
      const review = await app.exchange.start(test.input.request, new AbortController().signal);
      expect(review.state).toBe("ready_for_wallet_review");
      if (review.state !== "ready_for_wallet_review") return;
      expect(app.presentations.readPresentation(review.observation.data.operationId).status).toBe("available");
      const result = await app.exchange.confirm({ review, initiatedBy: "cli" }, new AbortController().signal);
      expect(result).toMatchObject({ kind: "wallet_result", outcome: { status: "hash_returned", recording: "recorded", lookup: "completed" } });
      expect(request).toHaveBeenCalledTimes(1);
      expect(app.exchange.get(review.observation.data.operationId)).toBeNull();
      expect(app.presentations.readPresentation(review.observation.data.operationId).status).toBe("unavailable");
      const record = app.activity.get({ account: test.reference.account, transactionHash: test.hash });
      expect(record?.inspection?.data).toMatchObject({ execution: "success", requestComparison: "matched", effectComparison: "matched" });
      expect(app.activity.list({ account: test.reference.account, cursor: null }).records).toEqual([record]);
    } finally { await app.close(); await test.close(); }
  });
  it("records a settlement-only hash exactly once in SQLite after public delivery ended", async () => {
    const test = await fixture();
    let settle!: (outcome: {status:"hash_returned";transactionHash:typeof test.hash}) => void;
    const settlement = new Promise<{status:"hash_returned";transactionHash:typeof test.hash}>(resolve => {settle = resolve;});
    const send = vi.fn(async () => transactionAttempt(test.deps.clock, Promise.resolve({status:"delivery_unknown",reason:"request_expired"}), settlement));
    const ledger = test.database.transactionLedgerStore();
    const write = vi.fn(ledger.write.bind(ledger));
    const readTransaction = vi.spyOn(test.transactions, "readTransaction");
    const app = createFixtureReviewApplication({preparation:{...test.deps,transactions:test.transactions},
      receiptInvocationPorts:test.invocationPorts,nativeUnitAuthority:test.nativeUnitAuthority,codec:test.codec,signingCodec:createSigningCodec(),
      walletRequests:{hasPendingRequest:()=>false,startRequest:send},ledger:{...ledger,write}});
    try {
      const signal = new AbortController().signal;
      const review = await app.exchange.start(test.input.request,signal);
      if (review.state !== "ready_for_wallet_review") throw new Error("Expected a ready review.");
      expect(await app.exchange.confirm({review,initiatedBy:"cli"},signal))
        .toEqual({kind:"wallet_result",outcome:{status:"delivery_unknown"}});
      expect(write).not.toHaveBeenCalled();
      const closing = app.close();
      settle({status:"hash_returned",transactionHash:test.hash});
      await closing;
      expect(send).toHaveBeenCalledOnce();
      expect(write).toHaveBeenCalledOnce();
      expect(readTransaction).not.toHaveBeenCalled();
      await test.reopen();
      expect(test.activity.get(test.reference.account,test.hash)).toMatchObject({
        transactionHash:test.hash,origin:{kind:"wallet",reference:{account:test.reference.account,
          walletRequestCommitment:review.observation.data.walletRequestCommitment}},inspection:null,observedTransaction:null});
    } finally {settle({status:"hash_returned",transactionHash:test.hash}); await app.close(); await test.close();}
  });
  it("blocks an unobserved wallet hash, then permits replacement of an independently observed same-nonce transaction", async () => {
    const test = await fixture();
    const send = vi.fn(async (): Promise<never> => { throw new Error("Unexpected wallet handoff"); });
    const app = createFixtureReviewApplication({preparation:{...test.deps,transactions:test.transactions}, receiptInvocationPorts:test.invocationPorts,
      nativeUnitAuthority:test.nativeUnitAuthority, codec:test.codec, signingCodec:createSigningCodec(),
      walletRequests:{hasPendingRequest:()=>false,startRequest:send},ledger:test.database.transactionLedgerStore()});
    const signal = new AbortController().signal;
    const candidate = parseHash32("0x" + "91".repeat(32));
    const pending = (hash: typeof candidate) => ({status:"pending" as const, transaction:normalizeRpcTransaction({
      ...test.tx, hash, blockHash:null,blockNumber:null,transactionIndex:null},test.reference.account.chainId)});
    let oldVisible = false;
    vi.spyOn(test.transactions, "readTransaction").mockImplementation(async (_context, hash) =>
      hash === candidate || oldVisible && hash === test.hash ? pending(hash) : {status:"not_found"});
    try {
      test.receive();
      const replace = {kind:"replace_fees" as const, account:test.input.request.account, transactionHash:candidate,
        fees:{maxFeePerGas:test.original.privateRequest.maxFeePerGas,maxPriorityFeePerGas:test.original.privateRequest.maxPriorityFeePerGas}};
      const command = {...replace,fees:{maxFeePerGas:parseUnsignedDecimal("11"),maxPriorityFeePerGas:parseUnsignedDecimal("2")}};
      for (const request of [test.input.request, command]) {
        expect(await app.exchange.start(request,signal)).toMatchObject({state:"blocked",failure:{error:{code:"exchange_transaction_unobserved"}}});
      }
      oldVisible = true;
      await reconcile(test);
      expect(test.activity.get(test.reference.account,test.hash)?.observedTransaction).toEqual({sender:test.reference.account.address,nonce:"1"});
      oldVisible = false;
      const review = await app.exchange.start(command,signal);
      expect(review.state).toBe("ready_for_wallet_review");
      if (review.state !== "ready_for_wallet_review") throw new Error("Expected an eligible replacement.");
      // Another wallet hash appears before direct confirmation. Its sender and nonce are still unknown.
      test.activity.recordWalletTransaction(reserveFixtureSend(test.activity, test.reference.account),{reference:test.reference,
        transactionHash:parseHash32("0x"+"93".repeat(32)),receivedAt:test.deps.clock.now()});
      await expect(app.exchange.confirm({review,initiatedBy:"cli"},signal)).rejects.toThrow("no observed sender and nonce");
      expect(send).not.toHaveBeenCalled();
    } finally {await app.close(); await test.close();}
  });
  it.each(["matching", "conflicting"] as const)("reconciles a held hash recorded by another account with a %s nonce", async variant => {
    const test = await fixture();
    const ledger = test.database.transactionLedgerStore();
    const caller = test.reference.account;
    const other = {...caller, address:parseEvmAddress("0x" + "46".repeat(20))};
    const signal = new AbortController().signal;
    const walletRequest = vi.fn(async () => transactionAttempt(test.deps.clock,
      Promise.resolve({status:"hash_returned", transactionHash:test.hash})));
    const app = createFixtureReviewApplication({preparation:{...test.deps, transactions:test.transactions},
      receiptInvocationPorts:test.invocationPorts, nativeUnitAuthority:test.nativeUnitAuthority, codec:test.codec,
      signingCodec:createSigningCodec(), walletRequests:{hasPendingRequest:()=>false, startRequest:walletRequest}, ledger});
    const sql = new Database(test.path);
    const key = {account:caller, transactionHash:test.hash};
    const saved = () => ({
      row:sql.prepare("SELECT account_address,record_json,reconciliation_candidate FROM transaction_ledger WHERE chain_id=? AND transaction_hash=?")
        .get(caller.chainId, test.hash),
      callerRevision:ledger.revision(caller), otherRevision:ledger.revision(other),
    });
    try {
      const included = normalizeIncludedTransaction({...test.tx, from:other.address},
        {...test.receipt, from:other.address, logs:[]}, test.block, other.chainId);
      const read = vi.spyOn(test.transactions,"readTransaction").mockResolvedValue({status:"included", value:included});
      expect(await app.activity.inspect({...key,account:other},signal)).toMatchObject({status:"observed", recorded:true});
      const original = saved();
      const review = await app.exchange.start(test.input.request,signal);
      if (review.state !== "ready_for_wallet_review") throw new Error("Expected an eligible initial review");
      expect(await app.exchange.confirm({review,initiatedBy:"cli"},signal)).toMatchObject({
        kind:"wallet_result",outcome:{transactionHash:test.hash,recording:"failed",lookup:"not_started"}});
      const generation = ledger.readSendHold(caller);
      expect(generation).not.toBeNull();
      expect(saved()).toEqual(original);

      const fresh = normalizeRpcTransaction({...test.tx,from:other.address,nonce:variant === "matching" ? test.tx.nonce : "0x18",
        blockHash:null,blockNumber:null,transactionIndex:null},caller.chainId);
      read.mockResolvedValue({status:"pending",transaction:fresh});
      const events: string[] = [];
      const reconcileAccount = ReceiptActivity.prototype.reconcileAccount;
      vi.spyOn(ReceiptActivity.prototype,"reconcileAccount").mockImplementation(function (this: ReceiptActivity, account, abort, observe) {
        return reconcileAccount.call(this,account,abort,event=>{events.push(event.kind);observe(event);});
      });
      const next = await app.exchange.start(test.input.request,signal);
      if (variant === "matching") {
        expect(next.state).toBe("ready_for_wallet_review");
        expect(events).toEqual(["begin","complete"]);
      } else {
        expect(next).toMatchObject({state:"blocked",failure:{error:{code:"source_inconsistent"}}});
        expect(events).toEqual(["begin"]);
      }
      const expectedHold = variant === "matching" ? null : generation;
      expect(ledger.readSendHold(caller)).toBe(expectedHold);
      expect(await app.activity.inspect(key,signal)).toMatchObject({status:"unavailable",recorded:false,
        observation:"pending",failure:{error:{code:"source_inconsistent"}}});
      expect(ledger.readSendHold(caller)).toBe(expectedHold);
      expect(app.activity.get(key)).toBeNull();
      expect(app.activity.list({account:caller,cursor:null}).records).toEqual([]);
      expect(saved()).toEqual(original);
      expect(walletRequest).toHaveBeenCalledTimes(1);
    } finally {sql.close();await app.close();await test.close();}
  });

  it.each(["reorged", "included"] as const)("leaves another account's first reorg lookup unrecorded and admits the sender's %s lookup", async next => {
    const test = await fixture();
    const sender = test.reference.account;
    const other = {...sender, address: parseEvmAddress("0x" + "46".repeat(20))};
    const signal = new AbortController().signal;
    try {
      const included = normalizeIncludedTransaction(test.tx, test.receipt, test.block, sender.chainId);
      const reorg = {status: "reorged" as const, transaction: included.transaction,
        canonicalBlock: {...included.block, blockHash: parseHash32("0x" + "e9".repeat(32))}};
      const read = vi.spyOn(test.transactions, "readTransaction").mockResolvedValueOnce(reorg);
      expect(await test.activity.inspect(other, test.hash, signal)).toMatchObject({
        status: "unavailable", observation: "reorged", record: null, failure: {error: {code: "source_inconsistent"}},
      });
      expect(test.activity.currentRevision(other)).toBe("0");
      expect(test.activity.list(other).records).toEqual([]);
      expect(test.activity.get(sender, test.hash)).toBeNull();

      if (next === "reorged") read.mockResolvedValueOnce(reorg);
      const result = await test.activity.inspect(sender, test.hash, signal);
      expect(result).toMatchObject({status: "observed", record: {account: sender, origin: {kind: "user_lookup"},
        observedTransaction: next === "reorged" ? null : {sender: sender.address, nonce: "1"},
        inspection: {data: {status: next, nonce: "1"}}}});
      expect(test.activity.currentRevision(sender)).toBe("1");
      await test.reopen();
      expect(test.activity.get(sender, test.hash)).toEqual(result.record);
      expect(test.activity.list(sender).records).toEqual([result.record]);
      expect(test.activity.get(other, test.hash)).toBeNull();
    } finally { await test.close(); }
  });

  it("compares the sender and nonce of a subsequent observation with the stored reorg", async () => {
    const test = await fixture();
    const account = test.reference.account;
    const signal = new AbortController().signal;
    try {
      const included = normalizeIncludedTransaction(test.tx, test.receipt, test.block, account.chainId);
      const read = vi.spyOn(test.transactions, "readTransaction").mockResolvedValueOnce({status: "reorged", transaction: included.transaction,
        canonicalBlock: {...included.block, blockHash: parseHash32("0x" + "e9".repeat(32))}});
      const first = await test.activity.inspect(account, test.hash, signal);
      expect(first).toMatchObject({status: "observed", record: {observedTransaction: null, inspection: {
        data: {status: "reorged", actualSender: account.address, nonce: "1"}}}});
      await test.reopen();
      const revision = test.activity.currentRevision(account);
      const other = parseEvmAddress("0x" + "46".repeat(20));
      read.mockResolvedValueOnce({status: "pending", transaction: normalizeRpcTransaction({...test.tx, from:other,
        blockHash:null, blockNumber:null, transactionIndex:null}, account.chainId)});
      await expect(reconcile(test)).rejects.toSatisfy((error: unknown) => receiptActivityFailureCode(error) === "source_inconsistent");
      expect(test.activity.currentRevision(account)).toBe(revision);
      test.tx.nonce = "0x8";
      expect(await test.activity.inspect(account, test.hash, signal)).toMatchObject({
        status: "unavailable", observation: "included", failure: {error: {code: "source_inconsistent"}}, record: first.record,
      });
      expect(test.activity.currentRevision(account)).toBe(revision);
      expect(test.activity.list(account).records).toEqual([first.record]);
      test.tx.nonce = "0x1";
      expect(await test.activity.inspect(account, test.hash, signal)).toMatchObject({status: "observed",
        record: {observedTransaction: {sender: account.address, nonce: "1"}, inspection: {data: {status: "included", nonce: "1"}}}});
    } finally { await test.close(); }
  });

  it("checks a delayed pending observation against a reorg admitted during the same live hold", async () => {
    const test = await fixture();
    const account = test.reference.account;
    const signal = new AbortController().signal;
    let resume!: () => void, started!: () => void;
    const paused = new Promise<void>(resolve => {resume = resolve;});
    const reading = new Promise<void>(resolve => {started = resolve;});
    let delayed: Promise<unknown> | undefined;
    try {
      const reservation = reserveFixtureSend(test.activity, account);
      expect(() => test.activity.recordWalletTransaction(reservation,{
        reference:test.reference, transactionHash:test.hash, receivedAt:null,
      })).toThrow();
      test.activity.releaseWalletTransaction(reservation);
      const store = test.database.transactionLedgerStore();
      const generation = store.readSendHold(account);
      expect(generation).not.toBeNull();
      const pending = {...test.tx, blockHash:null, blockNumber:null, transactionIndex:null};
      const other = parseEvmAddress("0x" + "46".repeat(20));
      const included = normalizeIncludedTransaction(test.tx,test.receipt,test.block,account.chainId);
      const canonicalBlock = {...included.block,blockHash:parseHash32("0x"+"e9".repeat(32))};
      const reorg = {status:"reorged" as const,transaction:included.transaction,canonicalBlock};
      const read = vi.spyOn(test.transactions,"readTransaction")
        .mockImplementationOnce(async () => {
          started();
          await paused;
          return {status:"pending",transaction:normalizeRpcTransaction({...pending,from:other}, account.chainId)};
        }).mockResolvedValueOnce(reorg);
      const revision = test.activity.currentRevision(account);
      delayed = reconcile(test);
      await reading;
      await reconcile(test);
      expect(test.activity.get(account,test.hash)).toBeNull();
      resume();
      await expect(delayed).rejects.toSatisfy((error: unknown) => receiptActivityFailureCode(error) === "source_inconsistent");
      for (const change of [{transaction:{...included.transaction,nonce:parseUnsignedDecimal("8")}},
        {canonicalBlock:{...canonicalBlock,blockTimestamp:test.deps.clock.now()}}]) {
        read.mockResolvedValueOnce({...reorg,...change});
        await expect(reconcile(test)).rejects.toSatisfy((error: unknown) => receiptActivityFailureCode(error) === "source_inconsistent");
      }
      expect(test.activity.get(account,test.hash)).toBeNull();
      expect(test.activity.currentRevision(account)).toBe(revision);
      expect(store.readSendHold(account)).toBe(generation);
      read.mockResolvedValueOnce({status:"pending",transaction:normalizeRpcTransaction(pending,account.chainId)});
      expect(await reconcile(test)).toEqual([{status:"pending",transactionHash:test.hash,nonce:"1"}]);
      expect(test.activity.get(account,test.hash)?.origin.kind).toBe("wallet_recovered");
      expect(store.readSendHold(account)).toBeNull();
    } finally {
      resume();
      if (delayed) await Promise.allSettled([delayed]);
      await test.close();
    }
  });

  it("does not retain a reorg observation whose ledger write rolled back", async () => {
    const test = await fixture();
    const account = test.reference.account;
    const db = new Database(test.path);
    const signal = new AbortController().signal;
    try {
      const reservation = reserveFixtureSend(test.activity, account);
      expect(() => test.activity.recordWalletTransaction(reservation,{
        transactionHash:test.hash, reference:test.reference, receivedAt:null,
      })).toThrow();
      test.activity.releaseWalletTransaction(reservation);
      const store = test.database.transactionLedgerStore();
      const generation = store.readSendHold(account);
      expect(generation).not.toBeNull();
      const included = normalizeIncludedTransaction(test.tx,test.receipt,test.block,account.chainId);
      const read = vi.spyOn(test.transactions,"readTransaction").mockResolvedValueOnce({status:"reorged",transaction:included.transaction,
        canonicalBlock:{...included.block,blockHash:parseHash32("0x"+"e9".repeat(32))}});
      db.exec("CREATE TRIGGER reject_reorg BEFORE INSERT ON transaction_ledger BEGIN SELECT RAISE(ABORT,'fixture'); END");
      expect(await test.activity.inspect(account,test.hash,signal)).toMatchObject({
        status:"unavailable",record:null,failure:{error:{code:"runtime_state_unavailable"}},
      });
      expect(store.readSendHold(account)).toBe(generation);
      db.exec("DROP TRIGGER reject_reorg");
      const other = parseEvmAddress("0x"+"46".repeat(20));
      read.mockResolvedValueOnce({status:"pending",transaction:normalizeRpcTransaction({...test.tx, from:other,
        blockHash:null, blockNumber:null, transactionIndex:null},account.chainId)});
      expect(await reconcile(test)).toEqual([]);
      expect(store.readSendHold(account)).toBeNull();
      expect(test.activity.get(account,test.hash)).toBeNull();
    } finally { db.close(); await test.close(); }
  });

  it("preserves a successor hold when an in-flight lookup of the same hash returns", async () => {
    const test = await fixture();
    const account = test.reference.account;
    const store = test.database.transactionLedgerStore();
    const hold = () => {
      const reservation = reserveFixtureSend(test.activity,account);
      expect(() => test.activity.recordWalletTransaction(reservation,{
        reference:test.reference,transactionHash:test.hash,receivedAt:null,
      })).toThrow();
      test.activity.releaseWalletTransaction(reservation);
      const generation = store.readSendHold(account);
      expect(generation).not.toBeNull();
      return generation;
    };
    let resume!: () => void, started!: () => void;
    const paused = new Promise<void>(resolve => {resume = resolve;});
    const reading = new Promise<void>(resolve => {started = resolve;});
    let delayed: Promise<unknown> | undefined;
    try {
      const first = hold();
      const other = parseEvmAddress("0x"+"46".repeat(20));
      const foreign = {status:"pending" as const,transaction:normalizeRpcTransaction({...test.tx, from:other,
        blockHash:null,blockNumber:null,transactionIndex:null},account.chainId)};
      vi.spyOn(test.transactions,"readTransaction").mockImplementationOnce(async () => {started(); await paused; return foreign;})
        .mockResolvedValueOnce(foreign);
      delayed = reconcile(test);
      await reading;
      expect(await reconcile(test)).toEqual([]);
      expect(store.readSendHold(account)).toBeNull();
      const second = hold();
      expect(second).not.toBe(first);
      resume();
      await delayed;
      expect(store.readSendHold(account)).toBe(second);
      expect(test.activity.sendHold(account)).toBe("known_hash");
      expect(test.activity.get(account,test.hash)).toBeNull();
    } finally {
      resume();
      if (delayed) await Promise.allSettled([delayed]);
      await test.close();
    }
  });

  it("recovers a held hash only when its pending nonce agrees with the displaced transaction", async () => {
    const test = await fixture();
    const account = test.reference.account;
    const signal = new AbortController().signal;
    try {
      const reservation = reserveFixtureSend(test.activity, account);
      expect(() => test.activity.recordWalletTransaction(reservation, {
        transactionHash: test.hash, reference: test.reference, receivedAt: null,
      })).toThrow();
      test.activity.releaseWalletTransaction(reservation);
      const store = test.database.transactionLedgerStore();
      const generation = store.readSendHold(account);
      expect(generation).not.toBeNull();
      const included = normalizeIncludedTransaction(test.tx, test.receipt, test.block, account.chainId);
      const read = vi.spyOn(test.transactions, "readTransaction").mockResolvedValue({status: "reorged", transaction: included.transaction,
        canonicalBlock: {...included.block, blockHash: parseHash32("0x" + "e9".repeat(32))}});
      await reconcile(test);
      expect(test.activity.get(account, test.hash)).toBeNull();
      const prior = await test.activity.inspect(account, test.hash, signal);
      expect(prior).toMatchObject({status: "observed",
        record: {origin: {kind: "user_lookup"}, observedTransaction: null, inspection: {data: {status: "reorged", nonce: "1"}}}});
      expect(store.readSendHold(account)).toBe(generation);
      expect(test.activity.sendHold(account)).toBe("known_hash");
      const revision = test.activity.currentRevision(account);
      const pending = {...test.tx, blockHash: null, blockNumber: null, transactionIndex: null};
      read.mockResolvedValue({status: "pending", transaction: normalizeRpcTransaction({...pending, nonce: "0x8"}, account.chainId)});
      const events: TransactionDependencyEvent[] = [];
      await expect(test.activity.reconcileAccount(account, signal, event => events.push(event)))
        .rejects.toSatisfy((error: unknown) => receiptActivityFailureCode(error) === "source_inconsistent");
      expect(events.map(event => event.kind)).toEqual(["begin"]);
      expect(test.activity.get(account, test.hash)).toEqual(prior.record);
      expect(test.activity.currentRevision(account)).toBe(revision);
      expect(store.readSendHold(account)).toBe(generation);
      read.mockResolvedValue({status: "pending", transaction: normalizeRpcTransaction(pending, account.chainId)});
      expect(await reconcile(test)).toEqual([{status: "pending", transactionHash: test.hash, nonce: "1"}]);
      expect(store.readSendHold(account)).toBeNull();
      await test.reopen();
      const recovered = test.activity.get(account, test.hash);
      expect(recovered).toMatchObject({origin: {kind: "wallet_recovered"}, observedTransaction: {sender: account.address, nonce: "1"},
        inspection: {data: {status: "reorged", nonce: "1"}}});
      const db = new Database(test.path);
      try {
        db.prepare("UPDATE transaction_ledger SET record_json = ? WHERE transaction_hash = ?").run(
          canonicalJsonStringify(captureCanonicalJson({...recovered, observedTransaction: {sender: account.address, nonce: "8"}})), test.hash);
        expect(() => test.activity.get(account, test.hash)).toThrowError(expect.toSatisfy(
          (error: unknown) => getRuntimeOperationFailure(error)?.error.code === "runtime_state_unavailable"));
      } finally { db.close(); }
    } finally { await test.close(); }
  });

  it("preserves a wallet hash's owner and the independent receipt of a different sender", async () => {
    const test = await fixture();
    const owner = test.reference.account;
    const actual = {...owner,address:parseEvmAddress("0x" + "46".repeat(20))};
    const signal = new AbortController().signal;
    try {
      test.receive();
      const hashOnly = test.activity.get(owner,test.hash);
      const included = normalizeIncludedTransaction({...test.tx,from:actual.address},
        {...test.receipt,from:actual.address,logs:[]},test.block,owner.chainId);
      vi.spyOn(test.transactions,"readTransaction").mockResolvedValue({status:"included",value:included});
      expect(await test.activity.inspect(actual,test.hash,signal)).toMatchObject({
        status:"unavailable",record:null,failure:{error:{code:"state_conflict"}}});
      expect(test.activity.get(owner,test.hash)).toEqual(hashOnly);
      expect(await test.activity.inspect(owner,test.hash,signal)).toMatchObject({status:"observed",record:{
        account:owner,origin:{kind:"wallet"},observedTransaction:{sender:actual.address},
        inspection:{data:{status:"included",requestComparison:"mismatched"}}}});
      expect(test.activity.get(actual,test.hash)).toBeNull();
    } finally {await test.close();}
  });

  it("reads stored Ethereum activity without an Ethereum reader and preserves a hash's original account", async () => {
    const test = await fixture();
    const ethereum = evmChainIdSchema.parse("eip155:1");
    const database = test.database;
    database.configuredChainStore().insertConfiguredChainIfAbsent(ethereum);
    const app = createFixtureReviewApplication({preparation: test.deps, signingCodec: createSigningCodec(), walletRequests: {hasPendingRequest: () => false, startRequest: async () => {throw new Error("Stored reads cannot send.");}},
      codec: test.codec, nativeUnitAuthority: test.nativeUnitAuthority,
      receiptInvocationPorts: test.invocationPorts, ledger: database.transactionLedgerStore()});
    try {
      test.receive();
      const original = database.transactionLedgerStore().read(test.reference.account, test.hash)!;
      const account = {...original.account, chainId: ethereum};
      const other = {...account, address: parseEvmAddress("0x" + "ab".repeat(20))};
      const record = {...original, account, origin: {kind: "user_lookup" as const}};
      database.transactionLedgerStore().write(record);
      const activityRecord = {...record,requestComparison:"unavailable"};
      expect(app.activity.get({account, transactionHash: test.hash})).toEqual(activityRecord);
      expect(app.activity.list({account, cursor: null}).records).toEqual([activityRecord]);
      expect(app.activity.get({account: other, transactionHash: test.hash})).toBeNull();
      expect(() => database.transactionLedgerStore().write({...record, account: other})).toThrow();
      expect(app.activity.get({account, transactionHash: test.hash})).toEqual(activityRecord);
      await expect(app.activity.inspect({account, transactionHash: test.hash}, new AbortController().signal)).rejects.toThrow();
    } finally { await app.close(); await test.close(); }
  });
  it("retains a known receipt when subsequent token metadata is unavailable", async () => {
    const test = await fixture();
    try {
      test.receive();
      vi.spyOn(test.deps.reads, "readTokenDecimals").mockRejectedValue(new Error("Token metadata unavailable."));
      const result = await test.activity.inspect(test.reference.account, test.hash, new AbortController().signal);
      expect(result.status).toBe("unavailable");
      expect(result.record?.inspection?.data).toMatchObject({ status: "included", execution: "success",
        effectComparison: "unavailable", metadataComplete: false, fees: { amount: { raw: "105000" } } });
      expect(test.activity.get(test.reference.account, test.hash)).toEqual(result.record);
    } finally { await test.close(); }
  });

  it("bounds a user-started poll and retains the observed nonce when the hash later disappears", async () => {
    const test = await fixture();
    try {
      test.receive();
      const pending = normalizeRpcTransaction({ ...test.tx, blockHash: null, blockNumber: null, transactionIndex: null }, test.reference.account.chainId);
      const read = vi.spyOn(test.transactions, "readTransaction").mockResolvedValue({ status: "pending", transaction: pending });
      vi.useFakeTimers();
      const query = test.activity.inspect(test.reference.account, test.hash, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(90_001);
      const result = await query;
      expect(result.status).toBe("unavailable");
      expect(result.record?.inspection?.data.status).toBe("pending");
      expect(result.record?.observedTransaction).toEqual({ sender: test.reference.account.address, nonce: "1" });
      const count = read.mock.calls.length;
      await vi.advanceTimersByTimeAsync(90_000);
      expect(read).toHaveBeenCalledTimes(count);
      vi.useRealTimers();
      read.mockResolvedValue({ status: "not_found" });
      vi.spyOn(test.transactions, "nonce").mockResolvedValue({ confirmed: "2", pending: "2" });
      expect((await reconcile(test))).toEqual([]);
      const stored = test.activity.get(test.reference.account, test.hash)!;
      expect(stored.inspection?.data.status).toBe("not_found");
      expect(stored.observedTransaction).toEqual({ sender: test.reference.account.address, nonce: "1" });
    } finally { vi.useRealTimers(); await test.close(); }
  });

  it("withholds an oversized SQL record before transfer while a removed projection bound transfers it", async () => {
    const test = await fixture();
    const raw = new Database(test.path);
    try {
      test.receive();
      const original = Database.prototype.prepare;
      let query = "";
      const spy = vi.spyOn(Database.prototype, "prepare").mockImplementation(function(this: Database.Database, sql: string) {
        if (sql.includes("FROM transaction_ledger WHERE chain_id = ? AND transaction_hash = ?")) query = sql;
        return original.call(this, sql);
      });
      try { test.activity.get(test.reference.account, test.hash); } finally { spy.mockRestore(); }
      expect(query).not.toBe("");
      const row = raw.prepare("SELECT record_json FROM transaction_ledger").get() as { record_json: string };
      const oversized = row.record_json + " ".repeat(1_048_576);
      raw.pragma("ignore_check_constraints = ON");
      raw.prepare("UPDATE transaction_ledger SET record_json=?").run(oversized);
      const {chainId, address} = test.reference.account;
      const args = [chainId, test.hash, address];
      const guarded = raw.prepare(query).get(...args) as { recordJson: unknown; recordJsonByteLength: number };
      expect(guarded.recordJson).toBeNull();
      expect(guarded.recordJsonByteLength).toBe(Buffer.byteLength(oversized));
      const unbounded = query.replace("AND octet_length(record_json) <= 65535 ", "");
      expect(unbounded).not.toBe(query);
      const transferred = raw.prepare(unbounded).get(...args) as { recordJson: Buffer };
      expect(transferred.recordJson.byteLength).toBe(Buffer.byteLength(oversized));
      expect(() => test.activity.get(test.reference.account, test.hash)).toThrow();
    } finally { raw.close(); await test.close(); }
  });
  for (const kind of ["swap", "erc20_approval", "permit2_approval"] as const) it(`records and verifies an actual ${kind} after the temporary request has ended`, async () => {
    const test = await fixture(kind);
    try {
      test.receive();
      expect(test.activity.get(test.reference.account, test.hash)?.inspection).toBeNull();
      await test.activity.inspectWalletTransaction({ transactionHash: test.hash, reference: test.reference, receivedAt: test.deps.clock.now() }, new AbortController().signal);
      const record = test.activity.get(test.reference.account, test.hash)!;
      expect(record.inspection?.data).toMatchObject({ status: "included", execution: "success", requestComparison: "matched", effectComparison: "matched",
        fees: { amount: { raw: "105000", decimals: { status: "available", value: "18" } } } });
      const encoded = JSON.stringify(record);
      expect(encoded).not.toContain(test.original.privateRequest.data);
      expect(encoded).not.toContain('"review":');
      await test.reopen();
      expect(test.activity.get(test.reference.account, test.hash)).toEqual(record);
      expect((await reconcile(test))).toEqual([]);
    } finally { await test.close(); }
  });

  for (const change of ["request", "effects"] as const) it(`preserves the original reference while independent ${change} evidence differs`, async () => {
    const test = await fixture();
    try {
      test.receive();
      if (change === "request") test.tx.nonce = "0x2";
      else (test.receipt.logs[1] as { data: string }).data = `0x${18n.toString(16).padStart(64, "0")}`;
      const result = await test.activity.inspect(test.reference.account, test.hash, new AbortController().signal);
      expect(result.record?.inspection?.data).toMatchObject({ status: "included", execution: "success",
        requestComparison: change === "request" ? "mismatched" : "matched",
        effectComparison: change === "request" ? "unavailable" : "mismatched" });
      expect(result.record?.origin).toEqual({ kind: "wallet", reference: test.reference, walletHashReceivedAt:test.deps.clock.now() });
      expect(test.activity.list(test.reference.account).records).toHaveLength(1);
    } finally { await test.close(); }
  });

  it("retains the previous valid ledger row when a conflicting reference is refused", async () => {
    const test = await fixture();
    try {
      test.receive();
      const before = test.activity.get(test.reference.account, test.hash)!;
      const reservation = reserveFixtureSend(test.activity, test.reference.account);
      expect(() => test.activity.recordWalletTransaction(reservation, { transactionHash: test.hash, receivedAt: test.deps.clock.now(),
        reference: { ...test.reference, walletRequestCommitment: parseHash32(`0x${"cd".repeat(32)}`) } })).toThrow();
      test.activity.releaseWalletTransaction(reservation);
      expect(test.activity.get(test.reference.account, test.hash)).toEqual(before);
      const raw = new Database(test.path, { readonly: true });
      try {
        const row = raw.prepare("SELECT record_json FROM transaction_ledger").get() as { record_json: string };
        expect(row.record_json).not.toContain(test.original.privateRequest.data);
      } finally { raw.close(); }
    } finally { await test.close(); }
  });
});
