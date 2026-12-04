import { ethereumEthUsdcPool, uniswapV4PoolIdSchema, uniswapV4PoolKeySchema } from "../protocols/uniswap-v4/client.js";
import { z } from "zod";

import {canonicalJsonStringify, isStrictlyOrderedUnique, deepFreezeValue, jsonObject, utcTimestampSchema, type CanonicalJson, type UtcTimestamp} from "../core/client.js";
import {chainAnchorSchema, type ChainAnchor} from "../evm/primitives.js";
import {evmAddressSchema} from "../evm/identities.js";
import {maximumTokenDecimals} from "../evm/amounts.js";
import { ethereumMainnetId, ethereumMarketAssets, ethereumUsdcDecimals, nativeAssetUnitFor, productChainId, officialAssetSnapshotEvidenceSchema, officialAssetSourceDefinition, officialAssetSourceLabelSchema, officialAssetSourceMemberSchema, stockFactoryVerificationSchema, unavailableStockFactoryResultSchema } from "../registry/client.js";

import {
  stockTokenTradeHistoryInputSchema,
  stockTokenTradeHistoryPeriodSchema,
  stockTokenTradeHistoryRequestedStart,
  type StockTokenTradeHistoryInput,
} from "./period-contract.js";
import {
  HistoryCollectionBoundaries, HistorySourceDataError,
  stockTokenTradeHistoryCoverageSegmentSchema, stockTokenTradeHistoryStoredCandleSchema,
  assertStockTokenTradeHistoryCoveragePoolKeys,
  assertStockTokenTradeHistoryMemberIdentities,
  assertStockTokenTradeHistorySelectedBaseIdentity,
  assertStockTokenTradeHistoryStoredCandleSequence,
  deriveStockTokenTradeHistoryRequestIntervals,
  stockTokenTradeHistoryOwnerMonths,
  stockTokenTradeHistoryCoverageSummarySchema,
  stockTokenTradeHistoryPositionLimit,
  stockTokenTradeHistoryPositionSchema,
  stockTokenTradeHistorySelectedBaseSchema,
  stockTokenTradeHistoryCollectionBoundarySchema,
  stockTokenTradeHistorySelectedMemberSchema,
  stockTokenTradeHistorySelectedRootSchema,
  stockTokenTradeHistorySourceResolution,
  stockTokenTradeHistorySourceResolutionLabels,
  stockTokenTradeHistorySourceSemanticSchemas,
  stockTokenTradeHistorySourceShapeLimits,
  stockTokenTradeHistoryUnavailableSourceSchema,
} from "./source-semantics.js";

const tokenDecimalsSchema = z.number().int().nonnegative().max(maximumTokenDecimals);

export const stockTokenTradeHistoryOfficialAssetSchema = jsonObject({
  member: officialAssetSourceMemberSchema,
  snapshot: officialAssetSnapshotEvidenceSchema,
}).strict();

const stockTokenTradeHistoryResolutionSchema = jsonObject({
  label: z.enum(stockTokenTradeHistorySourceResolutionLabels),
  intervalSeconds: z.number().int().positive().safe(),
  positionCount: z.number().int().positive().max(stockTokenTradeHistoryPositionLimit),
}).strict().superRefine((value, context) => {
  if (stockTokenTradeHistorySourceResolution(value.label).intervalSeconds !== value.intervalSeconds) {
    context.addIssue({ code: "custom", message: "Trade-history resolution is inconsistent." });
  }
});

const availableDecimalsSchema = jsonObject({
  status: z.literal("available"),
  value: tokenDecimalsSchema,
}).strict();
const unavailableDecimalsSchema = jsonObject({
  status: z.literal("unavailable"),
  reason: z.literal("call_reverted"),
}).strict();

const requestShape = {
  symbol: officialAssetSourceLabelSchema,
  period: stockTokenTradeHistoryPeriodSchema,
} as const;
const officialShape = {
  ...requestShape,
  officialAsset: stockTokenTradeHistoryOfficialAssetSchema,
} as const;
const stockFactoryShape = {
  ...officialShape,
  block: chainAnchorSchema,
  stockFactory: stockFactoryVerificationSchema,
} as const;
const archiveRequestShape = {
  ...stockFactoryShape,
  tokenDecimals: availableDecimalsSchema,
  requestedStart: utcTimestampSchema,
  requestedEnd: utcTimestampSchema,
  resolution: stockTokenTradeHistoryResolutionSchema,
} as const;

