import { z } from "zod";
import { hash32Schema, hexBytesSchema, jsonObject, snakeCaseCodeSchema, utcTimestampSchema, unsignedDecimalSchema } from "../core/client.js";
import { evmAddressSchema, type EvmAddress } from "../evm/identities.js";
import { erc20AssetIdentitySchema, maximumTokenDecimals, uint256DecimalSchema } from "../evm/amounts.js";
import { erc20ApprovalTopic0, erc20TransferTopic0, readCanonicalErc20Event } from "../evm/erc20-events.js";
import { readCapabilityLimits } from "../evm/read-limits.js";
import { ethereumV4Execution } from "../protocols/uniswap-v4/deployment.js";
import { uniswapV4SwapTopic } from "../protocols/uniswap-v4/event-contract.js";
import { permitApprovalTopic, readPermit2ApprovalEvent, readUniswapV4SwapEvent } from "../protocols/uniswap-v4/events.js";
import { ethereumMainnetId, ethereumUsdc, ethereumUsdcDecimals } from "../registry/client.js";
import type { RawReceiptFacts } from "./data.js";

const positionedLog = jsonObject({
  address: evmAddressSchema,
  logIndex: uint256DecimalSchema,
  topics: z.array(hash32Schema).max(readCapabilityLimits.transactionLogTopics),
  data: hexBytesSchema,
}).strict();

export const qualifiedReceiptLogsSchema = z.array(positionedLog).max(readCapabilityLimits.transactionReceiptLogs)
  .refine(logs => logs.every((log, index) => index === 0 || BigInt(logs[index - 1]!.logIndex) < BigInt(log.logIndex)),
    "Receipt log positions must be strictly ordered.");
export type PositionedReceiptLog = z.infer<typeof positionedLog>;

const unitSubject = {asset: erc20AssetIdentitySchema, observedAt: utcTimestampSchema};
const tokenUnitRead = z.discriminatedUnion("status", [
  jsonObject({...unitSubject, status:z.literal("observed"), value:z.string().refine(
    value => /^(?:0|[1-9][0-9]{0,2})$/u.test(value) && Number(value) <= maximumTokenDecimals,
  )}).strict(),
  jsonObject({...unitSubject, status:z.literal("reverted")}).strict(),
  jsonObject({...unitSubject, status:z.literal("unavailable"), failureCode:snakeCaseCodeSchema}).strict(),
]);
export type ReceiptTokenUnitRead = z.infer<typeof tokenUnitRead>;
export const qualifiedReceiptUnitReadsSchema = z.array(tokenUnitRead)
  .max(readCapabilityLimits.transactionReceiptLogs + 1)
  .refine(reads => reads.every((read, index) => index === 0 || reads[index - 1]!.asset.address < read.asset.address),
    "Token-unit reads must be unique and ordered by asset.");

export const isQualifiedUsdcUnit = (value: string): boolean => value === String(ethereumUsdcDecimals);
export const isAdmittedReceiptUnit = (read: ReceiptTokenUnitRead | undefined): boolean =>
  read?.status === "observed" && (read.asset.address !== ethereumUsdc.address || isQualifiedUsdcUnit(read.value));

export const usdcLogCoverageSchema = jsonObject({transfers: z.boolean(), approvals: z.boolean()}).strict();
type UsdcLogCoverage = z.infer<typeof usdcLogCoverageSchema>;

const unreadableErc20Kind = (topic: string | undefined, decoded: boolean) => {
  if (decoded) return null;
  if (topic === erc20TransferTopic0) return "transfer";
  if (topic === erc20ApprovalTopic0) return "approval";
  return null;
};

export function ordinaryUsdcLogCoverage(logs: readonly {
  address: EvmAddress; topics: readonly string[]; decodedEvent: {kind: string};
}[]): UsdcLogCoverage {
  let transfers = true, approvals = true;
  for (const log of logs) {
    if (log.address !== ethereumUsdc.address) continue;
    const missing = unreadableErc20Kind(log.topics[0], log.decodedEvent.kind !== "not_decoded");
    if (missing === "transfer") transfers = false;
    if (missing === "approval") approvals = false;
  }
  return {transfers, approvals};
}

