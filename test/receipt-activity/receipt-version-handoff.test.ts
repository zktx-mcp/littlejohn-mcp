import {readFileSync} from "node:fs";
import Database from "better-sqlite3";
import {describe,expect,it,vi} from "vitest";
import {ChainOperationError} from "../../src/chain/errors.js";
import {createSigningCodec} from "../../src/chain/evm-standard.js";
import {resolveConfiguredCanonicalBlock} from "../../src/chain/canonical-block.js";
import {createTransactionChainReadPort} from "../../src/chain/transaction-reads.js";
import type {RpcRequester} from "../../src/chain/rpc.js";
import {ProductDatabase} from "../../src/runtime/database.js";
import {ReceiptActivity} from "../../src/receipt-activity/application.js";
import {exchangeFailureCode} from "../../src/review/errors.js";
import {parseUnsignedDecimal} from "../../src/core/index.js";
import {transactionRecordSections} from "../../src/interfaces/exchange-presentation.js";
import {receiptApplicationContracts} from "../../src/receipt-activity/application-contracts.js";
import {ledgerFinality, toActivityTransactionRecord, type TransactionLedgerRecord} from "../../src/receipt-activity/contracts.js";
import {normalizeReceiptActivityFailure} from "../../src/receipt-activity/operation-error.js";
import {createFixtureReviewApplication} from "../review/fixture.js";
import {transactionAttempt} from "../wallet/transaction-attempt-fixture.js";
import {createReceiptFixture, reserveFixtureSend} from "./fixture.js";

const signal = new AbortController().signal;
type Subject = Awaited<ReturnType<typeof createReceiptFixture>>;
type FixtureName = "partialSwap" | "partialApproval" | "missingTransfer" | "healthy";
// Each value is the original canonical record_json emitted by the ordinary receipt writer.
const records: Record<FixtureName,TransactionLedgerRecord> = JSON.parse(
  readFileSync(new URL("./robinhood-ordinary-ledger-rows.json",import.meta.url),"utf8"),
);
const safeSwap: TransactionLedgerRecord = JSON.parse(
  readFileSync(new URL("./robinhood-safe-swap-receipt.json",import.meta.url),"utf8"),
);
const partialPoolMismatch: TransactionLedgerRecord = JSON.parse(
  readFileSync(new URL("./robinhood-pool-mismatch-receipt.json",import.meta.url),"utf8"),
);

function installStoredRows(f: Subject, ...rows: TransactionLedgerRecord[]) {
  const sql = new Database(f.path);
  try {
    sql.transaction(() => {
      const account = f.reference.account;
      sql.prepare("INSERT INTO transaction_ledger_revision(chain_id,account_address,revision) VALUES (?,?,?)")
        .run(account.chainId,account.address,rows.length);
      const insert = sql.prepare("INSERT INTO transaction_ledger(chain_id,transaction_hash,account_address,record_json) VALUES (?,?,?,?)");
      for (const record of rows) {
        insert.run(record.account.chainId,record.transactionHash,record.account.address,JSON.stringify(record));
      }
    })();
  } finally { sql.close(); }
}