const officialAssetNotFoundSchema = jsonObject({
  status: z.literal("unavailable"),
  reason: z.literal("official_asset_not_found"),
  ...requestShape,
  snapshot: officialAssetSnapshotEvidenceSchema,
}).strict();

const officialAssetNotActiveSchema = jsonObject({
  status: z.literal("unavailable"),
  reason: z.literal("official_asset_not_active"),
  ...requestShape,
  snapshot: officialAssetSnapshotEvidenceSchema,
  member: officialAssetSourceMemberSchema,
}).strict().superRefine((value, context) => {
  if (value.member.status === "active" || (value.member.sourceSymbol ?? value.member.contractAddress) !== value.symbol) {
    context.addIssue({ code: "custom", message: "Inactive market result differs from its selected member." });
  }
});

const officialAssetSymbolAmbiguousSchema = jsonObject({
  status: z.literal("unavailable"),
  reason: z.literal("official_asset_symbol_ambiguous"),
  ...requestShape,
  snapshot: officialAssetSnapshotEvidenceSchema,
  candidateAssetUids: z.array(officialAssetSourceMemberSchema.shape.assetUid)
    .min(2).max(officialAssetSourceDefinition.memberLimit),
}).strict().superRefine((value, context) => {
  if (
    !isStrictlyOrderedUnique(value.candidateAssetUids)
  ) context.addIssue({ code: "custom", message: "Ambiguous Stock Token identities are invalid." });
});

const stockFactoryUnavailableSchema = jsonObject({
  status: z.literal("unavailable"),
  reason: z.literal("stock_factory_unavailable"),
  ...officialShape,
  block: chainAnchorSchema,
  stockFactory: unavailableStockFactoryResultSchema,
}).strict();

const tokenDecimalsUnavailableSchema = jsonObject({
  status: z.literal("unavailable"),
  reason: z.literal("token_decimals_unavailable"),
  ...stockFactoryShape,
  tokenDecimals: unavailableDecimalsSchema,
}).strict();

const stockTokenTradeHistoryArchiveFreshnessStatuses = Object.freeze([
  "unknown",
  "current",
  "stale",
] as const);
type StockTokenTradeHistoryArchiveFreshness =
  (typeof stockTokenTradeHistoryArchiveFreshnessStatuses)[number];
const stockTokenTradeHistoryArchiveFreshnessMilliseconds = 1_800_000 as const;

export function deriveStockTokenTradeHistoryArchiveFreshness(input: Readonly<{
  readonly requestedEnd: UtcTimestamp;
  readonly currentUntil: UtcTimestamp;
}>): "current" | "stale";
export function deriveStockTokenTradeHistoryArchiveFreshness(input: Readonly<{
  readonly requestedEnd: UtcTimestamp;
  readonly currentUntil?: UtcTimestamp;
}>): StockTokenTradeHistoryArchiveFreshness;
export function deriveStockTokenTradeHistoryArchiveFreshness(input: Readonly<{
  readonly requestedEnd: UtcTimestamp;
  readonly currentUntil?: UtcTimestamp;
}>): StockTokenTradeHistoryArchiveFreshness {
  return input.currentUntil === undefined
    ? "unknown"
    : Date.parse(input.requestedEnd) - Date.parse(input.currentUntil) <=
        stockTokenTradeHistoryArchiveFreshnessMilliseconds
      ? "current"
      : "stale";
}

const archiveUnavailableSchema = jsonObject({
  status: z.literal("unavailable"),
  ...archiveRequestShape,
  archive: stockTokenTradeHistoryUnavailableSourceSchema,
  freshness: z.enum(stockTokenTradeHistoryArchiveFreshnessStatuses),
}).strict();

