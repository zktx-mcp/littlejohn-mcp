import { z } from "zod";
import { rpcResponseByteLimit } from "../chain/limits.js";
import {
  normalizeRpcAddress, normalizeRpcBytes, normalizeRpcHash, rpcQuantityToUnsignedDecimal,
  type NormalizedIncludedTransaction,
} from "../chain/normalization.js";
import { canonicalJsonArrayLengthLimit, captureCanonicalJson } from "../core/index.js";
import type { EvmAddress } from "../evm/identities.js";
import { ethereumMainnetId } from "../registry/client.js";
import { ReceiptActivityError } from "./errors.js";
import type { NativeSwapReceipt } from "./native-swap.js";

const integer = z.number().int().nonnegative().safe();
const object = z.record(z.string(), z.unknown());
const frameSchema = z.object({
  type: z.string(), action: object, result: object.nullish(), error: z.string().min(1).optional(),
  transactionHash: z.string(), blockHash: z.string(), blockNumber: integer, transactionPosition: integer,
  traceAddress: z.array(integer), subtraces: integer,
});
type Frame = z.infer<typeof frameSchema>;
type Report = NonNullable<NativeSwapReceipt["transfers"]>;
type Leg = Report["transfers"][number];

interface Scope {
  address?: EvmAddress;
  reverted: boolean;
  readOnly: boolean;
  nextChild: number;
  children: number;
}

const inconsistent = (): never => { throw new ReceiptActivityError("source_inconsistent"); };

// Every row contains two complete 0x-prefixed hashes before its other fields.
const maxFrames = Math.floor(rpcResponseByteLimit / (2 * 66));

function checkRoot(frame: Frame, included: NormalizedIncludedTransaction): void {
  const { transaction, receipt } = included;
  const a = frame.action;
  if (frame.type !== "call" || a["callType"] !== "call" || transaction.recipient.kind !== "call" ||
      normalizeRpcAddress(a["from"]) !== transaction.from ||
      normalizeRpcAddress(a["to"]) !== transaction.recipient.address ||
      normalizeRpcBytes(a["input"]) !== transaction.input ||
      rpcQuantityToUnsignedDecimal(a["value"]) !== transaction.value ||
      rpcQuantityToUnsignedDecimal(a["gas"]) !== transaction.gasLimit ||
      frame.error !== undefined || rpcQuantityToUnsignedDecimal(frame.result?.["gasUsed"]) !== receipt.gasUsed) {
    inconsistent();
  }
}

function execution(
  frame: Frame, parent: Scope | undefined, index: number,
  transfers: Leg[], created: Set<EvmAddress>,
): Scope | undefined {
  const a = frame.action;
  const reverted = parent?.reverted === true || frame.error !== undefined;
  const scope: Scope = { reverted, readOnly: parent?.readOnly === true, nextChild: 0, children: frame.subtraces };
  let from: EvmAddress;
  let to: EvmAddress | undefined;
  let wei: Leg["wei"];
  let movesValue = true;
  switch (frame.type) {
    case "call": {
      from = normalizeRpcAddress(a["from"]);
      to = normalizeRpcAddress(a["to"]);
      wei = rpcQuantityToUnsignedDecimal(a["value"]);
      const kind = a["callType"];
      if (kind !== "call" && kind !== "staticcall" && kind !== "callcode" && kind !== "delegatecall") return undefined;
      if (kind === "staticcall") {
        if (wei !== "0") inconsistent();
        scope.readOnly = true;
      }
      scope.address = kind === "callcode" || kind === "delegatecall" ? from : to;
      movesValue = kind === "call";
      if (frame.error === undefined) {
        rpcQuantityToUnsignedDecimal(frame.result?.["gasUsed"]);
        normalizeRpcBytes(frame.result?.["output"]);
      }
      break;
    }
    case "create":
      from = normalizeRpcAddress(a["from"]);
      wei = rpcQuantityToUnsignedDecimal(a["value"]);
      if (frame.error === undefined) {
        rpcQuantityToUnsignedDecimal(frame.result?.["gasUsed"]);
        normalizeRpcBytes(frame.result?.["code"]);
        to = normalizeRpcAddress(frame.result?.["address"]);
        scope.address = to;
        if (!reverted) created.add(to);
      }
      break;
    case "suicide":
      from = normalizeRpcAddress(a["address"]);
      to = normalizeRpcAddress(a["refundAddress"]);
      wei = rpcQuantityToUnsignedDecimal(a["balance"]);
      if (frame.subtraces !== 0) inconsistent();
      // EIP-6780 burns the balance on self-destruction to self only for a
      // contract created in this transaction. A transfer report cannot express a burn.
      if (!reverted && from === to && wei !== "0" && created.has(from)) return undefined;
      break;
    default:
      return undefined;
  }

  if (parent?.address !== undefined && from !== parent.address) inconsistent();
  if (parent && !reverted && movesValue && to !== undefined && from !== to && wei !== "0") {
    if (scope.readOnly) inconsistent();
    if (transfers.length >= canonicalJsonArrayLengthLimit) throw new ReceiptActivityError("result_too_large");
    transfers.push({ transferIndex: index, from, to, wei });
  }
  return scope;
}