describe("ordinary Robinhood receipt handoff", () => {
  it.each(["before commit","after commit"] as const)("preserves the durable result when direct confirmation discovers a header conflict %s", async when => {
    const f = await createReceiptFixture();
    const {account} = f.reference;
    const time = BigInt(f.block.timestamp);
    const header = (number: string, byte: string, seconds: bigint) => ({
      number, hash:"0x" + byte.repeat(32), timestamp:"0x" + (time + seconds).toString(16),
    });
    const final = header("0x65","cd",1n);
    const original = when === "before commit" ? final : header("0x63","bc",-1n);
    let confirming = false, conflict = true, latestReads = 0;
    const rpc: RpcRequester = {request:async (method,params) => {
      if (method === "eth_chainId") return "0x1237";
      if (method === "eth_getTransactionCount") return "0x1";
      if (method === "eth_getTransactionByHash") return f.tx;
      if (method === "eth_getTransactionReceipt") return f.receipt;
      if (method === "eth_getBlockByHash") return f.block;
      if (method === "eth_getBlockByNumber") {
        const changed = {...final,timestamp:"0x" + (time+2n).toString(16)};
        if (params[0] === "latest") {
          const h = !confirming ? original : when === "before commit" ? header("0x67","de",3n)
            : ++latestReads > 1 && conflict ? changed : final;
          f.setHead(h);
          return h;
        }
        if (params[0] === f.block.number) return f.block;
        if (params[0] === final.number || params[0] === "finalized") return when === "before commit" && conflict ? changed : final;
        if (params[0] === original.number) return original;
      }
      throw Error("Unexpected RPC call " + method);
    }};
    f.deps.reads.resolveBlock = (context,selector) => resolveConfiguredCanonicalBlock({rpc,context,selector,chainId:account.chainId});
    const transactions = createTransactionChainReadPort({rpc,chainId:account.chainId,lifecycle:f.deps.chainInvocations,
      observationAuthority:f.transactions.observationAuthority});
    const scan = vi.spyOn(ReceiptActivity.prototype,"reconcileAccount");
    const wallet = vi.fn(async () => transactionAttempt(f.deps.clock,Promise.resolve({status:"wallet_rejected"})));
    const app = createFixtureReviewApplication({preparation:{...f.deps,transactions:{...f.transactions,
      readTransaction:transactions.readTransaction,finality:transactions.finality}},receiptInvocationPorts:f.invocationPorts,
      nativeUnitAuthority:f.nativeUnitAuthority,codec:f.codec,signingCodec:createSigningCodec(),
      walletRequests:{hasPendingRequest:()=>false,startRequest:wallet},ledger:f.database.transactionLedgerStore()});
    try {
      f.setTime("2026-09-08T00:00:10.000Z");
      const review = await app.exchange.start(f.input.request,signal);
      if (review.state !== "ready_for_wallet_review") throw Error(JSON.stringify(review));
      const receipts = scan.mock.contexts[0];
      if (!(receipts instanceof ReceiptActivity)) throw Error("Expected the Review's receipt owner.");
      installStoredRows(f,safeSwap);
      const hold = reserveFixtureSend(receipts,account);
      expect(() => receipts.recordWalletTransaction(hold,{reference:f.reference,transactionHash:f.hash,receivedAt:null})).toThrow();
      const store = () => f.database.transactionLedgerStore();
      const generation = store().readSendHold(account);
      expect(generation).not.toBeNull();
      const confirm = () => app.exchange.confirm({review,initiatedBy:"cli"},signal);
      confirming = true;
      await expect(confirm()).rejects.toSatisfy((error: unknown) => exchangeFailureCode(error) === "source_inconsistent");
      expect(app.exchange.get(review.observation.data.operationId)).toEqual(review);
      expect(wallet).not.toHaveBeenCalled();
      const committed = when === "after commit";
      const reopened = await ProductDatabase.open(f.path,f.deps.clock.now());
      try {
        const persisted = reopened.transactionLedgerStore();
        const saved = persisted.read(account,f.hash)!;
        if (committed) expect(ledgerFinality(saved)?.claim.finality.status).toBe("finalized");
        else expect(saved).toEqual(safeSwap);
        expect(persisted.revision(account)).toBe(committed ? "2" : "1");
        expect(persisted.listReconciliation(account,null,1)).toEqual(committed ? [] : [safeSwap]);
        expect(persisted.readSendHold(account)).toBe(committed ? null : generation);
      } finally {reopened.close();}
      conflict = false;
      expect(await confirm()).toMatchObject({kind:"wallet_result",outcome:{status:"wallet_rejected"}});
      expect(wallet).toHaveBeenCalledTimes(1);
      await f.reopen();
      expect(ledgerFinality(store().read(account,f.hash)!)?.claim.finality.status).toBe("finalized");
      expect(store().revision(account)).toBe("2");
      expect(store().listReconciliation(account,null,1)).toEqual([]);
      expect(store().readSendHold(account)).toBeNull();
    } finally {scan.mockRestore(); await app.close(); await f.close();}
  });
  it.each([
    ["partialSwap","swap","start"], ["partialApproval","erc20_approval","confirm"],
  ] as const)("reads the exact %s original and reconciles its %s before exchange %s", async (name, kind, stage) => {
    const f = await createReceiptFixture(kind);
    const account = f.reference.account;
    const subject = {account,transactionHash:f.hash};
    const send = vi.fn(async () => transactionAttempt(f.deps.clock,Promise.resolve({status:"wallet_rejected"})));
    const app = createFixtureReviewApplication({
      preparation:{...f.deps,transactions:f.transactions},receiptInvocationPorts:f.invocationPorts,
      nativeUnitAuthority:f.nativeUnitAuthority,codec:f.codec,signingCodec:createSigningCodec(),
      walletRequests:{hasPendingRequest:()=>false,startRequest:send},ledger:f.database.transactionLedgerStore(),
    });
    try {
      const prepared = stage === "confirm" ? await app.exchange.start(f.input.request,signal) : undefined;
      installStoredRows(f,records[name],records.healthy);
      const transactionRead = vi.spyOn(f.transactions,"readTransaction");
      const original = {...records[name],requestComparison:"matched"};
      const healthy = {...records.healthy,requestComparison:"matched"};
      expect(original.inspection).toMatchObject({meta:{contractVersion:"2"},data:{
        metadataComplete:false,eventCoverage:"complete",effectComparison:"unavailable",finality:{status:"safe"},
      }});
      expect(app.activity.get(subject)).toEqual(original);
      expect(app.activity.list({account,cursor:null})).toEqual({account,records:[original,healthy],nextCursor:null});
      expect(transactionRead).not.toHaveBeenCalled();

      // The provider still reports the same event; only the auxiliary reads have recovered.
      if (kind === "swap") (f.receipt.logs[2] as {topics:string[]}).topics[1] = "0x"+"ab".repeat(32);
      else (f.receipt.logs[0] as {topics:string[]}).topics[2] = "0x"+"ab".repeat(20).padStart(64,"0");
      if (stage === "start") {
        expect((await app.exchange.start(f.input.request,signal)).state).toBe("ready_for_wallet_review");
        expect(send).not.toHaveBeenCalled();
      } else {
        if (prepared?.state !== "ready_for_wallet_review") throw Error("A ready exchange review is required.");
        expect(await app.exchange.confirm({review:prepared,initiatedBy:"cli"},signal)).toMatchObject({
          kind:"wallet_result",outcome:{status:"wallet_rejected"},
        });
        expect(send).toHaveBeenCalledTimes(1);
      }
      expect(transactionRead).toHaveBeenCalledTimes(1);
      const updated = app.activity.get(subject);
      expect(updated).toMatchObject({origin:original.origin,inspection:{meta:{contractVersion:"6"},data:{
        requestComparison:"matched",effectComparison:"mismatched",metadataComplete:true,finality:{status:"finalized"},
      }}});
      if (!updated?.inspection) throw Error("Expected a verified receipt.");
      const inspection = updated.inspection;
      expect(receiptApplicationContracts.get.parsePublicSuccess(subject,updated)).toEqual(updated);
      expect(() => receiptApplicationContracts.get.parsePublicSuccess(subject,{
        ...updated,inspection:{...inspection,data:{...inspection.data,effectComparison:"unavailable"}},
      })).toThrow();
      expect(app.activity.list({account,cursor:null}).records).toEqual([updated,healthy]);
    } finally {await app.close();await f.close();}
  });

  it.each(["available", "missing balance", "failed units"] as const)("records partial transfer coverage when auxiliary reads are %s", async details => {
    const f = await createReceiptFixture();
    const {account} = f.reference;
    try {
      installStoredRows(f,records.missingTransfer);
      expect(f.activity.get(account,f.hash)).toEqual(records.missingTransfer);
      expect(records.missingTransfer.inspection).toMatchObject({meta:{contractVersion:"2"},data:{
        effectComparison:"matched",eventCoverage:"complete",
      }});
      if (details === "missing balance") {
        vi.spyOn(f.deps.reads, "call").mockResolvedValueOnce({status:"reverted"});
      } else if (details === "failed units") {
        vi.spyOn(f.deps.reads, "readTokenDecimals").mockRejectedValue(new ChainOperationError("chain_response_unavailable"));
      }
      if (details !== "available") {
        const control = await f.activity.inspect(account,f.hash,signal);
        expect(control.record?.inspection).toEqual(records.missingTransfer.inspection);
        if (details === "missing balance") vi.mocked(f.deps.reads.call).mockResolvedValueOnce({status:"reverted"});
      }
      f.receipt.logs.push({...f.receipt.logs[0],logIndex:"0x3",data:"0x01"});
      const fresh = await f.activity.inspect(account,f.hash,signal);
      if (details === "failed units") {
        expect(fresh).toMatchObject({status:"unavailable",failure:{error:{code:"chain_response_unavailable"}}});
      } else {
        expect(fresh.status).toBe("observed");
      }
      expect(fresh.record).toMatchObject({inspection:{meta:{contractVersion:"6"},data:{
        requestComparison:"matched",effectComparison:"unavailable",eventCoverage:"unavailable",
        metadataComplete:details !== "failed units",
      }}});
      const data = fresh.record?.inspection?.data;
      if (data?.status !== "included") throw Error("An included receipt is required.");
      if (details === "missing balance") expect(data.postState.map(entry => entry.status)).toEqual(["unavailable","observed"]);
      if (details === "failed units") expect(data.postState).toEqual([]);
      await f.reopen();
      const stored = f.activity.get(account,f.hash)!;
      expect(stored).toEqual(fresh.record);
      expect(f.activity.list(account).records).toEqual([fresh.record]);
      const lines = transactionRecordSections(toActivityTransactionRecord(stored)).flatMap(section => section.lines);
      expect(lines).toContain("Request check: Matches. Effect check: Unavailable.");
      expect(lines).toContain("Relevant receipt logs could not all be decoded. Token amounts shown are based on decoded logs.");
    } finally {await f.close();}
  });

  it("records a decoded pool mismatch when previously observed ancillary values cannot be repeated", async () => {
    const f = await createReceiptFixture();
    const {account} = f.reference;
    try {
      installStoredRows(f,partialPoolMismatch);
      expect(f.activity.get(account,f.hash)?.inspection).toMatchObject({meta:{contractVersion:"2"},data:{
        effectComparison:"unavailable",metadataComplete:true,postState:[{status:"unavailable"},{status:"observed"}],
      }});
      (f.receipt.logs[2] as {topics:string[]}).topics[1] = "0x"+"ab".repeat(32);
      vi.spyOn(f.deps.reads,"readTokenDecimals").mockRejectedValue(new ChainOperationError("chain_response_unavailable"));
      expect(await f.activity.inspect(account,f.hash,signal)).toMatchObject({status:"unavailable",
        failure:{error:{code:"chain_response_unavailable"}}});
      await f.reopen();
      expect(f.activity.get(account,f.hash)?.inspection).toMatchObject({meta:{contractVersion:"6"},data:{
        eventCoverage:"complete",effectComparison:"mismatched",metadataComplete:false,postState:[],
      }});
    } finally {await f.close();}
  });

  it.each(["balance","units"] as const)("rejects conflicting %s observations even when another token read is missing", async kind => {
    const f = await createReceiptFixture();
    const {account} = f.reference;
    try {
      installStoredRows(f,records.missingTransfer);
      const reservation = reserveFixtureSend(f.activity,account);
      expect(() => f.activity.recordWalletTransaction(reservation,{
        reference:f.reference,transactionHash:f.hash,receivedAt:null,
      })).toThrow();
      const revision = f.activity.currentRevision(account);
      const generation = f.database.transactionLedgerStore().readSendHold(account);
      expect(generation).toBeTruthy();
      f.receipt.logs.push({...f.receipt.logs[0],logIndex:"0x3",data:"0x01"});
      if (kind === "balance") {
        vi.spyOn(f.deps.reads,"call").mockResolvedValueOnce({status:"reverted"})
          .mockResolvedValueOnce({status:"observed",value:f.codec.encodeParameters([{type:"uint256"}],[101n])});
      } else {
        vi.spyOn(f.deps.reads,"readTokenDecimals").mockResolvedValueOnce({status:"reverted"})
          .mockResolvedValueOnce({status:"observed",value:parseUnsignedDecimal("1")});
      }
      expect(await f.activity.inspect(account,f.hash,signal)).toMatchObject({status:"unavailable",
        failure:{error:{code:"source_inconsistent"}}});
      await f.reopen();
      expect(f.activity.get(account,f.hash)).toEqual(records.missingTransfer);
      expect(f.activity.currentRevision(account)).toBe(revision);
      expect(f.database.transactionLedgerStore().readSendHold(account)).toBe(generation);
    } finally {await f.close();}
  });
});