const requestedCoverageSchema = jsonObject({
  status: stockTokenTradeHistoryCoverageSummarySchema.shape.status,
  limitations: stockTokenTradeHistoryCoverageSummarySchema.shape.limitations,
  gaps: z.array(jsonObject({
    fromTimestamp: stockTokenTradeHistorySourceSemanticSchemas.wholeSecondTimestamp,
    untilTimestamp: stockTokenTradeHistorySourceSemanticSchemas.wholeSecondTimestamp,
  }).strict()).min(1).max(stockTokenTradeHistorySourceShapeLimits.statePoolPeriods).optional(),
  fromTimestamp: stockTokenTradeHistorySourceSemanticSchemas.wholeSecondTimestamp,
  untilTimestamp: stockTokenTradeHistorySourceSemanticSchemas.wholeSecondTimestamp,
}).strict().superRefine((value, context) => {
  const summary = stockTokenTradeHistoryCoverageSummarySchema.safeParse({
    status: value.status,
    limitations: value.limitations,
  });
  if (!summary.success) {
    context.addIssue({ code: "custom", message: "Trade-history requested coverage is invalid." });
  }
  if (value.fromTimestamp >= value.untilTimestamp) {
    context.addIssue({ code: "custom", message: "Trade-history requested coverage is empty." });
  }
});

const archiveAvailableSchema = jsonObject({
  observedAt: utcTimestampSchema,
  root: stockTokenTradeHistorySelectedRootSchema,
  base: stockTokenTradeHistorySelectedBaseSchema,
  monthMembers: z.array(stockTokenTradeHistorySelectedMemberSchema)
    .min(1).max(stockTokenTradeHistorySourceShapeLimits.stateMonths),
  resolutionMembers: z.array(stockTokenTradeHistorySelectedMemberSchema)
    .max(stockTokenTradeHistorySourceShapeLimits.stateMonths),
  pools: z.record(uniswapV4PoolIdSchema, uniswapV4PoolKeySchema)
    .superRefine((value, context) => {
      if (Object.keys(value).length > stockTokenTradeHistoryPositionLimit) {
        context.addIssue({ code: "custom", message: "Trade-history result Pools exceed positions." });
      }
    }),
}).strict();

const tradeHistoryAvailableSchema = jsonObject({
  status: z.literal("available"),
  ...archiveRequestShape,
  archive: archiveAvailableSchema,
  freshness: z.enum(["current", "stale"]),
  coverage: requestedCoverageSchema,
  positions: z.array(stockTokenTradeHistoryPositionSchema)
    .min(1).max(stockTokenTradeHistoryPositionLimit),
}).strict();

export const ethereumHistoryMarket = deepFreezeValue({
  ...ethereumEthUsdcPool,
  poolId: uniswapV4PoolIdSchema.parse(ethereumEthUsdcPool.poolId),
  baseAsset: ethereumMarketAssets[0].asset,
  quoteAsset: ethereumMarketAssets[1].asset,
});
export const selectedHistoryMarketSchema = jsonObject({
  chainId: z.literal(ethereumMainnetId),
  protocol: z.literal("uniswap_v4"),
  poolManager: evmAddressSchema, poolId: uniswapV4PoolIdSchema, poolKey: uniswapV4PoolKeySchema,
  baseAsset: jsonObject({kind: z.literal("native"), chainId: z.literal(ethereumMainnetId)}).strict(),
  quoteAsset: jsonObject({kind: z.literal("erc20"), chainId: z.literal(ethereumMainnetId), address: evmAddressSchema}).strict(),
}).strict().refine(value => sameJson(value, ethereumHistoryMarket), "Unknown history market identity.");

const selectionUnavailable = jsonObject({
  ...requestShape, chainId: z.enum([productChainId, ethereumMainnetId]), status: z.literal("unavailable"),
  reason: z.literal("no_registered_market"),
}).strict();
const disconnected = jsonObject({
  ...requestShape, symbol: z.literal("ETH"), chainId: z.literal(ethereumMainnetId),
  status: z.literal("unavailable"), reason: z.literal("history_source_not_configured"), market: selectedHistoryMarketSchema,
}).strict();

