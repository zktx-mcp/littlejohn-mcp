import { describe, expect, it } from "vitest";
import { normalizeIncludedTransaction } from "../../src/chain/normalization.js";
import { admitFlatCallTrace } from "../../src/receipt-activity/flat-call-trace.js";
import { receiptActivityFailureCode } from "../../src/receipt-activity/errors.js";
import { ethereumMainnetId } from "../../src/registry/client.js";

const sender = "0x" + "11".repeat(20);
const router = "0x" + "22".repeat(20);
const manager = "0x" + "33".repeat(20);
const created = "0x" + "44".repeat(20);
const identityPrecompile = "0x" + "0".repeat(39) + "4";
const hash = "0x" + "aa".repeat(32);
const blockHash = "0x" + "bb".repeat(32);
const position = { blockHash, blockNumber: "0x64", transactionIndex: "0x1" };
const included = normalizeIncludedTransaction(
  { ...position, hash, chainId: "0x1", nonce: "0x1", from: sender, to: router, type: "0x2", value: "0xa",
    gas: "0x186a0", maxPriorityFeePerGas: "0x1", maxFeePerGas: "0x3", accessList: [], input: "0xabcdef" },
  { ...position, transactionHash: hash, from: sender, to: router, type: "0x2", status: "0x1",
    cumulativeGasUsed: "0x12000", gasUsed: "0x9500", effectiveGasPrice: "0x2", contractAddress: null, logs: [] },
  { hash: blockHash, number: "0x64", timestamp: "0x692c0000", transactions: ["0x" + "cc".repeat(32), hash] },
  ethereumMainnetId,
);

const identity = { blockHash, blockNumber: 100, transactionHash: hash, transactionPosition: 1 };
const call = (traceAddress: number[], subtraces: number, from: string, to: string, value: string, callType = "call") => ({
  ...identity, type: "call", traceAddress, subtraces,
  action: { callType, from, to, value, input: "0x", gas: "0x1000" },
  result: { gasUsed: "0x10", output: "0x" },
});
const root = (children: number) => {
  const frame = call([], children, sender, router, "0xa");
  return { ...frame, action: { ...frame.action, gas: "0x186a0", input: "0xabcdef" },
    result: { gasUsed: "0x9500", output: "0x" } };
};
const creation = (traceAddress: number[], subtraces: number) => ({
  ...identity, type: "create", traceAddress, subtraces,
  action: { creationMethod: "create2", from: router, value: "0x1", gas: "0x1000", init: "0x00" },
  result: { gasUsed: "0x10", code: "0x00", address: created },
});
const selfdestruct = (traceAddress: number[], from: string, to: string) => ({
  ...identity, type: "suicide", traceAddress, subtraces: 0,
  action: { address: from, refundAddress: to, balance: "0x1" },
});

function expectInconsistent(trace: unknown) {
  let code: string | undefined;
  try { admitFlatCallTrace(trace, included); }
  catch (error) { code = receiptActivityFailureCode(error); }
  expect(code).toBe("source_inconsistent");
}