type ReadField = "units" | "balance" | "allowance";

// The ordinary receipt observed zero decimals, a raw balance of 100 and an ERC-20 allowance of 10.
function failAfterReading(f: Subject, field: ReadField, conflict: boolean) {
  if (field === "units") {
    vi.spyOn(f.deps.reads,"readTokenDecimals").mockResolvedValueOnce({status:"observed",value:parseUnsignedDecimal(conflict ? "1" : "0")})
      .mockRejectedValueOnce(new ChainOperationError("chain_response_unavailable"));
    return;
  }
  const word = (value: bigint) => ({status:"observed" as const,value:f.codec.encodeParameters([{type:"uint256"}],[value])});
  const call = vi.spyOn(f.deps.reads,"call");
  call.mockResolvedValueOnce(word(field === "balance" && conflict ? 101n : 100n));
  if (field === "allowance") call.mockResolvedValueOnce(word(conflict ? 11n : 10n));
  call.mockResolvedValueOnce({status:"reverted"});
}

describe("repeated observed Robinhood receipts", () => {
  it.each(["units", "balance", "balance before an allowance revert"] as const)(
    "checks %s when a reverted swap is read again as an ordinary receipt", async field => {
      const f = await createReceiptFixture();
      const {account} = f.reference;
      const inspect = () => f.activity.inspect(account, f.hash, signal);
      try {
        f.receive();
        f.receipt.status = "0x0";
        f.receipt.logs.length = 0;
        vi.spyOn(f.transactions, "finality").mockImplementationOnce(async (_, head) => ({status:"safe", head}));
        const first = (await inspect()).record!;
        expect(first.inspection).toMatchObject({meta:{contractVersion:"2"},data:{
          execution:"reverted", effectComparison:"not_executed", finality:{status:"safe"},
        }});
        const display = (row: TransactionLedgerRecord) => transactionRecordSections(toActivityTransactionRecord(row)).flatMap(s => s.lines);
        expect(display(first)).toContain("Balance: 100 USDG.");
        const reservation = reserveFixtureSend(f.activity, account);
        expect(() => f.activity.recordWalletTransaction(reservation, {reference:f.reference, transactionHash:f.hash, receivedAt:null})).toThrow();
        const store = f.database.transactionLedgerStore();
        const generation = store.readSendHold(account), revision = store.revision(account);
        expect(generation).not.toBeNull();
        if (field === "units") {
          vi.spyOn(f.deps.reads, "readTokenDecimals").mockResolvedValueOnce({status:"observed",value:parseUnsignedDecimal("1")});
        } else if (field === "balance") {
          vi.spyOn(f.deps.reads, "call").mockResolvedValueOnce({status:"observed",value:f.codec.encodeParameters([{type:"uint256"}],[987654321n])});
        } else {
          failAfterReading(f, "balance", true);
        }
        if (field === "balance before an allowance revert") {
          const events: string[] = [];
          await expect(f.activity.reconcileAccount(account, signal, event => events.push(event.kind))).rejects.toSatisfy(
            (error: unknown) => normalizeReceiptActivityFailure(error, signal).error.code === "source_inconsistent");
          expect(events).toEqual(["begin"]);
        } else {
          expect(await inspect()).toMatchObject({status:"unavailable",failure:{error:{code:"source_inconsistent"}}});
        }
        const reopened = await ProductDatabase.open(f.path, f.deps.clock.now());
        try {
          const persisted = reopened.transactionLedgerStore();
          expect(persisted.read(account, f.hash)).toEqual(first);
          expect(persisted.revision(account)).toBe(revision);
          expect(persisted.listReconciliation(account, null, 1)).toEqual([first]);
          expect(persisted.readSendHold(account)).toBe(generation);
        } finally {reopened.close();}

        if (field === "balance before an allowance revert") failAfterReading(f, "balance", false);
        expect((await inspect()).status).toBe("observed");
        await f.reopen();
        const saved = f.activity.get(account, f.hash)!;
        expect(saved.inspection?.data).toMatchObject({effectComparison:"not_executed"});
        expect(ledgerFinality(saved)?.claim.finality.status).toBe("finalized");
        expect(BigInt(f.activity.currentRevision(account))).toBe(BigInt(revision)+1n);
        expect(f.activity.sendHold(account)).toBe("clear");
        expect(f.database.transactionLedgerStore().listReconciliation(account, null, 1)).toEqual([]);
        if (field !== "balance before an allowance revert") expect(display(saved)).toContain("Balance: 100 USDG.");
      } finally {await f.close();}
    });

  it.each([
    {latestUnit:null, delayedUnit:"1", conflict:true},
    {latestUnit:null, delayedUnit:"0", conflict:false},
    {latestUnit:"1", delayedUnit:null, conflict:true},
    {latestUnit:"0", delayedUnit:null, conflict:false},
  ])("compares the start row with latest unit $latestUnit and delayed unit $delayedUnit", async ({latestUnit, delayedUnit, conflict}) => {
    const f = await createReceiptFixture();
    const {account} = f.reference;
    const inspect = () => f.activity.inspect(account, f.hash, signal);
    let enter!: () => void, resume!: () => void;
    const entered = new Promise<void>(resolve => {enter = resolve;});
    const gate = new Promise<void>(resolve => {resume = resolve;});
    let delayed: ReturnType<typeof inspect> | undefined;
    try {
      f.receive();
      let grade: "safe" | "finalized" = "safe";
      vi.spyOn(f.transactions, "finality").mockImplementation(async (_, head) => ({status:grade, head}));
      vi.spyOn(f.deps.reads, "call").mockResolvedValueOnce({status:"reverted"});
      const first = (await inspect()).record!;
      const lines = (row: TransactionLedgerRecord) => transactionRecordSections(toActivityTransactionRecord(row)).flatMap(s => s.lines);
      expect(first.inspection).toMatchObject({meta:{contractVersion:"6"}, data:{effectComparison:"unavailable",finality:{status:"safe"}}});
      expect(lines(first)).toContain("Sent: 10 USDG.");
      const units = vi.spyOn(f.deps.reads, "readTokenDecimals");
      units.mockImplementationOnce(async () => {
        enter(); await gate;
        return delayedUnit === null ? {status:"reverted"} : {status:"observed",value:parseUnsignedDecimal(delayedUnit)};
      });
      delayed = inspect();
      expect(await Promise.race([entered.then(() => true), delayed.then(() => false)])).toBe(true);
      units.mockResolvedValueOnce({status:"reverted"});
      expect((await inspect()).status).toBe("observed");
      expect(f.activity.get(account, f.hash)?.inspection?.data).toMatchObject({movements:[
        {amount:{decimals:{status:"unavailable"}}}, {amount:{decimals:{status:"available"}}},
      ]});
      if (latestUnit !== null) {
        units.mockResolvedValueOnce({status:"observed",value:parseUnsignedDecimal(latestUnit)});
        expect((await inspect()).status).toBe("observed");
      }
      const latest = f.activity.get(account, f.hash)!;
      if (latestUnit !== null) expect(lines(latest)).toContain(latestUnit === "1" ? "Sent: 1 USDG." : "Sent: 10 USDG.");
      const revision = f.activity.currentRevision(account);
      expect(f.database.transactionLedgerStore().listReconciliation(account, null, 1)).toEqual([latest]);
      grade = "finalized"; resume();
      const late = await delayed;
      if (conflict) expect(late).toMatchObject({status:"unavailable",failure:{error:{code:"source_inconsistent"}}});
      else expect(late.status).toBe("observed");
      await f.reopen();
      const saved = f.activity.get(account, f.hash)!;
      expect(f.activity.list(account).records).toEqual([saved]);
      expect(f.activity.sendHold(account)).toBe("clear");
      if (conflict) {
        expect(saved).toEqual(latest);
        expect(f.activity.currentRevision(account)).toBe(revision);
        expect(f.database.transactionLedgerStore().listReconciliation(account, null, 1)).toEqual([latest]);
      } else {
        expect(lines(saved)).toContain("Sent: 10 USDG.");
        expect(ledgerFinality(saved)?.claim.finality.status).toBe("finalized");
        expect(BigInt(f.activity.currentRevision(account))).toBe(BigInt(revision)+1n);
        expect(f.database.transactionLedgerStore().listReconciliation(account, null, 1)).toEqual([]);
      }
    } finally {resume(); try {await delayed;} finally {await f.close();}}
  });

  it.each(["units","balance","allowance"] as const)("compares %s even without a receipt version transition", async field => {
    const f = await createReceiptFixture();
    const {account} = f.reference;
    const inspect = () => f.activity.inspect(account,f.hash,signal);
    const store = () => f.database.transactionLedgerStore();
    try {
      f.receive();
      vi.spyOn(f.transactions,"finality").mockImplementationOnce(async (_,head) => ({status:"safe",head}));
      const first = (await inspect()).record!;
      expect(first.inspection).toMatchObject({meta:{contractVersion:"6"},data:{effectComparison:"matched",finality:{status:"safe"}}});
      const display = (row: TransactionLedgerRecord) => transactionRecordSections(toActivityTransactionRecord(row)).flatMap(s=>s.lines);
      expect(display(first)).toContain("Sent: 10 USDG.");
      const hold = reserveFixtureSend(f.activity,account);
      expect(() => f.activity.recordWalletTransaction(hold,{reference:f.reference,transactionHash:f.hash,receivedAt:null})).toThrow();
      const generation = store().readSendHold(account);
      expect(generation).not.toBeNull();
      const revision = store().revision(account);
      if (field === "units") vi.spyOn(f.deps.reads,"readTokenDecimals").mockResolvedValueOnce({status:"observed",value:parseUnsignedDecimal("1")});
      else {
        const call = vi.spyOn(f.deps.reads,"call");
        const value = (n: bigint) => ({status:"observed" as const,value:f.codec.encodeParameters([{type:"uint256"}],[n])});
        if (field === "allowance") call.mockResolvedValueOnce(value(100n));
        call.mockResolvedValueOnce(value(field === "balance" ? 101n : 11n));
      }
      expect(await inspect()).toMatchObject({status:"unavailable",failure:{error:{code:"source_inconsistent"}}});
      expect(f.activity.get(account,f.hash)).toEqual(first);
      expect(store().revision(account)).toBe(revision);
      expect(store().listReconciliation(account,null,1)).toEqual([first]);
      expect(store().readSendHold(account)).toBe(generation);
      expect((await inspect()).status).toBe("observed");
      await f.reopen();
      const saved = f.activity.get(account,f.hash)!;
      expect(display(saved)).toContain("Sent: 10 USDG.");
      expect(saved.inspection?.data).toMatchObject({effectComparison:"matched"});
      expect(ledgerFinality(saved)?.claim.finality.status).toBe("finalized");
      expect(BigInt(store().revision(account))).toBe(BigInt(revision)+1n);
      expect(store().listReconciliation(account,null,1)).toEqual([]);
      expect(store().readSendHold(account)).toBeNull();
    } finally {await f.close();}
  });
});

