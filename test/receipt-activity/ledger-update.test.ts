import {BlockIdentities} from "../../src/chain/block-identities.js";
import {createFixtureReviewApplication} from "../review/fixture.js";
import Database from "better-sqlite3";
import {ChainOperationError} from "../../src/chain/errors.js";
import {createChainInvocationLifecycle} from "../../src/chain/invocation-lifecycle.js";
import {createTransactionChainReadPort} from "../../src/chain/transaction-reads.js";
import {receiptFinalityClaimSchema} from "../../src/receipt-activity/data.js";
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
      f.fixture.setTime(utc(20));
      const head = {...anchor,blockNumber:parseUnsignedDecimal("110"),blockHash:parseHash32("0x"+"11".repeat(32)),blockTimestamp:utc(10)};
      const future = {...head,blockNumber:parseUnsignedDecimal("112"),blockHash:parseHash32("0x"+"12".repeat(32)),blockTimestamp:utc(12)};
      const finality = vi.spyOn(f.scope.chain.transactions,"finality");
      finality.mockResolvedValue({status:"safe",head});
      const first = await f.activity.inspect(f.account,f.hash,signal);
      finality.mockResolvedValue({status:"finalized",head:future});
      vi.spyOn(f.scope.chain.reads,"resolveBlock").mockImplementation(async (_,query)=>({anchor:
        query.kind==="number" && query.blockNumber===head.blockNumber ? {...head,blockHash:future.blockHash} : anchor}));
      expect(await f.activity.inspect(f.account,f.hash,signal)).toMatchObject({status:"unavailable",failure:{error:{code:"source_inconsistent"}}});
      expect(f.activity.get(f.account,f.hash)).toEqual(first.record);
      for (const conflictingHead of [{...future,blockHash:head.blockHash}, {...future,blockTimestamp:utc(8)}]) {
        finality.mockResolvedValue({status:"finalized",head:conflictingHead});
        vi.mocked(f.scope.chain.reads.resolveBlock).mockImplementation(async (_,query)=>({anchor:
          query.kind==="number" && query.blockNumber===future.blockNumber ? conflictingHead : query.kind==="number" && query.blockNumber===head.blockNumber ? head : anchor}));
        expect(await f.activity.inspect(f.account,f.hash,signal)).toMatchObject({status:"unavailable",failure:{error:{code:"source_inconsistent"}}});
        expect(f.activity.get(f.account,f.hash)).toEqual(first.record);
      }
      finality.mockResolvedValue({status:"finalized",head:future});
      vi.mocked(f.scope.chain.reads.resolveBlock).mockImplementation(async (_,query)=>({anchor:
        query.kind==="number" && query.blockNumber===future.blockNumber ? future : query.kind==="number" && query.blockNumber===head.blockNumber ? head : anchor}));
      const next = await f.activity.inspect(f.account,f.hash,signal);
      expect(next.record?.inspection?.data).toMatchObject({effectComparison:"mismatched",finality:{status:"finalized",head:future}});
      expect(next.record?.finalityUpdate).toBeNull();
    } finally {await f.close();}
  });

  it("retains the safe inspection and its reconciliation candidate when an RPC finalized head contradicts the inclusion", async () => {
    const f = await createNativeReceiptFixture(mismatch);
    const lifecycle = createChainInvocationLifecycle(signal);
    const sql = new Database(f.fixture.path);
    const block = f.fixture.block;
    const timestamp = BigInt(block.timestamp);
    const quantity = (n: bigint) => "0x" + n.toString(16);
    let finalized = {number:"0x63", hash:f.previousBlock.blockHash, timestamp:quantity(timestamp-12n)};
    const tags: unknown[] = [];
    const {finality} = createTransactionChainReadPort({
      lifecycle, chainId:f.account.chainId, observationAuthority:f.scope.chain.transactions.observationAuthority,
      rpc:{request:async (method, params) => {
        if (method !== "eth_getBlockByNumber") throw Error("Unexpected finality read: "+method);
        tags.push(params[0]);
        if (params[0] === "finalized") return finalized;
        if (params[0] === "safe" || params[0] === block.number) return block;
        throw Error("Unexpected finality tag: "+params[0]);
      }},
    });
    const activity = new ReceiptActivity({...f.scope,chain:{...f.scope.chain,chainInvocations:lifecycle,
      transactions:{...f.scope.chain.transactions,finality}}},f.fixture.database.transactionLedgerStore());
    try {
      const before = (await activity.inspect(f.account,f.hash,signal)).record!;
      const proof = ledgerFinality(before)!.claim;
      expect(proof.finality.status).toBe("safe");
      expect(tags).toEqual(["0x64","finalized","safe"]);
      const revision = activity.currentRevision(f.account);
      const candidate = () => sql.prepare("SELECT reconciliation_candidate FROM transaction_ledger").get();
      expect(candidate()).toEqual({reconciliation_candidate:1});
      const nextHash = parseHash32("0x"+"e2".repeat(32));
      for (const head of [
        {...proof.block, blockNumber:parseUnsignedDecimal("101"), blockTimestamp:utc(1)},
        {...proof.block, blockNumber:parseUnsignedDecimal("102"), blockHash:nextHash, blockTimestamp:parseUtcTimestamp("2026-09-07T23:59:59.000Z")},
        {...proof.block, blockNumber:parseUnsignedDecimal("102"), blockHash:nextHash},
      ]) {
        finalized = {number:quantity(BigInt(head.blockNumber)), hash:head.blockHash, timestamp:quantity(BigInt(Date.parse(head.blockTimestamp)/1000))};
        tags.length = 0;
        const result = await activity.inspect(f.account,f.hash,signal);
        expect(result).toMatchObject({status:"unavailable", failure:{error:{code:"source_inconsistent"}}});
        expect(tags).toEqual(["0x64","finalized"]);
        expect(activity.get(f.account,f.hash)).toEqual(before);
        expect(activity.currentRevision(f.account)).toBe(revision);
        expect(candidate()).toEqual({reconciliation_candidate:1});
        expect(receiptFinalityClaimSchema.safeParse({...proof,finality:{status:"finalized",head}}).success).toBe(false);
      }
      const next = {...proof.block, blockNumber:parseUnsignedDecimal("102"), blockHash:nextHash, blockTimestamp:utc(2)};
      finalized = {number:"0x66", hash:nextHash, timestamp:quantity(timestamp+2n)};
      f.blocks.set(next.blockNumber,next);
      f.fixture.setTime(utc(5));
      const recovered = await activity.inspect(f.account,f.hash,signal);
      expect(ledgerFinality(recovered.record!)!.claim.finality).toEqual({status:"finalized",head:next});
      expect(candidate()).toEqual({reconciliation_candidate:0});
    } finally {sql.close(); await activity.close(); await lifecycle.close(); await f.close();}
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

  it("rejects a timestamp change while acquiring the ordinary receipt's post-state block", async () => {
    const f = await createReceiptFixture();
    const account = f.reference.account;
    const candidates = () => f.database.transactionLedgerStore().listReconciliation(account,null,25).map(row => row.transactionHash);
    try {
      f.receive();
      const finality = vi.spyOn(f.transactions,"finality").mockImplementation(async (_,head) => ({status:"safe",head}));
      const before = await f.activity.inspect(account,f.hash,signal);
      expect(before).toMatchObject({status:"observed",record:{inspection:{data:{effectComparison:"matched",finality:{status:"safe"}}}}});
      const revision = f.activity.currentRevision(account);
      expect(candidates()).toEqual([f.hash]);

      finality.mockImplementation(async (_,head) => ({status:"finalized",head}));
      f.setTime(utc(5));
      f.setHead({...f.block,timestamp:"0x"+(BigInt(f.block.timestamp)+1n).toString(16)});
      // Only the numbered post-state read contradicts the inclusion.
      f.setHead({number:"0x65",hash:"0x"+"dc".repeat(32),timestamp:"0x"+(BigInt(f.block.timestamp)+2n).toString(16)});
      expect(await f.activity.inspect(account,f.hash,signal)).toMatchObject({
        status:"unavailable",observation:"included",failure:{error:{code:"source_inconsistent"}},
      });
      expect(finality).toHaveBeenCalledTimes(1);
      expect(f.activity.get(account,f.hash)).toEqual(before.record);
      expect(f.activity.currentRevision(account)).toBe(revision);
      expect(candidates()).toEqual([f.hash]);

      f.setHead(f.block);
      const recovered = await f.activity.inspect(account,f.hash,signal);
      expect(recovered.status).toBe("observed");
      expect(ledgerFinality(recovered.record!)?.claim.finality.status).toBe("finalized");
      expect(candidates()).toEqual([]);
    } finally {await f.close();}
  });

  it.each(["0x62","0x66"])("checks both canonical heights when a Robinhood transaction moves to %s", async number => {
    const f = await createReceiptFixture();
    const account = f.reference.account;
    const candidates = () => f.database.transactionLedgerStore().listReconciliation(account,null,25).map(row => row.transactionHash);
    try {
      f.receive();
      const finality = vi.spyOn(f.transactions,"finality").mockImplementation(async (_,head) => ({status:"safe",head}));
      const before = await f.activity.inspect(account,f.hash,signal);
      expect(before).toMatchObject({status:"observed",record:{inspection:{data:{finality:{status:"safe"}}}}});
      const revision = f.activity.currentRevision(account);
      expect(candidates()).toEqual([f.hash]);

      const old = {...f.block};
      const hash = parseHash32("0x"+"da".repeat(32));
      const replacementHash = parseHash32("0x"+"db".repeat(32));
      const seconds = BigInt(old.timestamp) + 5n;
      const timestamp = "0x"+seconds.toString(16);
      Object.assign(f.block,{number,hash,timestamp});
      const position = {blockNumber:number,blockHash:hash};
      Object.assign(f.tx,position);
      Object.assign(f.receipt,position);
      for (const log of f.receipt.logs) Object.assign(log,position);
      f.setTime(utc(10));
      finality.mockImplementation(async (_,head) => ({status:"finalized",head}));

      const inspect = async (oldHeightHash: string, oldHeightTimestamp: string) => {
        const replacement = {number:old.number,hash:oldHeightHash,timestamp:oldHeightTimestamp};
        f.setHead(replacement);
        f.setHead(f.block);
        if (BigInt(old.number) > BigInt(number)) f.setHead(replacement);
        return f.activity.inspect(account,f.hash,signal);
      };
      const reversedTime = seconds + (BigInt(number) > BigInt(old.number) ? 1n : -1n);
      for (const [oldHeightHash,oldHeightTime] of [[hash,timestamp],[replacementHash,"0x"+reversedTime.toString(16)]] as const) {
        expect(await inspect(oldHeightHash,oldHeightTime)).toMatchObject({
          status:"unavailable",observation:"included",failure:{error:{code:"source_inconsistent"}},
        });
        expect(f.activity.get(account,f.hash)).toEqual(before.record);
        expect(f.activity.currentRevision(account)).toBe(revision);
        expect(candidates()).toEqual([f.hash]);
      }
      const moved = await inspect(replacementHash,timestamp);
      expect(moved).toMatchObject({status:"observed",record:{inspection:{data:{
        block:{blockHash:hash,blockNumber:BigInt(number).toString()},effectComparison:"matched",finality:{status:"finalized"},
      }}}});
      expect(candidates()).toEqual([]);
    } finally {await f.close();}
  });

  it("retains the identity of a reorg's canonical block across later reads", async () => {
    const f = await createReceiptFixture();
    const {account} = f.reference;
    const displaced = parseHash32("0x"+"a7".repeat(32));
    const replacement = parseHash32("0x"+"de".repeat(32));
    const otherFork = parseHash32("0x"+"dc".repeat(32));
    const timestamp = BigInt(f.block.timestamp);
    const quantity = (n: bigint) => "0x"+n.toString(16);
    let canonical = {...f.block, hash:replacement};
    let finalized = canonical;
    const port = createTransactionChainReadPort({
      lifecycle:f.deps.chainInvocations, chainId:account.chainId, observationAuthority:f.transactions.observationAuthority,
      rpc:{request:async (method, params) => {
        if (method === "eth_getTransactionByHash" && params[0] === f.hash) return f.tx;
        if (method === "eth_getTransactionReceipt" && params[0] === f.hash) return f.receipt;
        if (method === "eth_getBlockByHash" && params[0] === f.block.hash) return f.block;
        if (method === "eth_getBlockByNumber" && params[0] === canonical.number) return canonical;
        if (method === "eth_getBlockByNumber" && params[0] === "finalized") return finalized;
        throw Error("Unexpected block read: "+method+" "+params[0]);
      }},
    });
    Object.assign(f.transactions,{readTransaction:port.readTransaction,finality:port.finality});
    const observe = (number:string, hash:typeof replacement, time:bigint, reorg:boolean,
      finalHead?: typeof canonical) => {
      const position = {blockNumber:number,blockHash:reorg ? displaced : hash};
      Object.assign(f.tx,position);
      Object.assign(f.receipt,position);
      for (const log of f.receipt.logs) Object.assign(log,position);
      Object.assign(f.block,{number,hash:position.blockHash,timestamp:quantity(time)});
      canonical = {...f.block,hash,transactions:reorg ? [] : [f.hash]};
      finalized = finalHead ?? canonical;
      f.setHead(canonical);
      return f.activity.inspect(account,f.hash,signal);
    };
    try {
      f.setTime(utc(10));
      const original = await observe("0x64",replacement,timestamp,true);
      expect(original).toMatchObject({status:"observed",record:{inspection:{data:{
        status:"reorged",canonicalBlock:{blockNumber:"100",blockHash:replacement,blockTimestamp:utc(0)},
      }}}});
      const revision = f.activity.currentRevision(account);
      await f.reopen();

      const badHead = {...canonical,number:"0x67",timestamp:quantity(timestamp+3n)};
      const contradictory = [
        () => observe("0x66",replacement,timestamp+2n,false),
        () => observe("0x64",replacement,timestamp+1n,false),
        () => observe("0x64",replacement,timestamp+1n,true),
        () => observe("0x66",otherFork,timestamp+2n,false,badHead),
      ];
      for (const read of contradictory) {
        expect(await read()).toMatchObject({status:"unavailable",failure:{error:{code:"source_inconsistent"}}});
        expect(f.activity.get(account,f.hash)).toEqual(original.record);
        expect(f.activity.currentRevision(account)).toBe(revision);
        expect(f.database.transactionLedgerStore().listReconciliation(account,null,25).map(row => row.transactionHash)).toEqual([f.hash]);
      }

      expect(await observe("0x64",otherFork,timestamp-1n,true)).toMatchObject({
        status:"observed",record:{inspection:{data:{status:"reorged",canonicalBlock:{blockHash:otherFork}}}},
      });
      expect(await observe("0x64",otherFork,timestamp-1n,false)).toMatchObject({
        status:"observed",record:{inspection:{data:{status:"included",finality:{status:"finalized"}}}},
      });
    } finally {await f.close();}
  });

  it("invalidates only the displaced inclusion before accepting a re-included transaction", async () => {
    const f = await createReceiptFixture();
    const account = f.reference.account;
    try {
      f.receive();
      const first = await f.activity.inspect(account,f.hash,signal);
      const saved = first.record!;
      const orig = await f.deps.chainInvocations.run(signal, context=>f.transactions.readTransaction(context,f.hash,new BlockIdentities(f.reference.account.chainId)));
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
