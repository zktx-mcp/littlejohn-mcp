import {transactionAttempt} from "../wallet/transaction-attempt-fixture.js";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import Database from "better-sqlite3";
import {describe, expect, it, vi} from "vitest";
import {ExchangeCoordinator} from "../../src/review/coordinator.js";
import {createRequestReviewMaterialStore} from "../../src/runtime/request-review-material.js";
import {parseHash32, parseUnsignedDecimal} from "../../src/core/index.js";
import {ethereumMainnetId} from "../../src/registry/client.js";
import {parseEvmAddress} from "../../src/evm/identities.js";
import {uniswapV4ContractAddresses} from "../../src/protocols/uniswap-v4/client.js";
import type {WalletRequestPort, WalletTransactionResponse} from "../../src/wallet/request-contract.js";
import {normalizeIncludedTransaction, normalizeRpcTransaction} from "../../src/chain/normalization.js";
import {createReceiptFixture, reserveFixtureSend} from "./fixture.js";

type Fixture = Awaited<ReturnType<typeof createReceiptFixture>>;
const signal = new AbortController().signal;
const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));
const refuseHash = (raw: Database.Database) => raw.exec(
  "CREATE TRIGGER refuse_hash BEFORE INSERT ON transaction_ledger BEGIN SELECT RAISE(ABORT, 'local ledger fault'); END",
);
const removeFault = (raw: Database.Database) => raw.exec("DROP TRIGGER refuse_hash");

function setup(test: Fixture, wallet: WalletRequestPort) {
  const store = createRequestReviewMaterialStore(test.deps.clock);
  const materials = {...store, publish: vi.fn(store.publish), prepareConsumption: vi.fn(store.prepareConsumption)};
  const exchange = new ExchangeCoordinator({preparation: {...test.deps, transactions: test.transactions}, materials,
    receipts: test.activity, wallet});
  const start = () => exchange.start(test.input.request, signal);
  const ready = async () => {
    const review = await start();
    if (review.state !== "ready_for_wallet_review") throw new Error(JSON.stringify(review));
    return review;
  };
  const prepare = async () => exchange.prepareConfirm({review: await ready(), initiatedBy: "cli"}, signal);
  return {exchange, materials, start, ready, prepare};
}
function immediateWallet(test: Fixture, first: WalletTransactionResponse) {
  const send = vi.fn(async () => {
    const response = Promise.resolve(first);
    return transactionAttempt(test.deps.clock, response);
  });
  return {hasPendingRequest: () => false, startRequest: send};
}

function pauseQuote(test: Fixture) {
  let enter!: () => void, resume!: () => void;
  const entered = new Promise<void>(resolve => {enter = resolve;});
  const wait = new Promise<void>(resolve => {resume = resolve;});
  const original = test.readsCall.getMockImplementation()!;
  test.readsCall.mockImplementation(async (...args) => {
    if (args[2].to === uniswapV4ContractAddresses.quoter) {enter(); await wait;}
    return original(...args);
  });
  return {entered, resume};
}