// These are admitted publication facts, independent of the transport and file layout.
export const ethereumHistoryPublicationSchema = jsonObject({
  root: jsonObject({jsonSha256: stockTokenTradeHistorySourceSemanticSchemas.hexSha256,
    poolManager: z.literal(ethereumEthUsdcPool.poolManager), currentUntil: stockTokenTradeHistoryCollectionBoundarySchema,
    finalizedBlock: chainAnchorSchema}).strict(),
  resolutionMembers: z.array(stockTokenTradeHistorySelectedMemberSchema.extend({
    role: z.literal("resolution"),
    resolution: z.enum(stockTokenTradeHistorySourceResolutionLabels),
  })).max(stockTokenTradeHistorySourceShapeLimits.stateMonths),
}).strict();
export const ethereumHistorySourceSchema = jsonObject({
  archive: ethereumHistoryPublicationSchema,
  coverage: z.array(stockTokenTradeHistoryCoverageSegmentSchema).readonly(),
  candles: z.array(stockTokenTradeHistoryStoredCandleSchema).readonly(),
}).strict();
export type EthereumHistorySource = Readonly<z.infer<typeof ethereumHistorySourceSchema>>;
const ethereumHistoryArchiveSchema = ethereumHistoryPublicationSchema.extend({ observedAt: utcTimestampSchema });
const ethereumAvailableSchema = jsonObject({
  ...requestShape, status: z.literal("available"), symbol: z.literal("ETH"), chainId: z.literal(ethereumMainnetId),
  market: selectedHistoryMarketSchema, block: chainAnchorSchema, baseDecimals: tokenDecimalsSchema, quoteDecimals: z.literal(ethereumUsdcDecimals),
  requestedStart: utcTimestampSchema, requestedEnd: utcTimestampSchema, resolution: stockTokenTradeHistoryResolutionSchema,
  freshness: z.enum(["current", "stale"]), archive: ethereumHistoryArchiveSchema,
  coverage: requestedCoverageSchema, positions: tradeHistoryAvailableSchema.shape.positions,
}).strict();
const ethereumOutsideSchema = ethereumAvailableSchema.omit({positions: true, coverage: true, status: true}).extend({
  status: z.literal("unavailable"), reason: z.literal("outside_published_coverage"),
}).strict();
export type EthereumHistoryRead = EthereumHistoryAvailable | z.infer<typeof ethereumOutsideSchema>;
export type EthereumHistoryAvailable = z.infer<typeof ethereumAvailableSchema>;
export type LocalHistorySelection = z.infer<typeof disconnected> | z.infer<typeof selectionUnavailable>;

export const stockTokenTradeHistoryDataSchema = z.union([
  officialAssetNotFoundSchema,
  officialAssetNotActiveSchema,
  officialAssetSymbolAmbiguousSchema,
  stockFactoryUnavailableSchema,
  tokenDecimalsUnavailableSchema,
  archiveUnavailableSchema,
  tradeHistoryAvailableSchema, ethereumAvailableSchema, ethereumOutsideSchema, selectionUnavailable, disconnected,
]);
export type StockTokenTradeHistoryData = z.infer<typeof stockTokenTradeHistoryDataSchema>;
export type RobinhoodHistoryData = Exclude<StockTokenTradeHistoryData, {chainId: string}>;
export type StockTokenTradeHistoryAvailableData = Extract<
  StockTokenTradeHistoryData,
  { readonly status: "available" }
>;

const sameJson = (left: unknown, right: unknown): boolean =>
  canonicalJsonStringify(left as CanonicalJson) ===
    canonicalJsonStringify(right as CanonicalJson);

const sameBlock = (left: ChainAnchor, right: ChainAnchor): boolean => sameJson(left, right);

const orderedMemberMonths = (
  members: readonly Readonly<{ readonly ownerMonth: string }>[],
): readonly string[] => {
  const months = members.map((member) => member.ownerMonth);
  if (!isStrictlyOrderedUnique(months)) {
    throw new HistorySourceDataError("Trade-history member owner months are not ordered and unique.");
  }
  return months;
};

