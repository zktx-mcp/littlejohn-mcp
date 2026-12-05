import {BlockIdentities} from "../../src/chain/block-identities.js";
import {describe, expect, it, vi} from "vitest";
import {parseEvmAddress} from "../../src/evm/identities.js";
import {parseHash32} from "../../src/core/index.js";
import {keccak256FromUtf8} from "../../src/evm/keccak256.js";
import {transactionRecordSections} from "../../src/interfaces/exchange-presentation.js";
import {admitReceiptInspection, toActivityTransactionRecord} from "../../src/receipt-activity/contracts.js";
import {createReceiptFixture} from "./fixture.js";

const warning = "Relevant receipt logs could not all be decoded. Token amounts shown are based on decoded logs.";
const transfer = keccak256FromUtf8("Transfer(address,address,uint256)");

describe("Robinhood receipt log coverage", () => {
  it("issues the observed-action profile from the decoded call and binds its version to the quantity evidence", async () => {
    const f = await createReceiptFixture();
    const input = {account:f.reference.account, transactionHash:f.hash, reference:null};
    try {
      const result = await f.activity.inspect(input.account, input.transactionHash, new AbortController().signal);
      const receipt = result.record?.inspection;
      if (!receipt || receipt.data.status !== "included") throw new Error("Expected an included receipt.");
      expect(receipt).toMatchObject({meta:{contractVersion:"6"}, data:{requestComparison:"unavailable", effectComparison:"unavailable"}});
      expect(admitReceiptInspection(input, receipt)).toEqual(receipt);
      expect(() => admitReceiptInspection(input, {...receipt, meta:{...receipt.meta, contractVersion:"2"}})).toThrow();
    } finally {await f.close();}
  });

  it("binds the displaced sender to the observed receipt", async () => {
    const f = await createReceiptFixture();
    const signal = new AbortController().signal;
    const input = {account:f.reference.account, transactionHash:f.hash, reference:null};
    try {
      const first = await f.deps.chainInvocations.run(signal, ctx => f.transactions.readTransaction(ctx, f.hash, new BlockIdentities(input.account.chainId)));
      if (first.status !== "included") throw new Error("Expected the original inclusion.");
      vi.spyOn(f.transactions, "readTransaction").mockResolvedValue({status:"reorged", transaction:first.value.transaction,
        canonicalBlock:{...first.value.block, blockHash:parseHash32("0x"+"e9".repeat(32))}});
      const result = await f.activity.inspect(input.account, input.transactionHash, signal);
      const receipt = result.record?.inspection;
      if (!receipt || receipt.data.status !== "reorged") throw new Error("Expected a displaced transaction.");
      expect(receipt).toMatchObject({meta:{contractVersion:"6"}, data:{actualSender:input.account.address}});
      expect(admitReceiptInspection(input, receipt)).toEqual(receipt);
      const changed = {...receipt.data, actualSender:parseEvmAddress("0x"+"46".repeat(20))};
      expect(() => admitReceiptInspection(input, {...receipt, data:changed})).toThrow();
      const {actualSender, ...withoutSender} = receipt.data;
      expect(actualSender).toBe(input.account.address);
      expect(() => admitReceiptInspection(input, {...receipt, data:withoutSender})).toThrow();
      expect(() => admitReceiptInspection(input, {...receipt, data:withoutSender,
        meta:{...receipt.meta, contractVersion:"2"}})).toThrow();
    } finally {await f.close();}
  });

  it("keeps an ordinary transfer outside the reviewed deployment on the general receipt contract", async () => {
    const f = await createReceiptFixture();
    const input = {account:f.reference.account, transactionHash:f.hash, reference:null};
    try {
      const to = parseEvmAddress("0x"+"46".repeat(20));
      f.tx.to = to;
      f.receipt.to = to;
      const result = await f.activity.inspect(input.account, input.transactionHash, new AbortController().signal);
      const receipt = result.record?.inspection;
      expect(receipt).toMatchObject({meta:{contractVersion:"2"}, data:{conditions:null}});
      expect(admitReceiptInspection(input, receipt)).toEqual(receipt);
    } finally {await f.close();}
  });

  it.each([
    {subject: "input", index: 0, partial: true},
    {subject: "output", index: 1, partial: true},
    {subject: "unrelated token", index: 0, partial: false},
    {subject: "unrelated event", index: 0, partial: false},
  ])("scopes an undecodable log to its emitter and event ($subject)", async ({subject, index, partial}) => {
    const f = await createReceiptFixture();
    try {
      f.receive();
      const original = f.receipt.logs[index] as {address: string; topics: string[]};
      f.receipt.logs.push({...original, logIndex: "0x3", data: "0x01",
        address: subject === "unrelated token" ? "0x1111111111111111111111111111111111111111" : original.address,
        topics: subject === "unrelated event" ? [keccak256FromUtf8("Other(uint256)")] : original.topics});
      const result = await f.activity.inspect(f.reference.account, f.hash, new AbortController().signal);
      expect(result.status).toBe("observed");
      await f.reopen();
      const record = f.activity.get(f.reference.account, f.hash)!;
      expect(f.activity.list(f.reference.account).records).toEqual([record]);
      expect(record.inspection?.data).toMatchObject({
        status: "included", execution: "success", requestComparison: "matched",
        eventCoverage: partial ? "unavailable" : "complete", effectComparison: partial ? "unavailable" : "matched",
        fees: {amount: {raw: "105000"}},
        movements: expect.arrayContaining([
          expect.objectContaining({direction: "sent", amount: expect.objectContaining({raw: "10"})}),
          expect.objectContaining({direction: "received", amount: expect.objectContaining({raw: "20"})}),
        ]),
      });
      const sections = transactionRecordSections(toActivityTransactionRecord(record));
      const amounts = sections.find(section => section.lines.some(line => line.startsWith("Received:")))!;
      expect(amounts.lines.includes(warning)).toBe(partial);
    } finally { await f.close(); }
  });

  it.each(["swap", "erc20_approval", "permit2_approval"] as const)("retains a proven %s mismatch despite an undecodable transfer", async kind => {
    const f = await createReceiptFixture(kind);
    try {
      f.receive();
      const conflict = "ab".repeat(kind === "swap" ? 32 : 20);
      const event = f.receipt.logs[kind === "swap" ? 2 : 0] as {topics: string[]};
      const spenderTopic = kind === "permit2_approval" ? 3 : 2;
      event.topics[kind === "swap" ? 1 : spenderTopic] = "0x" + conflict.padStart(64, "0");
      const tokenLog = f.receipt.logs[0] as {address: string; topics: string[]};
      const conditions = f.original.expectedEffect;
      f.receipt.logs.push({...tokenLog, logIndex: "0x3", data: "0x01", topics: [transfer, ...tokenLog.topics.slice(1,3)],
        address: conditions.kind === "swap" ? conditions.tokenIn : conditions.token});
      const result = await f.activity.inspect(f.reference.account, f.hash, new AbortController().signal);
      const record = result.record!;
      const identity = kind === "swap" ? {kind, poolId: "0x" + conflict} : {kind, spender: "0x" + conflict};
      expect(result.status).toBe("observed");
      expect(record.inspection?.data).toMatchObject({eventCoverage: "unavailable", effectComparison: "mismatched", events: [identity]});
      const lines = transactionRecordSections(toActivityTransactionRecord(record)).flatMap(section => section.lines);
      expect(lines).toContain(warning);
      expect(lines).toContain("Request check: Matches. Effect check: Does not match.");
      expect(lines.some(line => line.toLowerCase().includes("0x" + conflict))).toBe(true);
    } finally { await f.close(); }
  });

  it.each(["reviewed", "other"] as const)("checks an approval's %s token movement with a partial reviewed-token transfer", async asset => {
    const f = await createReceiptFixture("erc20_approval");
    try {
      f.receive();
      const approval = f.receipt.logs[0] as {address: string; topics: string[]};
      const movement = {...approval, topics: [transfer, ...approval.topics.slice(1)], logIndex: "0x1",
        address: asset === "reviewed" ? approval.address : "0x" + "cd".repeat(20), data: "0x" + "1".padStart(64, "0")};
      f.receipt.logs.push(movement, {...movement, address: approval.address, logIndex: "0x2", data: "0x01"});
      const result = await f.activity.inspect(f.reference.account, f.hash, new AbortController().signal);
      expect(result).toMatchObject({status: "observed", record: {inspection: {data: {
        eventCoverage: "unavailable", effectComparison: asset === "reviewed" ? "unavailable" : "mismatched",
        movements: [{direction: "sent", amount: {asset: {address: movement.address}, raw: "1"}}],
      }}}});
    } finally { await f.close(); }
  });
});