describe("account-scoped wallet send hold", () => {
  for (const barrier of ["publish", "grant", "dispatch"] as const) {
    it.each(["failed hash write", "wallet rejection"] as const)(`checks ${barrier} after a concurrent %s`, async outcome => {
      const test = await createReceiptFixture();
      const raw = new Database(test.path);
      const failed = outcome === "failed hash write";
      const wallet = immediateWallet(test, failed ? {status:"hash_returned", transactionHash:test.hash} : {status:"wallet_rejected"});
      const {exchange, materials, start, ready, prepare} = setup(test,wallet);
      let resume: (() => void) | undefined;
      try {
        const first = await prepare();
        const review = barrier === "publish" ? undefined : await ready();
        const prepared = barrier === "dispatch" ? await exchange.prepareConfirm({review:review!, initiatedBy:"cli"},signal) : undefined;
        const latch = pauseQuote(test);
        resume = latch.resume;
        materials.publish.mockClear();
        materials.prepareConsumption.mockClear();
        const reserve = vi.spyOn(test.activity, "reserveWalletTransaction");
        const publishing = barrier === "publish" ? start() : undefined;
        const authorizing = barrier === "grant" ? exchange.prepareConfirm({review:review!,initiatedBy:"cli"},signal) : undefined;
        const pending = publishing ?? authorizing;
        if (pending) await Promise.race([latch.entered, pending.then(() => {throw new Error("Request did not reach quote read");})]);
        if (failed) refuseHash(raw);
        const result = await first.execute();
        if (failed) {
          expect(result).toMatchObject({kind:"wallet_result",outcome:{transactionHash:test.hash,recording:"failed",lookup:"not_started"}});
          removeFault(raw);
        } else expect(result).toMatchObject({outcome:{status:"wallet_rejected"}});
        await nextTurn();
        expect(test.activity.currentRevision(test.reference.account)).toBe("0");
        expect(wallet.startRequest).toHaveBeenCalledTimes(1);
        latch.resume();
        if (publishing) {
          const value = await publishing;
          expect(value.state).toBe(failed ? "blocked" : "ready_for_wallet_review");
          expect(materials.publish).toHaveBeenCalledTimes(failed ? 0 : 1);
          if (value.state === "blocked") {
            expect(value.failure.error.code).toBe("exchange_transaction_unobserved");
            expect(exchange.get(value.operationId)).toBeNull();
          }
        } else if (authorizing) {
          const granted = await authorizing;
          if (failed) expect(granted.result).toMatchObject({kind:"review",review:{failure:{error:{code:"exchange_transaction_unobserved"}}}});
          else expect(granted.result).toBeUndefined();
          expect(materials.prepareConsumption).toHaveBeenCalledTimes(failed ? 0 : 1);
          expect(reserve).toHaveBeenCalledTimes(failed ? 0 : 1);
          granted.discard();
        } else {
          expect(await prepared!.execute()).toMatchObject({outcome:{status:failed ? "not_sent" : "wallet_rejected"}});
          expect(wallet.startRequest).toHaveBeenCalledTimes(failed ? 1 : 2);
          expect(exchange.get(review!.observation.data.operationId)).toBeNull();
        }
        if (failed) expect(test.database.transactionLedgerStore().readSendHold(test.reference.account)).not.toBeNull();
      } finally {resume?.(); raw.close(); await exchange.close(); await test.close();}
    });
  }

  it("retains a failed late hash across two owners with an empty ledger, including for replacements", async () => {
    const test = await createReceiptFixture();
    const raw = new Database(test.path);
    let final!: (value: WalletTransactionResponse) => void;
    const settlement = new Promise<WalletTransactionResponse>(resolve => { final = resolve; });
    const request = vi.fn(async () => transactionAttempt(test.deps.clock, Promise.resolve({status:"delivery_unknown",reason:"request_expired"}), settlement));
    const wallet = {hasPendingRequest:()=>false,startRequest:request};
    let current = setup(test,wallet);
    const chainRead = vi.spyOn(test.transactions,"readTransaction");
    try {
      const handoff = await current.prepare();
      expect(await handoff.execute()).toMatchObject({outcome:{status:"delivery_unknown"}});
      refuseHash(raw);
      const drain = current.exchange.close();
      final({status:"hash_returned",transactionHash:test.hash});
      await drain;
      removeFault(raw);
      const generation = test.database.transactionLedgerStore().readSendHold(test.reference.account);
      expect(generation).not.toBeNull();
      expect(chainRead).not.toHaveBeenCalled();
      for (let restart = 0; restart < 2; restart++) {
        await test.reopen();
        current = setup(test,wallet);
        const ledger = test.database.transactionLedgerStore();
        expect(ledger.readSendHold(test.reference.account)).toBe(generation);
        expect(ledger.readSendHold({...test.reference.account,chainId:ethereumMainnetId})).toBeNull();
        expect(ledger.readSendHold({...test.reference.account,address:parseEvmAddress("0x"+"cd".repeat(20))})).toBeNull();
        expect(ledger.list(test.reference.account,null,1)).toEqual([]);
        const replacement = {kind:"replace_fees" as const,account:test.input.request.account,transactionHash:test.hash,fees:test.input.request.fees};
        for (const command of [test.input.request,replacement]) {
          expect(await current.exchange.start(command,signal)).toMatchObject({state:"blocked",failure:{error:{code:"exchange_send_on_hold"}}});
        }
        expect(chainRead).not.toHaveBeenCalled();
        if (restart === 1) {
          const unrelated = parseHash32("0x"+"a7".repeat(32));
          const included = normalizeIncludedTransaction({...test.tx,hash:unrelated},
            {...test.receipt,transactionHash:unrelated,logs:test.receipt.logs.map(log => ({...log,transactionHash:unrelated}))},
            {...test.block,transactions:[unrelated]},test.reference.account.chainId);
          chainRead.mockResolvedValue({status:"included",value:included});
          vi.spyOn(test.transactions,"nonce").mockResolvedValue({confirmed:"2",pending:"2"});
          expect((await test.activity.inspect(test.reference.account,unrelated,signal)).status).toBe("observed");
          expect(await current.start()).toMatchObject({state:"blocked",failure:{error:{code:"exchange_send_on_hold"}}});
          expect(ledger.readSendHold(test.reference.account)).toBe(generation);
          expect(chainRead).toHaveBeenCalledOnce();
        }
        await current.exchange.close();
      }
      expect(request).toHaveBeenCalledOnce();
    } finally {final({status:"delivery_unknown",reason:"shutdown"}); raw.close(); await current.exchange.close(); await test.close();}
  });

  it.each(["before_wallet", "hash_rollback"] as const)("holds the account after abrupt process exit at %s", async point => {
    const test = await createReceiptFixture();
    const account = test.reference.account;
    const wallet = immediateWallet(test, {status:"wallet_rejected"});
    try {
      await test.activity.close();
      test.database.close();
      const record = {account,transactionHash:test.hash,receivedAt:test.deps.clock.now(),
        origin:{kind:"wallet",reference:test.reference,walletHashReceivedAt:test.deps.clock.now()},observedTransaction:null,inspection:null,finalityUpdate:null};
      const child = spawnSync(process.execPath,[fileURLToPath(new URL("./send-hold-crash.mjs",import.meta.url))], {
        input:JSON.stringify({path:test.path,point,record}), encoding:"utf8",
      });
      expect(child.error).toBeUndefined();
      if (process.platform === "win32") expect(child.status,child.stderr).not.toBe(0);
      else expect(child.signal,child.stderr).toBe("SIGKILL");
      expect(child.stdout).toMatch(/^[A-Za-z0-9_-]+$/u);
      await test.reopen();
      const ledger = test.database.transactionLedgerStore();
      expect(ledger.readSendHold(account)).toEqual(child.stdout);
      expect(ledger.revision(account)).toBe("0");
      expect(ledger.read(account,test.hash)).toBeNull();
      const successor = setup(test,wallet);
      try {
        expect(await successor.start()).toMatchObject({state:"blocked",failure:{error:{code:"exchange_send_on_hold"}}});
        expect(wallet.startRequest).not.toHaveBeenCalled();
      } finally {await successor.exchange.close();}
    } finally {await test.close();}
  });

  it("refuses an uncommitted hold before dispatch, and a failed release rolls back the ledger", async () => {
    const test = await createReceiptFixture();
    const raw = new Database(test.path);
    const wallet = immediateWallet(test, {status:"hash_returned",transactionHash:test.hash});
    const current = setup(test,wallet);
    try {
      raw.exec("CREATE TRIGGER refuse_hold BEFORE INSERT ON account_send_hold BEGIN SELECT RAISE(ABORT,'hold not saved'); END");
      expect(await (await current.prepare()).execute()).toMatchObject({outcome:{status:"not_sent"}});
      expect(wallet.startRequest).not.toHaveBeenCalled();
      raw.exec("DROP TRIGGER refuse_hold");
      raw.exec("CREATE TRIGGER refuse_release BEFORE DELETE ON account_send_hold BEGIN SELECT RAISE(ABORT,'release not saved'); END");
      expect(await (await current.prepare()).execute()).toMatchObject({outcome:{status:"hash_returned",recording:"failed"}});
      expect(test.activity.currentRevision(test.reference.account)).toBe("0");
      expect(test.activity.get(test.reference.account,test.hash)).toBeNull();
      expect(test.database.transactionLedgerStore().readSendHold(test.reference.account)).not.toBeNull();
      expect(wallet.startRequest).toHaveBeenCalledOnce();
    } finally {raw.close(); await current.exchange.close(); await test.close();}
  });

  it("keeps a corrupt generation closed and isolates valid account and chain keys", async () => {
    const test = await createReceiptFixture();
    const raw = new Database(test.path);
    const ledger = test.database.transactionLedgerStore();
    const account = test.reference.account;
    const wallet = immediateWallet(test, {status:"wallet_rejected"});
    const current = setup(test,wallet);
    try {
      ledger.acquireSendHold(account,"0");
      test.database.configuredChainStore().insertConfiguredChainIfAbsent(ethereumMainnetId);
      for (const other of [{...account,chainId:ethereumMainnetId},{...account,address:parseEvmAddress("0x"+"cd".repeat(20))}]) {
        const generation = ledger.acquireSendHold(other,"0");
        ledger.releaseSendHold(other,generation);
      }
      raw.pragma("ignore_check_constraints = ON");
      raw.prepare("UPDATE account_send_hold SET generation = 'invalid'").run();
      expect(await current.start()).toMatchObject({state:"blocked",failure:{error:{code:"runtime_state_unavailable"}}});
      expect(wallet.startRequest).not.toHaveBeenCalled();
    } finally {raw.close(); await current.exchange.close(); await test.close();}
  });

  it.each([true,false])("requires originating SDK evidence to resolve a hashless settlement (observed: %s)", async sdkEvidence => {
    const test = await createReceiptFixture();
    const unknown = Promise.resolve({status:"delivery_unknown" as const,reason:"sdk_error" as const});
    const current = setup(test,{hasPendingRequest:()=>false,startRequest:async()=>({
      response:unknown,settlement:unknown,firstHash:Promise.resolve(null),
      originalOutcomes:()=>sdkEvidence ? {response:"delivery_unknown",settlement:"delivery_unknown"} : {response:null,settlement:null},
    })});
    try {
      expect(await (await current.prepare()).execute()).toMatchObject({outcome:{status:"delivery_unknown"}});
      await current.exchange.close();
      const persisted = test.database.transactionLedgerStore().readSendHold(test.reference.account);
      if (sdkEvidence) expect(persisted).toBeNull(); else expect(persisted).not.toBeNull();
    } finally {await current.exchange.close(); await test.close();}
  });

  it("releases only the live correlated hold when the actual hash belongs to another sender", async () => {
    const test = await createReceiptFixture();
    const raw = new Database(test.path);
    const wallet = immediateWallet(test, {status:"hash_returned",transactionHash:test.hash});
    const current = setup(test,wallet);
    const account = test.reference.account;
    try {
      refuseHash(raw);
      expect(await (await current.prepare()).execute()).toMatchObject({outcome:{recording:"failed"}});
      removeFault(raw);
      const pending = normalizeRpcTransaction({...test.tx,from:parseEvmAddress("0x"+"31".repeat(20)),
        blockHash:null,blockNumber:null,transactionIndex:null},account.chainId);
      vi.spyOn(test.transactions,"readTransaction").mockResolvedValue({status:"pending",transaction:pending});
      const observation = await test.activity.inspect(account,test.hash,signal);
      expect(observation).toMatchObject({status:"unavailable",failure:{error:{code:"source_inconsistent"}}});
      expect(test.activity.get(account,test.hash)).toBeNull();
      expect(test.database.transactionLedgerStore().readSendHold(account)).toBeNull();
      expect((await current.start()).state).toBe("ready_for_wallet_review");
      expect(wallet.startRequest).toHaveBeenCalledOnce();
    } finally {raw.close(); await current.exchange.close(); await test.close();}
  });

  for (const change of ["sender", "nonce"] as const) {
    it.each(["inspect", "reconcile"] as const)("retains the correlated hold on conflicting " + change + " during %s", async entry => {
      const test = await createReceiptFixture();
      const {account} = test.reference;
      const wallet = immediateWallet(test,{status:"wallet_rejected"});
      const current = setup(test,wallet);
      const sql = new Database(test.path);
      const ledger = test.database.transactionLedgerStore();
      const snapshot = () => ({
        row:sql.prepare("SELECT record_json,reconciliation_candidate FROM transaction_ledger").get(),
        revision:ledger.revision(account),generation:ledger.readSendHold(account),
      });
      try {
        expect((await test.activity.inspect(account,test.hash,signal)).status).toBe("observed");
        const hold = reserveFixtureSend(test.activity,account);
        expect(() => test.activity.recordWalletTransaction(hold,{reference:test.reference,transactionHash:test.hash,receivedAt:null})).toThrow();
        test.activity.releaseWalletTransaction(hold);
        const original = snapshot();
        expect(original.generation).not.toBeNull();
        const transaction = normalizeRpcTransaction({...test.tx,blockNumber:null,blockHash:null,transactionIndex:null,
          ...(change === "sender" ? {from:"0x"+"31".repeat(20)} : {nonce:"0x17"})}, account.chainId);
        vi.spyOn(test.transactions,"readTransaction").mockResolvedValue({status:"pending",transaction});
        if (entry === "inspect") {
          expect(await test.activity.inspect(account,test.hash,signal)).toMatchObject({status:"unavailable",observation:"pending",
            failure:{error:{code:"source_inconsistent"}}});
        } else {
          const reconcile = test.activity.reconcileAccount.bind(test.activity);
          const events: string[] = [];
          vi.spyOn(test.activity,"reconcileAccount").mockImplementation((who,abort,observe) =>
            reconcile(who,abort,event => {events.push(event.kind);observe(event);}));
          expect(await current.start()).toMatchObject({state:"blocked",failure:{error:{code:"source_inconsistent"}}});
          expect(events).toEqual(["begin"]);
          expect(current.materials.publish).not.toHaveBeenCalled();
          expect(current.materials.prepareConsumption).not.toHaveBeenCalled();
          expect(wallet.startRequest).not.toHaveBeenCalled();
        }
        expect(snapshot()).toEqual(original);
        expect(test.activity.sendHold(account)).toBe("known_hash");
      } finally {sql.close();await current.exchange.close();await test.close();}
    });
  }

  it("hands a correlated, independently observed hash to SQLite before releasing its exact hold", async () => {
    const test = await createReceiptFixture();
    const raw = new Database(test.path);
    const account = test.reference.account;
    const wallet = immediateWallet(test, {status:"hash_returned",transactionHash:test.hash});
    const current = setup(test,wallet);
    try {
      refuseHash(raw);
      expect(await (await current.prepare()).execute()).toMatchObject({outcome:{recording:"failed"}});
      const ledger = test.database.transactionLedgerStore();
      const generation = ledger.readSendHold(account)!;
      const original = test.transactions.readTransaction;
      const otherHash = parseHash32("0x"+"54".repeat(32));
      const pending = normalizeRpcTransaction({...test.tx, blockHash:null,blockNumber:null,transactionIndex:null},account.chainId);
      const read = vi.spyOn(test.transactions,"readTransaction").mockResolvedValue({status:"not_found"});
      expect(await current.start()).toMatchObject({state:"blocked",failure:{error:{code:"exchange_transaction_unobserved"}}});
      read.mockResolvedValue({status:"pending",transaction:pending});
      expect((await current.start()).state).toBe("blocked");
      expect(ledger.readSendHold(account)).toBe(generation);
      expect(ledger.read(account,test.hash)).toBeNull();
      removeFault(raw);
      expect(await current.start()).toMatchObject({state:"blocked", failure:{error:{code:"state_conflict"}}}); // still pending
      expect(ledger.readSendHold(account)).toBeNull();
      expect(ledger.read(account,test.hash)).toMatchObject({origin:{kind:"wallet_recovered",walletHashReceivedAt:test.deps.clock.now(),recoveredAt:test.deps.clock.now()},observedTransaction:{sender:account.address,nonce:"1"}});
      expect(await current.exchange.start({kind:"replace_fees",account:test.input.request.account,transactionHash:test.hash,
        fees:{...test.input.request.fees,maxFeePerGas:parseUnsignedDecimal("11"),maxPriorityFeePerGas:parseUnsignedDecimal("2")}},signal)).toMatchObject({state:"ready_for_wallet_review"});
      read.mockImplementation(original);
      expect((await current.start()).state).toBe("ready_for_wallet_review");
      const next = ledger.acquireSendHold(account,ledger.revision(account));
      expect(next).not.toBe(generation);
      expect(() => ledger.releaseSendHold(account,generation)).toThrow();
      expect(ledger.readSendHold(account)).toBe(next);
      // A different inspected hash cannot clear a generation whose evidence was lost.
      const other = normalizeIncludedTransaction({...test.tx,hash:otherHash},
        {...test.receipt,transactionHash:otherHash,logs:test.receipt.logs.map(log=>({...log,transactionHash:otherHash}))},
        {...test.block,transactions:[otherHash]},account.chainId);
      read.mockResolvedValue({status:"included",value:other});
      expect((await test.activity.inspect(account,otherHash,signal)).status).toBe("observed");
      expect(ledger.readSendHold(account)).toBe(next);
    } finally {raw.close(); await current.exchange.close(); await test.close();}
  });
});