const admitCoverageMembers = (
  data: Extract<RobinhoodHistoryData, {status: "available"}>,
): ReadonlySet<string> => {
  const months = orderedMemberMonths(data.archive.monthMembers);
  const supplied = new Set(months);
  const {fromTimestamp, untilTimestamp} = data.coverage;
  const earliest = fromTimestamp === data.requestedStart ? data.positions[0]!.naturalStart : fromTimestamp;
  const latest = untilTimestamp === data.requestedEnd ? data.positions.at(-1)!.naturalEnd : untilTimestamp;
  const cutoff = data.archive.root.currentUntil.timestamp;
  const possible = stockTokenTradeHistoryOwnerMonths(earliest, latest < cutoff ? latest : cutoff);
  if (months.some(month => !possible.includes(month)) ||
      stockTokenTradeHistoryOwnerMonths(fromTimestamp, untilTimestamp).some(month => !supplied.has(month))) {
    throw new TypeError("Trade-history month files disagree with the retained coverage.");
  }
  assertStockTokenTradeHistoryMemberIdentities({
    members: data.archive.monthMembers, expectedOwnerMonths: months,
    baseCurrencyAddress: data.officialAsset.member.contractAddress, kind: "month", resolution: data.resolution.label,
  });
  return supplied;
};

const assertChartMembers = (data: StockTokenTradeHistoryAvailableData): void => {
  const coverageMonths = "officialAsset" in data ? admitCoverageMembers(data) : undefined;
  const months = orderedMemberMonths(data.archive.resolutionMembers);
  const supported = new Set<string>();
  for (const position of data.positions) {
    const confirmed = position.poolId !== null;
    const requestCut = position.representedStart !== position.naturalStart || position.representedEnd !== position.naturalEnd;
    if (!confirmed && !(position.coverage === "partial" && requestCut && admitsRepresentedCandle(data, position))) continue;

    // A resolution file belongs to the start month. A single natural
    // interval can require coverage files from both sides of a month boundary.
    const owner = position.naturalStart.slice(0, 7);
    const hasCoverageFiles = coverageMonths === undefined || stockTokenTradeHistoryOwnerMonths(
      position.naturalStart, position.naturalEnd,
    ).every(month => coverageMonths.has(month));
    if (confirmed && (!hasCoverageFiles || !months.includes(owner))) {
      throw new TypeError("Trade-history confirmed position lacks its source files.");
    }
    if (hasCoverageFiles) supported.add(owner);
  }
  if (months.some(month => !supported.has(month))) {
    throw new TypeError("Trade-history resolution owner differs from the represented positions.");
  }
  if ("officialAsset" in data) {
    assertStockTokenTradeHistoryMemberIdentities({
      members: data.archive.resolutionMembers, expectedOwnerMonths: months,
      baseCurrencyAddress: data.officialAsset.member.contractAddress, kind: "resolution", resolution: data.resolution.label,
    });
  }
};

const admitsRepresentedCandle = (
  data: StockTokenTradeHistoryAvailableData, position: StockTokenTradeHistoryAvailableData["positions"][number],
): boolean =>
  data.coverage.fromTimestamp <= position.representedStart &&
  data.coverage.untilTimestamp >= position.representedEnd &&
  data.archive.root.currentUntil.timestamp >= position.naturalEnd &&
  !(data.coverage.gaps ?? []).some(gap => gap.fromTimestamp < position.naturalEnd && gap.untilTimestamp > position.naturalStart);

export const stockTokenTradeHistoryRequestAtBlock = (
  input: StockTokenTradeHistoryInput,
  block: ChainAnchor,
) => {
  const requestedEnd = block.blockTimestamp;
  const requestedStart = stockTokenTradeHistoryRequestedStart(input.period, requestedEnd);
  const request = deriveStockTokenTradeHistoryRequestIntervals({
    requestedStart,
    requestedEnd,
  });
  return deepFreezeValue({
    requestedStart,
    requestedEnd,
    resolution: request.resolution,
  });
};