describe("Robinhood receipt evidence on repeated lookup", () => {
  it("rejects a changed PoolId when a missing transfer is recovered", async () => {
    const f = await createReceiptFixture();
    const {account} = f.reference;
    const inspect = () => f.activity.inspect(account, f.hash, new AbortController().signal);
    try {
      f.receive();
      const swap = f.receipt.logs[2] as {topics: string[]};
      const reviewedPool = swap.topics[1]!;
      const observedPool = "0x" + "ab".repeat(32);
      swap.topics[1] = observedPool;
      const transferLog = {...f.receipt.logs[0], logIndex: "0x3", data: "0x01"};
      f.receipt.logs.push(transferLog);
      const first = await inspect();
      expect(first.record?.inspection?.data).toMatchObject({
        effectComparison: "mismatched", eventCoverage: "unavailable", events: [{poolId: observedPool}],
      });
      const revision = f.activity.currentRevision(account);

      transferLog.data = "0x" + "00".repeat(32);
      swap.topics[1] = reviewedPool;
      expect(await inspect()).toMatchObject({status: "unavailable", failure: {error: {code: "source_inconsistent"}}});
      await f.reopen();
      expect(f.activity.currentRevision(account)).toBe(revision);
      expect(f.activity.get(account, f.hash)).toEqual(first.record);

      swap.topics[1] = observedPool;
      const recovery = await inspect();
      expect(recovery).toMatchObject({status: "observed", record: {inspection: {data: {
        effectComparison: "mismatched", eventCoverage: "complete", events: [{poolId: observedPool}],
      }}}});
    } finally { await f.close(); }
  });

  it("preserves the sequence and multiplicity of decoded events as coverage changes", async () => {
    const f = await createReceiptFixture();
    const {account} = f.reference;
    const [sent, received, swap] = f.receipt.logs;
    const topics = (swap as {topics: string[]}).topics;
    const inspect = (pools: string[], complete: boolean) => {
      const events = pools.map((pool, index) => ({...swap, logIndex: "0x" + (index + 2).toString(16),
        topics: [topics[0], pool, topics[2]]}));
      f.receipt.logs.splice(0, f.receipt.logs.length, sent!, received!, ...events, {...sent,
        logIndex: "0x" + (events.length + 2).toString(16), data: complete ? "0x" + "00".repeat(32) : "0x01"});
      return f.activity.inspect(account, f.hash, new AbortController().signal);
    };
    try {
      const a = "0x" + "aa".repeat(32), b = "0x" + "bb".repeat(32), c = "0x" + "cc".repeat(32);
      const first = await inspect([a,b,a], false);
      expect(first.record?.inspection?.data).toMatchObject({eventCoverage: "unavailable",
        events: [{poolId:a}, {poolId:b}, {poolId:a}]});
      const revision = f.activity.currentRevision(account);
      expect((await inspect([a,b], false)).record).toEqual(first.record);
      for (const changed of [[a,b], [a,a,b]]) {
        expect(await inspect(changed, true)).toMatchObject({status:"unavailable", failure:{error:{code:"source_inconsistent"}}});
      }
      expect(f.activity.currentRevision(account)).toBe(revision);

      const recoveredPools = [a,c,b,a];
      const recoveredEvents = recoveredPools.map(poolId => ({poolId}));
      expect((await inspect(recoveredPools, false)).record?.inspection?.data).toMatchObject({
        eventCoverage:"unavailable", events:recoveredEvents});
      const full = await inspect(recoveredPools, true);
      expect(full.record?.inspection?.data).toMatchObject({eventCoverage:"complete", events:recoveredEvents});
      expect((await inspect(recoveredPools, false)).record).toEqual(full.record);
      expect(await inspect([...recoveredPools,b], false)).toMatchObject({
        status:"unavailable", failure:{error:{code:"source_inconsistent"}}});
      expect(f.activity.list(account).records).toEqual([full.record]);
    } finally { await f.close(); }
  });
});
