import {describe, expect, it, vi} from "vitest";
import {resolveConfiguredCanonicalBlock} from "../../src/chain/canonical-block.js";
import {createSigningCodec} from "../../src/chain/evm-standard.js";
import type {RpcRequester} from "../../src/chain/rpc.js";
import {createTransactionChainReadPort} from "../../src/chain/transaction-reads.js";
import {parseHash32, parseUnsignedDecimal} from "../../src/core/index.js";
import {dynamicFeeRequestCommitment} from "../../src/evm/transaction-request.js";
import {ledgerFinality} from "../../src/receipt-activity/contracts.js";
import {receiptActivityLimits} from "../../src/receipt-activity/limits.js";
import {normalizeReceiptActivityFailure} from "../../src/receipt-activity/operation-error.js";
import {createFixtureReviewApplication} from "../review/fixture.js";
import {exchangeFailureCode} from "../../src/review/errors.js";
import {transactionAttempt} from "../wallet/transaction-attempt-fixture.js";
import {createReceiptFixture, reserveFixtureSend} from "./fixture.js";

type Fixture = Awaited<ReturnType<typeof createReceiptFixture>>;
const signal = new AbortController().signal;
const hash = (byte: string) => parseHash32("0x" + byte.repeat(32));
const quantity = (value: bigint | number) => "0x" + value.toString(16);

function useRpc(f: Fixture, request: RpcRequester["request"]) {
  const rpc = {request};
  const chainId = f.reference.account.chainId;
  f.deps.reads.resolveBlock = (context, selector) => resolveConfiguredCanonicalBlock({rpc, chainId, context, selector});
  const port = createTransactionChainReadPort({rpc, chainId, lifecycle:f.deps.chainInvocations, observationAuthority:f.transactions.observationAuthority});
  Object.assign(f.transactions, {readTransaction:port.readTransaction, nonce:port.nonce, finality:port.finality});
}