export const admitEthereumHistoryPublication = (
  block: ChainAnchor, resolution: EthereumHistoryRead["resolution"]["label"], archive: EthereumHistoryRead["archive"],
): HistoryCollectionBoundaries => {
  if (block.chainId !== ethereumMainnetId || archive.root.finalizedBlock.blockTimestamp > archive.observedAt) {
    throw new HistorySourceDataError("Finalized Ethereum header contradicts the archive observation.");
  }
  if (archive.resolutionMembers.some(member => member.resolution !== resolution)) {
    throw new HistorySourceDataError("Archive member does not supply the requested resolution.");
  }
  orderedMemberMonths(archive.resolutionMembers);
  return new HistoryCollectionBoundaries(block, archive.root.currentUntil, archive.root.finalizedBlock);
};

export const assertStockTokenTradeHistoryIntrinsicData = (
  data: StockTokenTradeHistoryData,
): void => {
  if ("chainId" in data) {
    if (!("archive" in data)) return;
    const published = data.archive.root.currentUntil;
    const boundaries = admitEthereumHistoryPublication(data.block, data.resolution.label, data.archive);
    if (data.baseDecimals !== Number(nativeAssetUnitFor(ethereumMainnetId)!.decimals) ||
        (data.status !== "available" && data.freshness !== deriveStockTokenTradeHistoryArchiveFreshness({requestedEnd: data.requestedEnd, currentUntil: published.timestamp})) ||
        (data.status === "available" && data.positions.some(p => p.poolId !== null && p.poolId !== data.market.poolId))) {
      throw new TypeError("Ethereum archive market or block mismatch.");
    }
    if (data.status !== "available") {
      if (data.archive.resolutionMembers.length !== 0) {
        throw new TypeError("Trade-history outside published coverage cannot reference resolution files.");
      }
      return;
    }
    assertAvailableHistory(data, boundaries);
    return;
  }
  if (!("officialAsset" in data)) return;
  const member = data.officialAsset.member;
  if (member.status !== "active" || data.symbol !== (member.sourceSymbol ?? member.contractAddress) || data.block.chainId !== productChainId) {
    throw new TypeError("Trade-history official identity is inconsistent.");
  }
  if ("reason" in data && data.reason === "stock_factory_unavailable") {
    if (
      data.stockFactory.member.assetUid !== member.assetUid ||
      data.stockFactory.member.contractAddress !== member.contractAddress ||
      data.stockFactory.member.sourceName !== member.sourceName ||
      data.stockFactory.member.sourceSymbol !== member.sourceSymbol || data.stockFactory.member.status !== member.status
    ) {
      throw new TypeError("Trade-history StockFactory unavailable identity is inconsistent.");
    }
    return;
  }
  if (
    data.stockFactory.assetUid !== member.assetUid ||
    data.stockFactory.contractAddress !== member.contractAddress ||
    !sameBlock(data.block, data.stockFactory.block)
  ) throw new TypeError("Trade-history StockFactory identity is inconsistent.");
  if ("reason" in data && data.reason === "token_decimals_unavailable") return;
  if (!("archive" in data)) throw new TypeError("Trade-history archive stage is missing.");

  if ("status" in data.archive && data.archive.status === "unavailable") {
    if ("root" in data.archive) new HistoryCollectionBoundaries(data.block, data.archive.root.currentUntil);
    if ("base" in data.archive) {
      assertStockTokenTradeHistorySelectedBaseIdentity({
        base: data.archive.base,
        baseCurrencyAddress: member.contractAddress,
        baseCurrencyDecimals: data.tokenDecimals.value,
      });
    }
    const expectedFreshness = deriveStockTokenTradeHistoryArchiveFreshness({
      requestedEnd: data.requestedEnd,
      ...(data.archive.scope === "catalog_root"
        ? {}
        : { currentUntil: data.archive.root.currentUntil.timestamp }),
    });
    if (data.freshness !== expectedFreshness) {
      throw new TypeError("Trade-history unavailable freshness is inconsistent.");
    }
    return;
  }
  if (data.status !== "available") {
    throw new TypeError("Trade-history available stage is inconsistent.");
  }

  assertStockTokenTradeHistorySelectedBaseIdentity({
    base: data.archive.base,
    baseCurrencyAddress: member.contractAddress,
    baseCurrencyDecimals: data.tokenDecimals.value,
  });
  assertStockTokenTradeHistoryCoveragePoolKeys({
    coverage: data.positions.flatMap((position) => position.poolId === null
      ? []
      : [{ poolId: position.poolId }]),
    pools: data.archive.pools,
    baseCurrencyAddress: member.contractAddress,
  });
  if (data.coverage.gaps) throw new TypeError("Robinhood archive coverage must be continuous.");
  assertAvailableHistory(data, new HistoryCollectionBoundaries(data.block, data.archive.root.currentUntil));
};

