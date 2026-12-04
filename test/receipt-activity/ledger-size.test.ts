import Database from "better-sqlite3";
import {describe,expect,it,vi} from "vitest";
import {parseHash32,parseUnsignedDecimal} from "../../src/core/index.js";
import {createSigningCodec} from "../../src/chain/evm-standard.js";
import {createReviewApplication} from "../../src/review/application.js";
import {createReceiptFixture,reserveFixtureSend} from "./fixture.js";

const signal = new AbortController().signal;
type Fixture = Awaited<ReturnType<typeof createReceiptFixture>>;
const bytes = (value:unknown) => Buffer.byteLength(JSON.stringify(value),"utf8");

function initialFinality(f:Fixture) {
  const resolve = f.deps.reads.resolveBlock.bind(f.deps.reads);
  vi.spyOn(f.deps.reads,"resolveBlock").mockImplementation(async (context, selector) => {
    const block = await resolve(context, selector);
    if (selector.kind === "number" && BigInt(selector.blockNumber) === BigInt(f.block.number) - 1n) {
      return {anchor:{...block.anchor, blockNumber:selector.blockNumber, blockHash:parseHash32("0x"+"39".repeat(32))}};
    }
    return block;
  });
  vi.spyOn(f.transactions,"finality").mockImplementation(async (_, block)=>({status:"included",head:{
    ...block,blockNumber:parseUnsignedDecimal((BigInt(block.blockNumber)-1n).toString()),blockHash:parseHash32("0x"+"39".repeat(32))}}));
}
function review(f:Fixture) {
  return createReviewApplication({preparation:{...f.deps,transactions:f.transactions},receiptInvocationPorts:f.invocationPorts,
    nativeUnitAuthority:f.nativeUnitAuthority,codec:f.codec,signingCodec:createSigningCodec(),
    walletRequests:{hasPendingRequest:()=>false,startRequest:async()=>{throw new Error("Unexpected wallet call");}},ledger:f.database.transactionLedgerStore()});
}
// Vary only admitted Approval event amounts and log positions, starting from a real receipt.
async function approvalAmounts(target:number) {
  const sample = await createReceiptFixture("erc20_approval");
  try {
    initialFinality(sample);
    const record = (await sample.activity.inspect(sample.reference.account,sample.hash,signal)).record!;
    const inclusion = record.inspection!.data;
    if (inclusion.status !== "included" || inclusion.events[0]?.kind !== "erc20_approval") throw new Error("Missing approval event");
    const event = inclusion.events[0];
    const emptyBytes = bytes(record) - bytes(inclusion.events) + bytes([]);
    const one = {...event,amount:{...event.amount,raw:"1"}};
    const count = Math.floor((target-emptyBytes+1)/(bytes(one)+1));
    let remaining = target-(emptyBytes+count*(bytes(one)+1)-1);
    const amounts = Array.from({length:count},()=>{const digits=Math.min(remaining,70);remaining-=digits;return "1"+"0".repeat(digits);});
    expect(remaining).toBe(0);
    expect(emptyBytes+bytes(amounts.map(raw=>({...event,amount:{...event.amount,raw}})))-bytes([])).toBe(target);
    return amounts;
  } finally {await sample.close();}
}
function setApprovals(f:Fixture,amounts:string[]) {
  const original = f.receipt.logs[0]!;
  f.receipt.logs.splice(0,f.receipt.logs.length,...amounts.map((raw,index)=>({...original,logIndex:"0x"+index.toString(16),
    data:"0x"+BigInt(raw).toString(16).padStart(64,"0")})));
}
function snapshot(f:Fixture,sql:Database.Database) {
  return {rows:sql.prepare("SELECT record_json,reconciliation_candidate FROM transaction_ledger ORDER BY transaction_hash").all(),
    revision:f.activity.currentRevision(f.reference.account),hold:f.database.transactionLedgerStore().readSendHold(f.reference.account)};
}

describe("ledger UTF-8 size at the actual SQLite commit",()=>{
  it.each([false,true])("retains the committed state on 65,536 bytes, concurrent insertion %s",async inserted=>{
    const amounts=await approvalAmounts(65_536);
    const f=await createReceiptFixture("erc20_approval"),sql=new Database(f.path),app=review(f);
    try {
      initialFinality(f);setApprovals(f,amounts);
      const original=f.transactions.readTransaction.bind(f.transactions);
      let before=snapshot(f,sql);
      vi.spyOn(f.transactions,"readTransaction").mockImplementationOnce(async (...args)=>{
        if(inserted) {f.receive();before=snapshot(f,sql);}
        return original(...args);
      });
      const result=await app.activity.inspect({account:f.reference.account,transactionHash:f.hash},signal);
      expect(result).toMatchObject({status:"unavailable",observation:"included",recorded:inserted,failure:{error:{code:"result_too_large",retryable:false}}});
      expect(snapshot(f,sql)).toEqual(before);
      expect(f.activity.get(f.reference.account,f.hash)?.inspection??null).toBeNull();
    } finally {await app.close();sql.close();await f.close();}
  });

  it("admits 65,535 bytes and rolls back an oversized merge of two admissible observations",async()=>{
    const amounts=await approvalAmounts(65_535);
    const f=await createReceiptFixture("erc20_approval"),sql=new Database(f.path),app=review(f);
    const {account}=f.reference;
    try {
      initialFinality(f);setApprovals(f,amounts);
      expect((await f.activity.inspect(account,f.hash,signal)).status).toBe("observed");
      const saved=f.activity.get(account,f.hash)!;
      expect(bytes(saved)).toBe(65_535);
      const reservation=reserveFixtureSend(f.activity,account);
      expect(()=>f.activity.recordWalletTransaction(reservation,{transactionHash:f.hash,reference:f.reference,receivedAt:null})).toThrow();
      f.activity.releaseWalletTransaction(reservation);
      const before=snapshot(f,sql);
      vi.mocked(f.transactions.finality).mockImplementation(async (_,block)=>({status:"finalized",head:block}));
      vi.spyOn(f.deps.reads,"readTokenDecimals").mockRejectedValue(new Error("Token metadata read failed"));
      const standalone = await createReceiptFixture("erc20_approval");
      try {
        setApprovals(standalone,amounts);
        vi.spyOn(standalone.deps.reads,"readTokenDecimals").mockRejectedValue(new Error("Token metadata read failed"));
        const weak = await standalone.activity.inspect(account,standalone.hash,signal);
        expect(weak.record?.inspection?.data).toMatchObject({status:"included",metadataComplete:false,finality:{status:"finalized"}});
        expect(bytes(weak.record)).toBeLessThanOrEqual(65_535);
      } finally {await standalone.close();}
      const result=await app.activity.inspect({account,transactionHash:f.hash},signal);
      expect(result).toMatchObject({status:"unavailable",observation:"included",recorded:true,failure:{error:{code:"result_too_large",retryable:false}}});
      const events:string[]=[];
      await expect(f.activity.reconcileAccount(account,signal,event=>events.push(event.kind))).rejects.toThrow();
      expect(events).toEqual(["begin"]);
      expect(snapshot(f,sql)).toEqual(before);
      expect(f.activity.list(account).records).toEqual([saved]);
      expect(f.activity.sendHold(account)).toBe("known_hash");
    } finally {await app.close();sql.close();await f.close();}
  });
});