describe("block identity across receipt and exchange reads", () => {
  it("compares a mined replacement target with the Review before deciding whether to discard it", async () => {
    const f = await createReceiptFixture();
    let pending = true, conflict = false, readingPredecessor = false;
    useRpc(f, async (method,params) => {
      if (method === "eth_chainId") return "0x1237";
      if (method === "eth_getTransactionCount") return params[1] === "pending" ? "0x2" : "0x1";
      if (method === "eth_getTransactionByHash") return pending ? {...f.tx,blockHash:null,blockNumber:null,transactionIndex:null} : f.tx;
      if (method === "eth_getTransactionReceipt") return f.receipt;
      if (method === "eth_getBlockByNumber" || method === "eth_getBlockByHash") {
        if (method === "eth_getBlockByNumber" && params[0] === "latest") readingPredecessor = false;
        if (method === "eth_getBlockByHash") readingPredecessor = true;
        const header = readingPredecessor && conflict ? {...f.block,timestamp:quantity(BigInt(f.block.timestamp)+1n)} : f.block;
        if (method === "eth_getBlockByNumber") readingPredecessor = false;
        return header;
      }
      throw Error("Unexpected RPC call " + method);
    });
    const send = vi.fn(async () => transactionAttempt(f.deps.clock,Promise.resolve({status:"wallet_rejected"})));
    const app = createFixtureReviewApplication({preparation:{...f.deps,transactions:f.transactions},
      receiptInvocationPorts:f.invocationPorts,nativeUnitAuthority:f.nativeUnitAuthority,codec:f.codec,signingCodec:createSigningCodec(),
      walletRequests:{hasPendingRequest:()=>false,startRequest:send},ledger:f.database.transactionLedgerStore()});
    const start = () => app.exchange.start({kind:"replace_fees",account:f.input.request.account,
      transactionHash:f.hash,fees:{maxFeePerGas:parseUnsignedDecimal("11"),maxPriorityFeePerGas:parseUnsignedDecimal("2")}},signal);
    try {
      const review = await start();
      if (review.state !== "ready_for_wallet_review") throw Error(JSON.stringify(review));
      const confirm = () => app.exchange.confirm({review,initiatedBy:"cli"},signal);
      pending = false;
      conflict = true;
      expect(await start()).toMatchObject({state:"blocked",failure:{error:{code:"source_inconsistent"}}});
      await expect(confirm()).rejects.toSatisfy((e: unknown) => exchangeFailureCode(e) === "source_inconsistent");
      expect(app.exchange.get(review.observation.data.operationId)).toEqual(review);
      conflict = false;
      expect(await confirm()).toMatchObject({kind:"review",review:{state:"refresh_required",failure:{error:{code:"exchange_replacement_unavailable"}}}});
      expect(app.exchange.get(review.observation.data.operationId)).toBeNull();
      expect(send).not.toHaveBeenCalled();
      pending = true;
      const retry = await start();
      if (retry.state !== "ready_for_wallet_review") throw Error(JSON.stringify(retry));
      expect(await app.exchange.confirm({review:retry,initiatedBy:"cli"},signal)).toMatchObject({kind:"wallet_result",outcome:{status:"wallet_rejected"}});
      expect(send).toHaveBeenCalledOnce();
    } finally {await app.close(); await f.close();}
  });
  it.each(["lookup head", "scan head", "displaced block", "unselected finalized tag"] as const)(
    "checks the %s before changing the ledger or its hold", async source => {
      const f = await createReceiptFixture();
      const account = f.reference.account;
      const t = BigInt(f.block.timestamp);
      const lower = {number:"0x63", hash:hash("39"), timestamp:quantity(t - 1n)};
      let recheck = false, conflict = false;
      useRpc(f, async (method, params) => {
        if (method === "eth_chainId") return "0x1237";
        if (method === "eth_getTransactionCount") return "0x2";
        if (method === "eth_getTransactionByHash") return f.tx;
        if (method === "eth_getTransactionReceipt") return f.receipt;
        if (method === "eth_getBlockByHash") return recheck && conflict && source === "displaced block"
          ? {...f.block,timestamp:quantity(t + 1n)} : f.block;
        if (method === "eth_getBlockByNumber") {
          if (params[0] === "latest") {
            if (conflict && source === "lookup head") return {...f.block,number:"0x65"};
            if (conflict && source === "scan head") return {...f.block,timestamp:quantity(t + 1n)};
            return {number:"0x65", hash:hash("cd"), timestamp:quantity(t + 1n)};
          }
          if (params[0] === f.block.number) return recheck && source === "displaced block"
            ? {...f.block,hash:hash("de"),transactions:[]} : f.block;
          if (params[0] === lower.number) return lower;
          if (params[0] === "finalized") return !recheck || source === "unselected finalized tag"
            ? {number:"0x62",hash:conflict ? lower.hash : hash("38"),timestamp:quantity(t - 2n)} : f.block;
          if (params[0] === "safe") return !recheck && source === "unselected finalized tag" ? lower : f.block;
        }
        throw Error("Unexpected RPC request: " + method + " " + params[0]);
      });
      try {
        f.receive();
        const lookup = () => f.activity.inspect(account,f.hash,signal);
        const before = await lookup();
        expect(before.status).toBe("observed");
        expect(ledgerFinality(before.record!)?.claim.finality.status).toBe(source === "unselected finalized tag" ? "included" : "safe");
        const revision = f.activity.currentRevision(account);
        const reservation = reserveFixtureSend(f.activity,account);
        expect(() => f.activity.recordWalletTransaction(reservation,{reference:f.reference,transactionHash:f.hash,receivedAt:null})).toThrow();
        const store = f.database.transactionLedgerStore();
        const generation = store.readSendHold(account);
        expect(f.activity.sendHold(account)).toBe("known_hash");
        recheck = conflict = true;
        if (source === "scan head") {
          const events: string[] = [];
          await expect(f.activity.reconcileAccount(account,signal,e=>events.push(e.kind))).rejects.toSatisfy(
            (error: unknown) => normalizeReceiptActivityFailure(error,signal).error.code === "source_inconsistent");
          expect(events).toEqual(["begin"]);
        } else {
          expect(await lookup()).toMatchObject({status:"unavailable",failure:{error:{code:"source_inconsistent"}}});
        }
        expect(f.activity.get(account,f.hash)).toEqual(before.record);
        expect(f.activity.currentRevision(account)).toBe(revision);
        expect(store.listReconciliation(account,null,1)).toEqual([before.record]);
        expect(store.readSendHold(account)).toBe(generation);

        conflict = false;
        if (source === "scan head") {
          const events: string[] = [];
          await f.activity.reconcileAccount(account,signal,e=>events.push(e.kind));
          expect(events).toEqual(["begin","complete"]);
        } else expect((await lookup()).status).toBe("observed");
        await f.reopen();
        const saved = f.activity.get(account,f.hash)!;
        if (source === "displaced block") {
          expect(saved.inspection?.data).toMatchObject({status:"reorged",canonicalBlock:{blockHash:hash("de")}});
          expect(f.database.transactionLedgerStore().readSendHold(account)).toBe(generation);
        } else {
          expect(ledgerFinality(saved)?.claim.finality.status).toBe(source === "unselected finalized tag" ? "safe" : "finalized");
          expect(f.activity.sendHold(account)).toBe("clear");
        }
      } finally {await f.close();}
    });

  it.each([true,false])("compares transaction headers across reconciliation pages (conflict: %s)", async conflict => {
    const f = await createReceiptFixture();
    const account = f.reference.account;
    const hashes = Array.from({length:receiptActivityLimits.pageSize + 1},(_,i)=>parseHash32("0x"+(i+1).toString(16).padStart(64,"0")));
    const first = hashes[0]!, last = hashes.at(-1)!;
    let current = first;
    const block = () => ({...f.block,transactions:[first,last],
      timestamp:quantity(BigInt(f.block.timestamp) + (current === last && conflict ? 1n : 0n))});
    useRpc(f, async (method,params) => {
      if (method === "eth_chainId") return "0x1237";
      if (method === "eth_getTransactionCount") return "0x3";
      if (method === "eth_getTransactionByHash") {
        if (params[0] !== first && params[0] !== last) return null;
        current = parseHash32(params[0]);
        return {...f.tx,hash:current,nonce:current === first ? "0x1" : "0x2",transactionIndex:current === first ? "0x0" : "0x1"};
      }
      if (method === "eth_getTransactionReceipt") {
        const transactionIndex = current === first ? "0x0" : "0x1";
        return {...f.receipt,transactionHash:current,transactionIndex,cumulativeGasUsed:current === first ? "0x5208" : "0xa410",
          logs:f.receipt.logs.map((log,i)=>({...log,transactionHash:current,transactionIndex,logIndex:quantity(i+(current===first ? 0 : f.receipt.logs.length))}))};
      }
      if (method === "eth_getBlockByHash" || (method === "eth_getBlockByNumber" &&
          (params[0] === f.block.number || params[0] === "finalized"))) return block();
      if (method === "eth_getBlockByNumber" && params[0] === "latest") return {
        number:"0x65",hash:hash("cd"),timestamp:quantity(BigInt(f.block.timestamp)+3n)};
      throw Error("Unexpected RPC request: "+method);
    });
    try {
      f.setTime("2026-09-08T00:00:10.000Z");
      for (const transactionHash of hashes) {
        const reference = transactionHash === last ? {...f.reference,
          walletRequestCommitment:dynamicFeeRequestCommitment({...f.original.privateRequest,nonce:"2"})} : f.reference;
        f.activity.recordWalletTransaction(reserveFixtureSend(f.activity,account),{reference,transactionHash,receivedAt:f.deps.clock.now()});
      }
      const originalLast = f.activity.get(account,last);
      if (originalLast?.origin.kind !== "wallet") throw Error("Expected the last wallet hash.");
      const lastReservation = reserveFixtureSend(f.activity,account);
      const reference = originalLast.origin.reference;
      expect(() => f.activity.recordWalletTransaction(lastReservation,{
        reference,transactionHash:last,receivedAt:null,
      })).toThrow();
      const store = () => f.database.transactionLedgerStore();
      const hold = store().readSendHold(account);
      expect(f.activity.sendHold(account)).toBe("known_hash");
      const revision = BigInt(f.activity.currentRevision(account));
      const events: string[] = [];
      const scan = f.activity.reconcileAccount(account,signal,e=>events.push(e.kind));
      if (conflict) await expect(scan).rejects.toSatisfy((e: unknown)=>normalizeReceiptActivityFailure(e,signal).error.code==="source_inconsistent");
      else await scan;
      expect(events.includes("complete")).toBe(!conflict);
      await f.reopen();
      expect(ledgerFinality(f.activity.get(account,first)!)?.claim.finality.status).toBe("finalized");
      expect(BigInt(f.activity.currentRevision(account)) - revision).toBe(BigInt(hashes.length - (conflict ? 1 : 0)));
      expect(store().readSendHold(account)).toBe(conflict ? hold : null);
      if (conflict) expect(f.activity.get(account,last)).toEqual(originalLast);
      else expect(ledgerFinality(f.activity.get(account,last)!)?.claim.finality.status).toBe("finalized");
    } finally {await f.close();}
  });

  it.each(["start","confirm"] as const)("checks the reconciliation head during exchange %s with an empty ledger", async stage => {
    const f = await createReceiptFixture();
    let latestReads = 0;
    let conflict = stage === "start";
    const rpc: RpcRequester = {request:async(method,params)=>{
      if (method === "eth_chainId") return "0x1237";
      if (method === "eth_getBlockByNumber") {
        if (params[0] === "latest" && ++latestReads === 1 && conflict) {
          return {...f.block,timestamp:quantity(BigInt(f.block.timestamp)+1n)};
        }
        return f.block;
      }
      throw Error("Unexpected RPC request: " + method);
    }};
    f.deps.reads.resolveBlock = (context,selector)=>resolveConfiguredCanonicalBlock({rpc,context,selector,chainId:f.reference.account.chainId});
    const send = vi.fn(async()=>transactionAttempt(f.deps.clock,Promise.resolve({status:"wallet_rejected"})));
    const app = createFixtureReviewApplication({preparation:{...f.deps,transactions:f.transactions},receiptInvocationPorts:f.invocationPorts,
      nativeUnitAuthority:f.nativeUnitAuthority,codec:f.codec,signingCodec:createSigningCodec(),
      walletRequests:{hasPendingRequest:()=>false,startRequest:send},ledger:f.database.transactionLedgerStore()});
    try {
      const start = () => app.exchange.start(f.input.request,signal);
      if (stage === "start") expect(await start()).toMatchObject({state:"blocked",failure:{error:{code:"source_inconsistent"}}});
      conflict = false;
      const review = await start();
      if (review.state !== "ready_for_wallet_review") throw Error("Expected a ready Review.");
      if (stage === "confirm") {
        latestReads = 0; conflict = true;
        await expect(app.exchange.confirm({review,initiatedBy:"cli"},signal)).rejects.toThrow("inconsistent");
      }
      expect(send).not.toHaveBeenCalled();
      conflict = false;
      expect(await app.exchange.confirm({review,initiatedBy:"cli"},signal)).toMatchObject({kind:"wallet_result",outcome:{status:"wallet_rejected"}});
      expect(send).toHaveBeenCalledTimes(1);
    } finally {await app.close();await f.close();}
  });

  it.each([true,false])("checks a finality head against the start row after concurrent reinclusion (conflict: %s)", async conflict => {
    const f = await createReceiptFixture();
    const account = f.reference.account;
    const inspect = () => f.activity.inspect(account,f.hash,signal);
    let entered!: () => void, resume!: () => void;
    const waiting = new Promise<void>(resolve => {entered=resolve;});
    const gate = new Promise<void>(resolve => {resume=resolve;});
    let slow: ReturnType<typeof inspect> | undefined;
    try {
      f.receive();
      f.setTime("2026-09-08T00:00:20.000Z");
      const finality = vi.spyOn(f.transactions,"finality").mockImplementation(async (_,head)=>({status:"safe",head}));
      expect((await inspect()).record?.inspection?.data).toMatchObject({status:"included",finality:{status:"safe"},
        postState:[{balance:{raw:"100"}},{balance:{raw:"100"}}]});
      const old = {...f.block};
      const originalRead = f.transactions.readTransaction;
      vi.spyOn(f.transactions,"readTransaction").mockImplementationOnce(async (...args)=>{
        entered();await gate;return originalRead(...args);
      });
      slow = inspect();
      expect(await Promise.race([waiting.then(()=>true),slow.then(()=>false)])).toBe(true);
      const t = BigInt(old.timestamp);
      const next = {...old,number:"0x65",hash:hash("b3"),timestamp:quantity(t+5n)};
      const finalHead = {number:"0x66",hash:conflict ? old.hash : hash("d2"),timestamp:quantity(t+7n)};
      const pos = {blockNumber:next.number,blockHash:next.hash};
      Object.assign(f.tx,pos);Object.assign(f.receipt,pos);Object.assign(f.block,next);
      for (const log of f.receipt.logs) Object.assign(log,pos);
      f.setHead({...old,hash:hash("e0")}); f.setHead(finalHead); f.setHead(next);
      const call = f.readsCall.getMockImplementation()!;
      vi.spyOn(f.deps.reads,"call").mockImplementation((context, block, request) =>
        block.anchor.blockHash === next.hash && request.data.startsWith("0x70a08231")
          ? Promise.resolve({status:"observed",value:f.codec.encodeParameters([{type:"uint256"}],[101n])})
          : call(context, block, request));
      const winner = await inspect();
      expect(winner.record?.inspection?.data).toMatchObject({block:{blockHash:next.hash},finality:{status:"safe"},
        postState:[{balance:{raw:"101"}},{balance:{raw:"101"}}]});
      const revision = f.activity.currentRevision(account);
      finality.mockImplementation(async (context)=>({status:"finalized",head:(await f.deps.reads.resolveBlock(context,
        {kind:"number",blockNumber:parseUnsignedDecimal("102")})).anchor}));
      resume();
      const late = await slow;
      if (conflict) expect(late).toMatchObject({status:"unavailable",failure:{error:{code:"source_inconsistent"}}});
      else expect(late.status).toBe("observed");
      await f.reopen();
      const stored = f.activity.get(account,f.hash)!;
      if (conflict) {
        expect(stored).toEqual(winner.record);
        expect(f.activity.currentRevision(account)).toBe(revision);
      } else expect(ledgerFinality(stored)?.claim.finality).toMatchObject({status:"finalized",head:{blockHash:finalHead.hash}});
    } finally {resume();try {await slow;} finally {await f.close();}}
  });
});