const assertAvailableHistory = (data: StockTokenTradeHistoryAvailableData, boundaries: HistoryCollectionBoundaries): void => {
  const request = deriveStockTokenTradeHistoryRequestIntervals({
    requestedStart: data.requestedStart,
    requestedEnd: data.requestedEnd,
  });
  if (
    !sameJson(data.resolution, request.resolution) ||
    data.positions.length !== request.positions.length
  ) throw new TypeError("Trade-history public position sequence is inconsistent.");

  if (
    data.coverage.fromTimestamp < data.requestedStart ||
    data.coverage.untilTimestamp > data.requestedEnd ||
    data.coverage.untilTimestamp > data.archive.root.currentUntil.timestamp
  ) throw new TypeError("Trade-history requested coverage exceeds its admitted bounds.");
  const gaps = data.coverage.gaps ?? [];
  let previousEnd = data.coverage.fromTimestamp;
  for (const gap of gaps) {
    if (gap.fromTimestamp <= previousEnd || gap.untilTimestamp <= gap.fromTimestamp || gap.untilTimestamp >= data.coverage.untilTimestamp) {
      throw new TypeError("Invalid internal history gap.");
    }
    previousEnd = gap.untilTimestamp;
  }
  const expectedLimitations = [
    ...(data.coverage.fromTimestamp === data.requestedStart
      ? []
      : ["before_published_coverage" as const]),
    ...(data.coverage.untilTimestamp === data.requestedEnd
      ? []
      : ["after_published_coverage" as const]),
    ...(gaps.length ? ["internal_coverage_gap" as const] : []),
  ];
  if (
    !sameJson(data.coverage.limitations, expectedLimitations) ||
    data.coverage.status !== (expectedLimitations.length === 0 ? "complete" : "partial")
  ) throw new TypeError("Trade-history requested coverage meaning is inconsistent.");

  const candles = data.positions.flatMap((position) =>
    position.candle === null ? [] : [position.candle]);
  boundaries.admitCandles(candles);
  assertStockTokenTradeHistoryStoredCandleSequence({
    candles,
    baseDecimals: "market" in data ? data.baseDecimals : data.tokenDecimals.value,
    quoteDecimals: "market" in data ? data.quoteDecimals : data.archive.root.usdgDecimals,
    resolution: data.resolution.label,
  });
  for (let index = 0; index < data.positions.length; index += 1) {
    const position = data.positions[index]!;
    const expected = request.positions[index]!;
    if (
      position.naturalStart !== expected.naturalStart ||
      position.naturalEnd !== expected.naturalEnd ||
      position.representedStart !== expected.representedStart ||
      position.representedEnd !== expected.representedEnd
    ) throw new TypeError("Trade-history public position bounds are inconsistent.");
    const requestCut = position.representedStart !== position.naturalStart ||
      position.representedEnd !== position.naturalEnd;
    const overlapsCoverage = data.coverage.untilTimestamp > position.representedStart &&
      data.coverage.fromTimestamp < position.representedEnd &&
      !gaps.some(gap => gap.fromTimestamp <= position.representedStart && gap.untilTimestamp >= position.representedEnd);
    const fullCoverage = data.coverage.fromTimestamp <= position.naturalStart && data.coverage.untilTimestamp >= position.naturalEnd;
    const intersectsGap = gaps.some(gap => gap.fromTimestamp < position.naturalEnd && gap.untilTimestamp > position.naturalStart);
    if (
      (position.coverage === "unavailable") !== !overlapsCoverage ||
      ("market" in data && !requestCut && fullCoverage && !intersectsGap && position.coverage !== "complete") ||
      (position.coverage === "complete" && requestCut) ||
      (intersectsGap && (position.coverage === "complete" || position.candle !== null)) ||
      (position.coverage === "complete" && (
        data.coverage.fromTimestamp > position.naturalStart ||
        data.coverage.untilTimestamp < position.naturalEnd
      )) ||
      (position.coverage === "partial" && position.candle !== null && !requestCut)
    ) throw new TypeError("Trade-history public position coverage is inconsistent.");
    if (position.candle !== null && (
      !admitsRepresentedCandle(data, position) ||
      position.candle.intervalStart !== position.naturalStart ||
      position.candle.intervalEnd !== position.naturalEnd ||
      BigInt(position.candle.lastSource.blockNumber) >= BigInt(data.archive.root.currentUntil.blockNumber) ||
      BigInt(position.candle.lastSource.blockNumber) >= BigInt(data.block.blockNumber)
    )) throw new TypeError("Trade-history public candle position is inconsistent.");
  }

  assertChartMembers(data);
  const expectedFreshness = deriveStockTokenTradeHistoryArchiveFreshness({
    requestedEnd: data.requestedEnd,
    currentUntil: data.archive.root.currentUntil.timestamp,
  });
  if (data.freshness !== expectedFreshness) {
    throw new TypeError("Trade-history freshness is inconsistent.");
  }
};