export function qualifiedReceiptLogFacts(logs: readonly (Omit<PositionedReceiptLog, "topics"> & {
  readonly topics: Readonly<PositionedReceiptLog["topics"]>;
})[], sender: EvmAddress) {
  const parsed = logs.map(log => ({log, tokenEvent:readCanonicalErc20Event(log.topics, log.data)}));
  const transferAssets = new Set<EvmAddress>([ethereumUsdc.address]);
  for (const {log, tokenEvent} of parsed) {
    if (tokenEvent?.kind === "erc20_transfer" && (tokenEvent.from === sender || tokenEvent.to === sender)) {
      transferAssets.add(log.address);
    }
  }

  const relevantLogs: PositionedReceiptLog[] = [];
  const confirmedLogs: PositionedReceiptLog[] = [];
  const events: RawReceiptFacts["events"][number][] = [];
  const deltas = new Map<EvmAddress,bigint>();
  const incompleteTransferAssets = new Set<EvmAddress>();
  let swapCoverage = true;
  let erc20ApprovalCoverage = true;
  let permit2ApprovalCoverage = true;
  const tokenAsset = (address: EvmAddress) => ({kind:"erc20" as const, chainId:ethereumMainnetId, address});
  for (const {log, tokenEvent} of parsed) {
    const {address, topics, data, logIndex} = log;
    const missing = unreadableErc20Kind(topics[0], tokenEvent !== null);
    const retain = (confirmed: boolean) => {
      const entry = {address, topics:[...topics], data, logIndex};
      relevantLogs.push(entry);
      if (confirmed) confirmedLogs.push(entry);
    };
    if (tokenEvent?.kind === "erc20_transfer" && (tokenEvent.from === sender || tokenEvent.to === sender)) {
      retain(true);
      const amount = BigInt(tokenEvent.amountRaw);
      const delta = (tokenEvent.to === sender ? amount : 0n) - (tokenEvent.from === sender ? amount : 0n);
      deltas.set(address, (deltas.get(address) ?? 0n) + delta);
    } else if (tokenEvent?.kind === "erc20_approval" && tokenEvent.owner === sender) {
      retain(true);
      events.push({kind:tokenEvent.kind, owner:tokenEvent.owner, spender:tokenEvent.spender,
        amount:{asset:tokenAsset(address), raw:tokenEvent.amountRaw}});
    } else if (missing === "transfer" && transferAssets.has(address)) {
      retain(false);
      incompleteTransferAssets.add(address);
    } else if (missing === "approval" && address === ethereumUsdc.address) {
      retain(false);
      erc20ApprovalCoverage = false;
    } else if (address === ethereumV4Execution.poolManager && topics[0] === uniswapV4SwapTopic) {
      const swap = readUniswapV4SwapEvent(log);
      retain(swap !== null);
      if (swap === null) swapCoverage = false;
      else events.push({kind:"swap", poolId:swap.poolId, sender:swap.sender,
        poolDelta:{amount0:swap.amount0, amount1:swap.amount1}});
    } else if (address === ethereumV4Execution.permit2 && topics[0] === permitApprovalTopic) {
      const approval = readPermit2ApprovalEvent(log);
      if (approval === null) {
        retain(false);
        permit2ApprovalCoverage = false;
      } else if (approval.owner === sender) {
        retain(true);
        events.push({kind:"permit2_approval", owner:approval.owner, spender:approval.spender, expiration:approval.expiration,
          amount:{asset:tokenAsset(approval.token),raw:unsignedDecimalSchema.parse(approval.amount)}});
      }
    }
  }
  const movements = [...deltas].filter(([, delta]) => delta !== 0n).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([token, delta]) => ({
      direction: delta < 0n ? "sent" as const : "received" as const,
      amount:{asset:tokenAsset(token),raw:unsignedDecimalSchema.parse((delta < 0n ? -delta : delta).toString())},
    }));
  return {relevantLogs, confirmedLogs, events, movements, transferAssets, incompleteTransferAssets, swapCoverage,
    erc20ApprovalCoverage, permit2ApprovalCoverage,
    eventCoverage:incompleteTransferAssets.size === 0 && swapCoverage && erc20ApprovalCoverage && permit2ApprovalCoverage
      ? "complete" as const : "unavailable" as const};
}
