import {describe, expect, it} from "vitest";
import {canFundDynamicFeeRequest} from "../../src/evm/transaction-request.js";
import {admitReceiptInspection,toActivityTransactionRecord} from "../../src/receipt-activity/contracts.js";
import {transactionRecordSections, transactionSectionsText} from "../../src/interfaces/exchange-presentation.js";
import {ethereumUsdc} from "../../src/registry/client.js";
import {createNativeReceiptFixture, manager, router, type NativeReceiptCase} from "./native-swap-fixture.js";

const cases: NativeReceiptCase[] = [
  {name: "preserves a proven refund shortfall when only the allowance is unavailable", direction: "input", settlement: 7, final: 2,
    allowanceUnavailable: true, result: "mismatched"},
  {name: "preserves a proven routed payout shortfall when only the allowance is unavailable", direction: "output", settlement: 7, final: 6,
    allowanceUnavailable: true, result: "mismatched"},
  {name: "keeps an otherwise matching refund incomplete without allowance coverage", direction: "input", settlement: 8, final: 2,
    allowanceUnavailable: true, result: "unavailable"},
  {name: "keeps an otherwise matching payout incomplete without allowance coverage", direction: "output", settlement: 7, final: 7,
    allowanceUnavailable: true, result: "unavailable"},
  {name: "settles 7, independently refunds 2 of 10", direction: "input", settlement: 7, final: 2, result: "mismatched"},
  {name: "settles 8 with the same prepayment, quote and refund", direction: "input", settlement: 8, final: 2, result: "matched"},
  {name: "keeps the pool log distinct from actual settlement", direction: "input", settlement: 8, final: 2, eventNative: 7, result: "mismatched"},
  {name: "refunds the full 3 after settling 7", direction: "input", settlement: 7, final: 3, result: "matched"},
  {name: "refunds 3 to a different address", direction: "input", settlement: 7, final: 3, wrongRecipient: true, result: "mismatched"},
  {name: "has no transaction-specific refund coverage", direction: "input", settlement: 7, final: 3, missing: true, result: "unavailable"},
  {name: "pays the full 7 through the router", direction: "output", settlement: 7, final: 7, result: "matched"},
  {name: "does not attribute a preceding router-funded payout to a later pool release", direction: "output",
    settlement: 7, final: 7, reverseTransfers: true, result: "mismatched"},
  {name: "pays 6 of 7 through the router despite meeting the minimum", direction: "output", settlement: 7, final: 6, result: "mismatched"},
  {name: "pays a different final recipient", direction: "output", settlement: 7, final: 7, wrongRecipient: true, result: "mismatched"},
  {name: "observes no final transfer with complete coverage", direction: "output", settlement: 7, final: 0, result: "mismatched"},
  {name: "lacks final payout coverage", direction: "output", settlement: 7, final: 7, missing: true, result: "unavailable"},
  {name: "observes one direct payment without double counting it", direction: "output", settlement: 7, final: 7, direct: true, result: "matched"},
  {name: "settles an exact ETH input with no unused value", direction: "input", settlement: 10, final: 0, exactNative: true, result: "matched"},
  {name: "delivers the exact ETH output directly", direction: "output", settlement: 6, final: 6, direct: true, exactNative: true, result: "matched"},
  {name: "changes only the gas used", direction: "input", settlement: 8, final: 2, gas: 22000, result: "matched"},
];

describe("Ethereum swap receipt effects with an independently supplied local source", () => {
  it("reserves the native prepayment and the maximum fee together, including a fee-only replacement", () => {
    expect(canFundDynamicFeeRequest("110", "10", "10", "10")).toBe(true);
    expect(canFundDynamicFeeRequest("110", "10", "10", "11")).toBe(false);
    expect(canFundDynamicFeeRequest("120", "10", "10", "11")).toBe(true);
  });
  it.each(cases)("$name", async sample => {
    const test = await createNativeReceiptFixture(sample);
    const {activity,account,hash,reference} = test;
    try {
      const lookup = await activity.inspect(account,hash,new AbortController().signal);
      if (lookup.status !== "observed") throw new Error(JSON.stringify(lookup.failure));
      const saved = activity.get(account,hash)!;
      const replay = admitReceiptInspection({account, transactionHash:hash, reference},saved.inspection!);
      expect(replay.data).toMatchObject({execution:"success", requestComparison:"matched", effectComparison:sample.result,
        fees:{amount:{raw:String((sample.gas ?? 21000)*5)}}});
      if (sample.allowanceUnavailable) expect(replay.data).toMatchObject({postState:[{status:"unavailable",token:ethereumUsdc.address}]});
      expect(replay.evidence.sources.some(s=>s.purpose==="receipt_native_transfers")).toBe(!sample.missing);
      const text = transactionSectionsText(transactionRecordSections(toActivityTransactionRecord(saved)));
      expect(text).toContain(`Gas charged: ${sample.gas ?? 21000} at 5 wei/gas.`);
      if (sample.missing) {
        expect(text).toContain("Transaction-specific ETH movements are unavailable.");
      } else if (sample.direction === "input") {
        expect(text).toContain(`Pool settlement: ${router} → ${manager}, ${sample.settlement} wei.`);
        if (sample.final && !sample.wrongRecipient) {
          expect(text).toContain(`ETH refund: ${router} → ${account.address}, ${sample.final} wei.`);
        }
      } else if (!sample.direct) {
        expect(text).toContain(`Pool release to Router: ${manager} → ${router}, ${sample.settlement} wei.`);
        if (sample.final && !sample.wrongRecipient) {
          expect(text).toContain(`Final ETH payout: ${router} → ${account.address}, ${sample.final} wei.`);
        }
      }
    } finally {await test.close();}
  });
});