export const assertStockTokenTradeHistoryRequest = (
  inputValue: StockTokenTradeHistoryInput,
  data: StockTokenTradeHistoryData,
): void => {
  const input = stockTokenTradeHistoryInputSchema.parse(inputValue);
  const chainId = input.chainId ?? productChainId;
  const native = "native" in input || ("symbol" in input && input.symbol === "ETH");
  const identity = "symbol" in input ? input.symbol : "native" in input ? "ETH" : input.tokenAddress;
  const actualChain = "chainId" in data ? data.chainId : productChainId;
  if (chainId !== actualChain || !sameJson(data.period, input.period)) throw new TypeError("History request scope mismatch.");
  if ("chainId" in data) {
    const registered = chainId === ethereumMainnetId && native;
    if (("market" in data) !== registered || data.symbol !== identity ||
        (chainId === productChainId && !native)) throw new TypeError("History market selection mismatch.");
  } else {
    const member = "officialAsset" in data ? data.officialAsset.member : "member" in data ? data.member : undefined;
    if (native || ("tokenAddress" in input && (
        (member?.contractAddress ?? data.symbol) !== input.tokenAddress ||
        ("reason" in data && data.reason === "official_asset_symbol_ambiguous"))) ||
        ("symbol" in input && data.symbol !== input.symbol)) throw new TypeError("History official selection mismatch.");
  }
  if (!("archive" in data)) return;
  const expected = stockTokenTradeHistoryRequestAtBlock(input, data.block);
  if (
    data.requestedStart !== expected.requestedStart ||
    data.requestedEnd !== expected.requestedEnd ||
    !sameJson(data.resolution, expected.resolution)
  ) throw new TypeError("Trade-history request bounds or resolution are inconsistent.");
};

export const assertStockTokenTradeHistoryData = (
  inputValue: StockTokenTradeHistoryInput,
  dataValue: StockTokenTradeHistoryData,
): StockTokenTradeHistoryData => {
  const data = stockTokenTradeHistoryDataSchema.parse(dataValue);
  assertStockTokenTradeHistoryIntrinsicData(data);
  assertStockTokenTradeHistoryRequest(inputValue, data);
  return deepFreezeValue(data);
};

export const assertStockTokenTradeHistoryDataAt = (
  data: StockTokenTradeHistoryData,
  evaluatedAt: UtcTimestamp,
): void => {
  const snapshot = "officialAsset" in data ? data.officialAsset.snapshot : "snapshot" in data ? data.snapshot : undefined;
  if (
    (snapshot !== undefined && snapshot.sourceObservedAt > evaluatedAt) ||
    ("archive" in data && data.archive.observedAt > evaluatedAt)
  ) {
    throw new TypeError("Trade-history observation exceeds evaluation time.");
  }
};