describe("included Ethereum native transfer traces", () => {
  it("keeps a pool deposit and its separate refund in execution order, excluding outer value and gas", () => {
    const report = admitFlatCallTrace([
      root(1), call([0], 1, router, manager, "0x0"), call([0, 0], 2, manager, router, "0x0"),
      call([0, 0, 0], 0, router, manager, "0xa"), call([0, 0, 1], 1, router, manager, "0x0"),
      call([0, 0, 1, 0], 0, manager, sender, "0x3"),
    ], included);
    expect(report).toEqual({ block: included.block, transactionHash: hash, transfers: [
      { transferIndex: 3, from: router, to: manager, wei: "10" },
      { transferIndex: 5, from: manager, to: sender, wei: "3" },
    ] });
  });

  it("keeps positive ordinary calls to precompiles and through delegated code, excluding inherited value", () => {
    expect(admitFlatCallTrace([
      root(3), call([0], 1, router, manager, "0xa", "delegatecall"),
      call([0, 0], 0, router, sender, "0x20000000000001"),
      call([1], 0, router, identityPrecompile, "0x2"),
      call([2], 0, router, manager, "0xa", "callcode"),
    ], included)?.transfers).toEqual([
      { transferIndex: 2, from: router, to: sender, wei: "9007199254740993" },
      { transferIndex: 3, from: router, to: identityPrecompile, wei: "2" },
    ]);
  });

  it("drops a rolled-back subtree including its successful descendants and preserves the next sibling", () => {
    const failed = { ...call([0], 1, router, manager, "0xa"), error: "execution reverted" };
    expect(admitFlatCallTrace([
      root(3), failed, call([0, 0], 0, manager, sender, "0x8"),
      { ...creation([1], 0), result: null, error: "insufficient balance for transfer" },
      call([2], 0, router, sender, "0x2"),
    ], included)?.transfers).toEqual([{ transferIndex: 4, from: router, to: sender, wei: "2" }]);
  });

  it("accounts for creation and destruction endowments and distinguishes self-transfer from a burn", () => {
    expect(admitFlatCallTrace([
      root(2), creation([0], 1), selfdestruct([0, 0], created, manager), selfdestruct([1], router, router),
    ], included)?.transfers).toEqual([
      { transferIndex: 1, from: router, to: created, wei: "1" },
      { transferIndex: 2, from: created, to: manager, wei: "1" },
    ]);
    expect(admitFlatCallTrace([root(1), creation([0], 1), selfdestruct([0, 0], created, created)], included)).toBeNull();
  });

  it("distinguishes an empty set of movements from unavailable, truncated and unknown trace coverage", () => {
    expect(admitFlatCallTrace([root(0)], included)?.transfers).toEqual([]);
    expect(admitFlatCallTrace([], included)).toBeNull();
    expect(admitFlatCallTrace(null, included)).toBeNull();
    expect(admitFlatCallTrace([root(2), call([0], 0, router, manager, "0xa")], included)).toBeNull();
    const unknown = { ...call([0], 0, router, manager, "0x0"), type: "unknown" };
    expect(admitFlatCallTrace([root(1), unknown], included)).toBeNull();
    expectInconsistent([root(2), unknown, { ...call([1], 0, router, sender, "0x0"), blockNumber: 99 }]);
  });

  it("rejects changes to any one observed inclusion field on an internal frame", () => {
    const leg = call([0], 0, router, manager, "0xa");
    for (const changed of [
      { blockHash: "0x" + "dd".repeat(32) }, { blockNumber: 101 }, { transactionHash: "0x" + "ee".repeat(32) },
      { transactionPosition: 0 },
    ]) expectInconsistent([root(1), { ...leg, ...changed }]);
  });

  it("rejects a root with another sender, target, call type, calldata, value, gas limit, gas used or status", () => {
    const r = root(0);
    for (const changed of [
      { from: manager }, { to: manager }, { callType: "staticcall" }, { input: "0xabcdee" }, { value: "0x9" }, { gas: "0x186a1" },
    ]) expectInconsistent([{ ...r, action: { ...r.action, ...changed } }]);
    expectInconsistent([{ ...r, result: { ...r.result, gasUsed: "0x9501" } }]);
    expectInconsistent([{ ...r, error: "execution reverted" }]);
  });

  it("rejects disconnected, reordered and duplicate frames and calls outside their parent's execution address", () => {
    const first = call([0], 1, router, manager, "0xa");
    const inner = call([0, 0], 0, manager, sender, "0x2");
    const last = call([1], 0, router, sender, "0x0");
    expectInconsistent([root(2), first, last, inner]);
    expectInconsistent([root(2), first, inner, { ...last, traceAddress: [0] }]);
    expectInconsistent([root(0), last]);
    expectInconsistent([root(2), first, { ...inner, action: { ...inner.action, from: router } }, last]);
  });

  it("rejects failed evidence dressed as success and a value transfer inside a static call", () => {
    const leg = call([0], 0, router, manager, "0xa");
    expectInconsistent([root(1), { ...leg, result: null }]);
    expectInconsistent([root(1), { ...leg, result: {} }]);
    expectInconsistent([root(1), call([0], 1, router, manager, "0x0", "staticcall"), call([0, 0], 0, manager, sender, "0x2")]);
  });
});