function readReport(input: unknown, included: NormalizedIncludedTransaction): Report | null {
  const { block, transaction, receipt } = included;
  if (receipt.status !== "success" || transaction.recipient.kind !== "call" || input === null) return null;
  if (block.chainId !== ethereumMainnetId || transaction.chainScope !== block.chainId || !Array.isArray(input)) return inconsistent();
  if (input.length === 0) return null;
  if (input.length > maxFrames) return inconsistent();
  if (Object.getPrototypeOf(input) !== Array.prototype ||
      Reflect.ownKeys(input).length !== input.length + 1) return inconsistent();

  const ancestors: Scope[] = [];
  const transfers: Leg[] = [];
  const created = new Set<EvmAddress>();
  let complete = true;
  for (let index = 0; index < input.length; index += 1) {
    const item = Object.getOwnPropertyDescriptor(input, index);
    if (item === undefined || !("value" in item) || !item.enumerable) return inconsistent();
    const frame = frameSchema.parse(captureCanonicalJson(item.value));
    const path = frame.traceAddress;
    if ((index > 0 && ancestors.length === 0) || path.length !== ancestors.length ||
        path.some((position, level) => position !== ancestors[level]!.nextChild)) return inconsistent();
    if (normalizeRpcHash(frame.transactionHash) !== transaction.transactionHash || normalizeRpcHash(frame.blockHash) !== block.blockHash ||
        String(frame.blockNumber) !== block.blockNumber || String(frame.transactionPosition) !== receipt.transactionIndex) return inconsistent();
    const parent = ancestors.at(-1);
    if (index === 0) checkRoot(frame, included);
    let scope = execution(frame, parent, index, transfers, created);
    if (!scope) {
      complete = false;
      scope = { reverted: true, readOnly: false, nextChild: 0, children: frame.subtraces };
    }
    ancestors.push(scope);
    while (ancestors.length > 0 && ancestors.at(-1)!.nextChild === ancestors.at(-1)!.children) {
      ancestors.pop();
      if (ancestors.length > 0) ancestors.at(-1)!.nextChild += 1;
    }
  }
  if (!complete || ancestors.length > 0) return null;
  return { block, transactionHash: transaction.transactionHash, transfers };
}

// The source must attest to unfiltered flatCallTracer output, including precompiles.
export function admitFlatCallTrace(input: unknown, included: NormalizedIncludedTransaction): Report | null {
  try {
    return readReport(input, included);
  } catch (error) {
    if (error instanceof ReceiptActivityError) throw error;
    return inconsistent();
  }
}