describe("partial reads during an ordinary receipt upgrade", () => {
  it.each(["units","balance","allowance"] as const)("checks the observed %s before advancing finality or releasing a hold", async field => {
    const f = await createReceiptFixture();
    const {account} = f.reference;
    try {
      installStoredRows(f,safeSwap);
      const store = () => f.database.transactionLedgerStore();
      expect(store().listReconciliation(account,null,1)).toEqual([safeSwap]);
      expect(safeSwap.inspection).toMatchObject({meta:{contractVersion:"2"},data:{effectComparison:"matched",finality:{status:"safe"}}});
      const reservation = reserveFixtureSend(f.activity,account);
      expect(() => f.activity.recordWalletTransaction(reservation,{reference:f.reference,transactionHash:f.hash,receivedAt:null})).toThrow();
      const hold = store().readSendHold(account);
      expect(f.activity.sendHold(account)).toBe("known_hash");
      const revision = f.activity.currentRevision(account);
      f.receipt.logs.push({...f.receipt.logs[0],logIndex:"0x3",data:"0x01"});

      failAfterReading(f,field,true);
      expect(await f.activity.inspect(account,f.hash,signal)).toMatchObject({status:"unavailable",failure:{error:{code:"source_inconsistent"}}});
      expect(f.activity.get(account,f.hash)).toEqual(safeSwap);
      expect(f.activity.currentRevision(account)).toBe(revision);
      expect(store().readSendHold(account)).toBe(hold);
      expect(store().listReconciliation(account,null,1)).toEqual([safeSwap]);

      failAfterReading(f,field,false);
      const compatible = await f.activity.inspect(account,f.hash,signal);
      if (field === "units") expect(compatible).toMatchObject({status:"unavailable",failure:{error:{code:"chain_response_unavailable"}}});
      else expect(compatible.status).toBe("observed");
      await f.reopen();
      const saved = f.activity.get(account,f.hash);
      expect(saved?.inspection).toMatchObject({meta:{contractVersion:"6"},data:{
        effectComparison:"unavailable",eventCoverage:"unavailable",finality:{status:"finalized"},
        ...(field === "units" ? {unitsObservationId:null,postState:[]} : {postState:[{status:"unavailable"},{status:"observed"}]}),
      }});
      expect(f.activity.list(account).records).toEqual([saved]);
      expect(store().listReconciliation(account,null,1)).toEqual([]);
      expect(store().readSendHold(account)).toBeNull();
    } finally {await f.close();}
  });

  it("blocks a new exchange review when reconciliation sees a contradictory partial balance", async () => {
    const f = await createReceiptFixture();
    const send = vi.fn(async () => transactionAttempt(f.deps.clock,Promise.resolve({status:"wallet_rejected"})));
    const app = createFixtureReviewApplication({
      preparation:{...f.deps,transactions:f.transactions},receiptInvocationPorts:f.invocationPorts,
      nativeUnitAuthority:f.nativeUnitAuthority,codec:f.codec,signingCodec:createSigningCodec(),
      walletRequests:{hasPendingRequest:()=>false,startRequest:send},ledger:f.database.transactionLedgerStore(),
    });
    try {
      installStoredRows(f,safeSwap);
      f.receipt.logs.push({...f.receipt.logs[0],logIndex:"0x3",data:"0x01"});
      failAfterReading(f,"balance",true);
      expect(await app.exchange.start(f.input.request,signal)).toMatchObject({state:"blocked",failure:{error:{code:"source_inconsistent"}}});
      expect(f.activity.get(f.reference.account,f.hash)).toEqual(safeSwap);
      failAfterReading(f,"balance",false);
      expect(await app.exchange.start(f.input.request,signal)).toMatchObject({state:"ready_for_wallet_review"});
      expect(send).not.toHaveBeenCalled();
    } finally {await app.close();await f.close();}
  });

  it.each([
    ["starting unit",true], ["starting unit",false],
    ["latest balance",true], ["latest balance",false],
  ] as const)("compares a late read with the %s (conflicting value: %s)", async (source,conflict) => {
    const f = await createReceiptFixture();
    const {account} = f.reference;
    let entered!: () => void, resume!: () => void;
    const waiting = new Promise<void>(resolve => {entered=resolve;});
    const gate = new Promise<void>(resolve => {resume=resolve;});
    let slow: ReturnType<typeof f.activity.inspect> | undefined;
    try {
      if (source === "starting unit") {
        installStoredRows(f,records.missingTransfer);
        f.receipt.logs.push({...f.receipt.logs[0],logIndex:"0x3",data:"0x01"});
        // The late read knows both units. The intervening receipt cannot supply either.
        vi.spyOn(f.deps.reads,"readTokenDecimals")
          .mockResolvedValueOnce({status:"observed",value:parseUnsignedDecimal(conflict ? "1" : "0")})
          .mockImplementationOnce(async () => {entered();await gate;return {status:"observed",value:parseUnsignedDecimal("0")};})
          .mockRejectedValueOnce(new ChainOperationError("chain_response_unavailable"));
      } else {
        installStoredRows(f,partialPoolMismatch);
        (f.receipt.logs[2] as {topics:string[]}).topics[1] = "0x"+"ab".repeat(32);
        // Only the intervening receipt records this balance. The late read loses its allowance.
        vi.spyOn(f.deps.reads,"call")
          .mockResolvedValueOnce({status:"observed",value:f.codec.encodeParameters([{type:"uint256"}],[conflict ? 101n : 100n])})
          .mockImplementationOnce(async () => {entered();await gate;return {status:"reverted"};});
      }
      slow = f.activity.inspect(account,f.hash,signal);
      expect(await Promise.race([waiting.then(()=>true),slow.then(()=>false)])).toBe(true);
      const winner = await f.activity.inspect(account,f.hash,signal);
      expect(winner.record?.inspection).toMatchObject({meta:{contractVersion:"6"},data:source === "starting unit"
        ? {unitsObservationId:null,effectComparison:"unavailable"} : {effectComparison:"mismatched",postState:[
          {status:"observed",balance:{raw:"100"}},{status:"observed"},
        ]}});
      const revision = f.activity.currentRevision(account);
      resume();
      const late = await slow;
      if (conflict) expect(late).toMatchObject({status:"unavailable",failure:{error:{code:"source_inconsistent"}}});
      else expect(late.status).toBe("observed");
      await f.reopen();
      const stored = f.activity.get(account,f.hash);
      if (!conflict && source === "starting unit") {
        expect(stored?.inspection?.data).toMatchObject({movements:[
          {amount:{decimals:{status:"available",value:"0"}}},{amount:{decimals:{status:"available",value:"0"}}},
        ]});
      } else {
        expect(stored).toEqual(winner.record);
        expect(f.activity.currentRevision(account)).toBe(revision);
      }
    } finally {resume();try {await slow;} finally {await f.close();}}
  });
});
