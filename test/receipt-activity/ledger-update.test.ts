import {createFixtureReviewApplication} from "../review/fixture.js";
import Database from "better-sqlite3";
import {ChainOperationError} from "../../src/chain/errors.js";
import {describe,expect,it,vi} from "vitest";
import {parseHash32,parseUnsignedDecimal,parseUtcTimestamp} from "../../src/core/index.js";
import {admitReceiptInspection,ledgerFinality,toActivityTransactionRecord,transactionLedgerRecordSchema} from "../../src/receipt-activity/contracts.js";
import {ReceiptActivity} from "../../src/receipt-activity/application.js";
import {transactionRecordSections,transactionSectionsText} from "../../src/interfaces/exchange-presentation.js";
import {createNativeReceiptFixture,type NativeReceiptCase} from "./native-swap-fixture.js";
import {createReceiptFixture,reserveFixtureSend} from "./fixture.js";
import {createSigningCodec} from "../../src/chain/evm-standard.js";

const mismatch: NativeReceiptCase = {name:"refund shortfall",direction:"input",settlement:7,final:2,result:"mismatched"};
const signal = new AbortController().signal;
const utc = (second:number) => parseUtcTimestamp("2026-09-08T00:00:"+String(second).padStart(2,"0")+".000Z");

describe("independent receipt evidence in the current ledger", () => {
  it.each([[true,false,"matched"],[true,true,"mismatched"],[false,false,"unavailable"],[false,true,"unavailable"]] as const)(
    "admits actual recipients with wallet reference %s and different recipient %s", async (wallet,otherRecipient,comparison) => {
      const test = await createNativeReceiptFixture(mismatch,{wallet,otherRecipient});
      try {
        const result = await test.activity.inspect(test.account,test.hash,signal);
        expect(result).toMatchObject({status:"observed",observation:"included",record:{inspection:{data:{
          requestComparison:comparison, effectComparison:comparison === "matched" ? "mismatched" : "unavailable",
          execution:"success", fees:{amount:{raw:"105000"}}, finality:{status:"finalized"}}}}});
        const text = transactionSectionsText(transactionRecordSections(toActivityTransactionRecord(result.record!)));
        expect(text.includes("Reviewed refund recipient")).toBe(comparison === "matched");
      } finally {await test.close();}
    });

  it("keeps a reverted inclusion and its gas without claiming an executed transfer", async () => {
    const f = await createNativeReceiptFixture(mismatch,{otherRecipient:true,reverted:true});
    const transfers = vi.spyOn(f.profile,"readTransfers");
    try {
      expect(await f.activity.inspect(f.account,f.hash,signal)).toMatchObject({status:"observed",record:{inspection:{data:{
        execution:"reverted",requestComparison:"mismatched",effectComparison:"not_executed",fees:{amount:{raw:"105000"}}}}}});
      expect(transfers).not.toHaveBeenCalled();
    } finally {await f.close();}
  });

  it.each([10,25])("binds transfer receipt at 10 seconds while the finality response arrives at %i",async seconds => {
    const f = await createNativeReceiptFixture({...mismatch,allowanceUnavailable:true});
    try {
      const read = f.profile.readTransfers.bind(f.profile);
      vi.spyOn(f.profile,"readTransfers").mockImplementation(async (...args) => {
        const result = await read(...args);
        f.fixture.setTime(utc(10));
        return result;
      });
      vi.spyOn(f.scope.chain.transactions,"finality").mockImplementation(async () => {
        f.fixture.setTime(utc(seconds));
        return {status:"finalized",head:f.included.block};
      });
      const output = await f.activity.inspect(f.account,f.hash,signal);
      expect(output).toMatchObject({status:"observed",record:{inspection:{data:{effectComparison:"mismatched"}}}});
      await f.fixture.reopen();
      const row = f.fixture.database.transactionLedgerStore().read(f.account,f.hash)!;
      const evidence = row.inspection!.evidence;
      const movement = evidence.sources.find(source => source.purpose === "receipt_native_transfers")!;
      const finality = evidence.sources.find(source => source.purpose === "receipt_finality")!;
      expect(movement.observedAt).toBe(utc(10));
      expect(finality.observedAt).toBe(utc(seconds));
      expect(movement.invocationId).toBe(finality.invocationId);
      const text = transactionSectionsText(transactionRecordSections(toActivityTransactionRecord(row)));
      expect(text).toContain("ETH movements observed: " + utc(10));
      expect(text).toContain("Confirmation observed: " + utc(seconds));
      const changed = {...row.inspection,evidence:{...evidence,sources:evidence.sources.map(source =>
        source === movement ? {...source,observedAt:utc(9)} : source)}};
      expect(() => admitReceiptInspection({account:f.account,transactionHash:f.hash,reference:f.reference},changed)).toThrow();
    } finally {await f.close();}
  });

  it("advances finality only when the earlier head remains on the canonical chain", async () => {
    const f = await createNativeReceiptFixture(mismatch);
    try {
      const anchor = f.included.block;
      const head = {...anchor,blockNumber:parseUnsignedDecimal("110"),blockHash:parseHash32("0x"+"11".repeat(32))};
      const future = {...head,blockNumber:parseUnsignedDecimal("112"),blockHash:parseHash32("0x"+"12".repeat(32))};
      const finality = vi.spyOn(f.scope.chain.transactions,"finality");
      finality.mockResolvedValue({status:"safe",head});
      const first = await f.activity.inspect(f.account,f.hash,signal);
      finality.mockResolvedValue({status:"finalized",head:future});
      vi.spyOn(f.scope.chain.reads,"resolveBlock").mockImplementation(async (_,query)=>({anchor:
        query.kind==="number" && query.blockNumber===head.blockNumber ? {...head,blockHash:future.blockHash} : anchor}));
      expect(await f.activity.inspect(f.account,f.hash,signal)).toMatchObject({status:"unavailable",failure:{error:{code:"source_inconsistent"}}});
      expect(f.activity.get(f.account,f.hash)).toEqual(first.record);
      vi.mocked(f.scope.chain.reads.resolveBlock).mockImplementation(async (_,query)=>({anchor:
        query.kind==="number" && query.blockNumber===future.blockNumber ? future : query.kind==="number" && query.blockNumber===head.blockNumber ? head : anchor}));
      const next = await f.activity.inspect(f.account,f.hash,signal);
      expect(next.record?.inspection?.data).toMatchObject({effectComparison:"mismatched",finality:{status:"finalized",head:future}});
      expect(next.record?.finalityUpdate).toBeNull();
    } finally {await f.close();}
  });

  it.each(["canonical", "orphaned", "unavailable", "changed during comparison", "inclusion and orphaned"] as const)(
    "compares the delayed finality head with the current ledger (%s)", async scenario => {
      const f = await createNativeReceiptFixture(mismatch);
      const {account, hash, scope, fixture, included} = f;
      const head = (number: string, byte: string) => ({...included.block, blockNumber:parseUnsignedDecimal(number),
        blockHash:parseHash32("0x" + byte.repeat(32)), blockTimestamp:utc(Number(number) - 100)});
      let currentHead = scenario === "inclusion and orphaned" ? included.block : head("105","35");
      const delayedHead = head("110","41");
      fixture.setTime(utc(30));
      f.blocks.set(currentHead.blockNumber, currentHead);
      f.blocks.set(delayedHead.blockNumber, scenario.includes("orphaned") ? head("110","52") : delayedHead);
      let unblock!: () => void, started!: () => void;
      const wait = new Promise<void>(resolve => {unblock = resolve;});
      const arrived = new Promise<void>(resolve => {started = resolve;});
      const store = fixture.database.transactionLedgerStore();
      const sql = new Database(fixture.path);
      const saved = () => sql.prepare("SELECT record_json,reconciliation_candidate FROM transaction_ledger").get();
      const current = new ReceiptActivity({...scope,chain:{...scope.chain,transactions:{...scope.chain.transactions,
        finality:async () => ({status:"finalized",head:currentHead})}}},store);
      const checked: string[] = [];
      const delayed = new ReceiptActivity({...scope,nativeTransfers:{...f.profile,readTransfers:async () => null},
        chain:{...scope.chain,reads:{...scope.chain.reads,resolveBlock:async (context, selector) => {
          if (selector.kind === "number") {
            checked.push(selector.blockNumber);
            if (selector.blockNumber === delayedHead.blockNumber) {
              if (scenario === "unavailable") throw new ChainOperationError("chain_response_unavailable");
              if (scenario === "changed during comparison") {
                currentHead = head("106","36");
                f.blocks.set(currentHead.blockNumber,currentHead);
                expect((await current.inspect(account,hash,signal)).status).toBe("observed");
              }
            }
          }
          return scope.chain.reads.resolveBlock(context,selector);
        }},transactions:{...scope.chain.transactions,finality:async () => {
          started(); await wait; return {status:"finalized",head:delayedHead};
        }}}},store);
      try {
        const inFlight = delayed.inspect(account,hash,signal);
        await arrived;
        expect((await current.inspect(account,hash,signal)).status).toBe("observed");
        const before = saved();
        const revision = store.revision(account);
        fixture.setTime(utc(40));
        unblock();
        const outcome = await inFlight;
        expect(checked).toContain(delayedHead.blockNumber);
        if (scenario === "canonical") {
          expect(checked).toContain(currentHead.blockNumber);
          expect(outcome.status).toBe("observed");
          await fixture.reopen();
          const row = fixture.database.transactionLedgerStore().read(account,hash);
          expect(row?.inspection?.data).toMatchObject({effectComparison:"mismatched",finality:{head:currentHead}});
          expect(row?.finalityUpdate).toMatchObject({claim:{finality:{head:delayedHead}},source:{observedAt:utc(40)}});
        } else if (scenario === "changed during comparison") {
          expect(outcome).toMatchObject({status:"unavailable",failure:{error:{code:"state_conflict"}}});
          expect(ledgerFinality(current.get(account,hash)!)?.claim.finality.head).toEqual(currentHead);
        } else {
          expect(outcome).toMatchObject({status:"unavailable",failure:{error:{code:scenario === "unavailable" ?
            "chain_response_unavailable" : "source_inconsistent"}}});
          expect(saved()).toEqual(before);
          expect(store.revision(account)).toBe(revision);
        }
      } finally {unblock();sql.close();await delayed.close();await current.close();await f.close();}
    });

  it.each(["weak-last","strong-last","scan-loses","inspect-loses"] as const)("preserves both source invocations (%s)", async order => {
    const test = await createNativeReceiptFixture(mismatch);
    const {account,hash,activity,scope,included,profile,fixture} = test;
    let unblock!:()=>void, entered!:()=>void;
    const pause = new Promise<void>(r=>{unblock=r}), waiting = new Promise<void>(r=>{entered=r});
    const weak = new ReceiptActivity({...scope,nativeTransfers:{...profile,readTransfers:async()=>null}},fixture.database.transactionLedgerStore());
    const lower = test.previousBlock;
    const strongScope = {...scope,chain:{...scope.chain,transactions:{...scope.chain.transactions,finality:async()=>({status:"included" as const,head:lower})}}};
    const strong = new ReceiptActivity(strongScope,fixture.database.transactionLedgerStore());
    try {
      const weakLast = order === "weak-last" || order === "scan-loses";
      const first = weakLast ? weak : strong;
      const second = weakLast ? strong : weak;
      const scan = order === "scan-loses";
      const scanWins = order === "inspect-loses";
      const events: string[] = [];
      const tx = (weakLast ? scope : strongScope).chain.transactions;
      const original = tx.readTransaction.bind(tx);
      const read = vi.spyOn(tx,"readTransaction");
      read.mockImplementationOnce(async (...args) => {entered();await pause;return original(...args);});
      const slow = scan ? first.reconcileAccount(account,signal,e=>events.push(e.kind)) : first.inspect(account,hash,signal);
      await waiting;
      fixture.setTime(utc(10));
      if (scanWins) await second.reconcileAccount(account,signal,e=>events.push(e.kind));
      else expect((await second.inspect(account,hash,signal)).status).toBe("observed");
      const intervening = activity.get(account,hash)!;
      if (scan) {
        const otherHash = parseHash32("0x"+"01".repeat(32));
        fixture.database.transactionLedgerStore().write({...intervening,transactionHash:otherHash,inspection:null,finalityUpdate:null,observedTransaction:null});
      }
      fixture.setTime(utc(20)); unblock();
      if (scan) {await expect(slow).rejects.toThrow("changed");expect(events).toEqual(["begin"]);}
      else {expect(await slow).toMatchObject({status:"observed"});}
      const merged = activity.get(account,hash)!;
      expect(merged.inspection?.data).toMatchObject({effectComparison:"mismatched",finality:{status:"included"}});
      const proof = merged.finalityUpdate!;
      expect(proof.claim).toMatchObject({account,transactionHash:hash,block:included.block,actualRequestCommitment:test.reference.walletRequestCommitment,
        finality:{status:"finalized",head:included.block}});
      expect(proof.source.observedAt).toBe(weakLast ? utc(20) : utc(10));
      const movement = merged.inspection!.evidence.sources.find(source=>source.purpose === "receipt_native_transfers")!;
      expect(movement.invocationId).not.toBe(proof.source.invocationId);
      expect(movement.observedAt).toBe(weakLast ? utc(10):utc(20));
      if (weakLast) expect(merged.inspection).toEqual(intervening.inspection);
      else expect(proof).toEqual(ledgerFinality(intervening));
      expect(fixture.database.transactionLedgerStore().listReconciliation(account,null,25).map(row=>row.transactionHash)).not.toContain(hash);
      if (scan) expect(fixture.database.transactionLedgerStore().listReconciliation(account,null,25).map(row=>row.transactionHash))
        .toContain(parseHash32("0x"+"01".repeat(32)));
      await weak.close(); await strong.close(); await activity.close(); fixture.setTime(utc(50)); await fixture.reopen();
      const replayed = fixture.database.transactionLedgerStore().read(account,hash)!;
      expect(replayed).toEqual(merged);
      expect(admitReceiptInspection({account,transactionHash:hash,reference:test.reference},replayed.inspection).data)
        .toMatchObject({effectComparison:"mismatched",nativeSwap:{value:"10",transfers:{transfers:[{wei:"7"},{wei:"2"}]}}});
      for (const changed of [
        {...proof,source:{...proof.source,observedAt:utc(49)}},
        {...proof,source:{...proof.source,invocationId:movement.invocationId}},
        {...proof,claim:{...proof.claim,transactionHash:parseHash32("0x"+"bb".repeat(32))}},
        {...proof,source:{...proof.source,recordDigest:"0".repeat(64)}},
        {...proof,evaluatedAt:utc(49)},
      ]) expect(transactionLedgerRecordSchema.safeParse({...merged,finalityUpdate:changed}).success).toBe(false);
    } finally {unblock();await weak.close();await strong.close();await test.close();}
  });

  it("keeps a complete Robinhood receipt when a later same-block allowance read fails",async()=>{
    const f = await createReceiptFixture("erc20_approval");
    try {
      f.receive();
      const first = await f.activity.inspect(f.reference.account,f.hash,signal);
      expect(first.record?.inspection?.data).toMatchObject({effectComparison:"matched"});
      const before = first.record!.inspection;
      vi.spyOn(f.deps.reads,"call").mockResolvedValue({status:"reverted"});
      const next = await f.activity.inspect(f.reference.account,f.hash,signal);
      expect(next.record?.inspection).toEqual(before);
    } finally {await f.close();}
  });

  it("invalidates only the displaced inclusion before accepting a re-included transaction", async () => {
    const f = await createReceiptFixture();
    const account = f.reference.account;
    try {
      f.receive();
      const first = await f.activity.inspect(account,f.hash,signal);
      const saved = first.record!;
      const orig = await f.deps.chainInvocations.run(signal, context=>f.transactions.readTransaction(context,f.hash));
      if (orig.status !== "included") throw new Error("Expected included receipt");
      const old = orig.value.block;
      const canonical = {...old,blockHash:parseHash32("0x"+"e9".repeat(32))};
      const read = vi.spyOn(f.transactions,"readTransaction");
      read.mockResolvedValueOnce({status:"reorged",transaction:orig.value.transaction,canonicalBlock:{...canonical,
        blockNumber:parseUnsignedDecimal((BigInt(old.blockNumber)+1n).toString())}});
      expect(await f.activity.inspect(account,f.hash,signal)).toMatchObject({failure:{error:{code:"state_conflict"}}});
      expect(f.activity.get(account,f.hash)).toEqual(saved);
      read.mockResolvedValueOnce({status:"reorged",transaction:orig.value.transaction,canonicalBlock:canonical});
      expect(await f.activity.inspect(account,f.hash,signal)).toMatchObject({record:{inspection:{data:{status:"reorged",canonicalBlock:canonical}},finalityUpdate:null}});
      const blockHash = canonical.blockHash;
      f.tx.blockHash = blockHash; f.receipt.blockHash = blockHash; f.block.hash=blockHash;
      for (const log of f.receipt.logs) Object.assign(log,{blockHash});
      vi.spyOn(f.deps.reads,"resolveBlock").mockResolvedValue({anchor:canonical});
      vi.spyOn(f.transactions,"finality").mockResolvedValue({status:"safe",head:canonical});
      expect(await f.activity.inspect(account,f.hash,signal)).toMatchObject({status:"observed",record:{inspection:{data:{
        status:"included",block:canonical,finality:{status:"safe",head:canonical}}},finalityUpdate:null}});
    } finally {await f.close();}
  });

  it.each([null,utc(2)])("recovers only from a fresh sender and nonce with original UTC %s", async firstTime => {
    const f = await createReceiptFixture();
    const {account} = f.reference;
    const raw = new Database(f.path);
    const app = createFixtureReviewApplication({preparation:{...f.deps,transactions:f.transactions},receiptInvocationPorts:f.invocationPorts,
      nativeUnitAuthority:f.nativeUnitAuthority,codec:f.codec,signingCodec:createSigningCodec(),walletRequests:{
        hasPendingRequest:()=>false,startRequest:async()=>{throw new Error("No wallet request expected");}},ledger:f.database.transactionLedgerStore()});
    try {
      // An earlier independent lookup is already included; it cannot authorize release.
      await f.activity.inspect(account,f.hash,signal);
      const previous = f.activity.get(account,f.hash)!;
      const revision = f.activity.currentRevision(account);
      const reservation = reserveFixtureSend(f.activity,account);
      if (firstTime) raw.exec("CREATE TRIGGER fail_hash BEFORE INSERT ON transaction_ledger BEGIN SELECT RAISE(ABORT,'fixture'); END");
      expect(()=>f.activity.recordWalletTransaction(reservation,{transactionHash:f.hash,reference:f.reference,receivedAt:firstTime})).toThrow();
      if (firstTime) raw.exec("DROP TRIGGER fail_hash");
      f.activity.releaseWalletTransaction(reservation);
      const original = f.transactions.readTransaction.bind(f.transactions);
      const read = vi.spyOn(f.transactions,"readTransaction");
      read.mockResolvedValue({status:"not_found"}); vi.useFakeTimers();
      const live = f.activity.inspect(account,f.hash,signal);
      const ack = app.activity.inspect({account,transactionHash:f.hash},signal);
      await vi.advanceTimersByTimeAsync(90_001);
      expect(await live).toMatchObject({status:"unavailable",observation:"not_found"});
      expect(await ack).toMatchObject({status:"unavailable",observation:"not_found",recorded:true});
      vi.useRealTimers();
      await f.activity.reconcileAccount(account,signal,()=>{});
      expect(f.activity.sendHold(account)).toBe("known_hash");
      expect(f.activity.get(account,f.hash)).toEqual(previous);
      expect(f.activity.currentRevision(account)).toBe(revision);
      f.setTime(utc(10));
      read.mockImplementation(async (...args)=>{f.setTime(utc(20));return original(...args);});
      raw.exec("CREATE TRIGGER reject_recovery BEFORE INSERT ON transaction_ledger BEGIN SELECT RAISE(ABORT,'unavailable'); END");
      expect(await f.activity.inspect(account,f.hash,signal)).toMatchObject({status:"unavailable",observation:"included"});
      expect(f.activity.sendHold(account)).toBe("known_hash");
      expect(f.activity.get(account,f.hash)).toEqual(previous);
      expect(f.activity.currentRevision(account)).toBe(revision);
      raw.exec("DROP TRIGGER reject_recovery");
      const result = await f.activity.inspect(account,f.hash,signal);
      expect(result.record?.origin).toEqual({kind:"wallet_recovered",walletHashReceivedAt:firstTime,recoveredAt:utc(20)});
      expect(result.record?.receivedAt).toBe(previous.receivedAt);
      expect(result.record?.inspection?.data).toMatchObject({requestComparison:"unavailable",effectComparison:"unavailable"});
      expect(f.activity.sendHold(account)).toBe("clear");
      await f.reopen();
      expect(f.activity.get(account,f.hash)).toEqual(result.record);
    } finally {vi.useRealTimers();raw.close();await app.close();await f.close();}
  });
});
