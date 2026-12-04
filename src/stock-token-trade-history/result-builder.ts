import {ethereumMainnetId, ethereumUsdcDecimals, nativeAssetUnitFor} from "../registry/client.js";
import type {MarketHistoryArchive} from "./ports.js";
import {deepFreezeValue, type UtcTimestamp} from "../core/index.js";
import {type ChainAnchor} from "../evm/primitives.js";
import {
  projectOfficialAssetSnapshotEvidence,
  type CommittedOfficialAssetSnapshot,
  type StockFactoryVerification,
  type StockFactoryVerificationResult,
} from "../registry/index.js";
import {
  admitEthereumHistoryPublication, assertStockTokenTradeHistoryData, ethereumHistorySourceSchema, ethereumHistoryMarket,
  type EthereumHistoryRead,
  deriveStockTokenTradeHistoryArchiveFreshness,
  stockTokenTradeHistoryOfficialAssetSchema,
  stockTokenTradeHistoryRequestAtBlock,
  type StockTokenTradeHistoryData,
} from "./result.js";
import type { StockTokenTradeHistoryInput } from "./period-contract.js";
import {
  admitStockTokenTradeHistorySourceResult, HistorySourceDataError, stockTokenTradeHistorySourceIdentity, stockTokenTradeHistorySourceShapeLimits,
  projectMarketHistory,
  type StockTokenTradeHistorySourceResult,
} from "./source-semantics.js";

type StockTokenTradeHistoryOfficialResolution =
  | Readonly<{ readonly status: "unavailable"; readonly data: StockTokenTradeHistoryData }>
  | Readonly<{
      readonly status: "resolved";
      readonly officialAsset: ReturnType<typeof stockTokenTradeHistoryOfficialAssetSchema.parse>;
    }>;

export const resolveStockTokenTradeHistoryOfficialAsset = (
  input: StockTokenTradeHistoryInput,
  snapshotInput: CommittedOfficialAssetSnapshot,
): StockTokenTradeHistoryOfficialResolution => {
  const evidence = projectOfficialAssetSnapshotEvidence(snapshotInput);
  const matches = snapshotInput.members.filter(member => "tokenAddress" in input ? member.contractAddress === input.tokenAddress
    : "symbol" in input && member.sourceSymbol === input.symbol);
  const label = "symbol" in input ? input.symbol : "tokenAddress" in input ? input.tokenAddress : "ETH";
  if (matches.length === 0) {
    return Object.freeze({
      status: "unavailable",
      data: assertStockTokenTradeHistoryData(input, {
        status: "unavailable",
        reason: "official_asset_not_found",
        symbol: label,
        period: input.period,
        snapshot: evidence,
      }),
    });
  }
  if (matches.length > 1) {
    return Object.freeze({
      status: "unavailable",
      data: assertStockTokenTradeHistoryData(input, {
        status: "unavailable",
        reason: "official_asset_symbol_ambiguous",
        symbol: label,
        period: input.period,
        snapshot: evidence,
        candidateAssetUids: matches.map((member) => member.assetUid).sort(),
      }),
    });
  }
  const member = matches[0]!;
  if (member.status !== "active") return Object.freeze({
    status: "unavailable",
    data: assertStockTokenTradeHistoryData(input, {
      status: "unavailable", reason: "official_asset_not_active", symbol: member.sourceSymbol ?? member.contractAddress,
      period: input.period, snapshot: evidence, member,
    }),
  });
  return Object.freeze({
    status: "resolved",
    officialAsset: deepFreezeValue(stockTokenTradeHistoryOfficialAssetSchema.parse({
      member,
      snapshot: evidence,
    })),
  });
};

export const createStockTokenTradeHistoryStockFactoryUnavailable = (input: Readonly<{
  readonly request: StockTokenTradeHistoryInput;
  readonly officialAsset: ReturnType<typeof stockTokenTradeHistoryOfficialAssetSchema.parse>;
  readonly block: ChainAnchor;
  readonly stockFactory: Extract<StockFactoryVerificationResult, { readonly status: "unavailable" }>;
}>): StockTokenTradeHistoryData => assertStockTokenTradeHistoryData(input.request, {
  status: "unavailable",
  reason: "stock_factory_unavailable",
  symbol: input.officialAsset.member.sourceSymbol ?? input.officialAsset.member.contractAddress,
  period: input.request.period,
  officialAsset: input.officialAsset,
  block: input.block,
  stockFactory: input.stockFactory,
});

export const createStockTokenTradeHistoryDecimalsUnavailable = (input: Readonly<{
  readonly request: StockTokenTradeHistoryInput;
  readonly officialAsset: ReturnType<typeof stockTokenTradeHistoryOfficialAssetSchema.parse>;
  readonly block: ChainAnchor;
  readonly stockFactory: StockFactoryVerification;
}>): StockTokenTradeHistoryData => assertStockTokenTradeHistoryData(input.request, {
  status: "unavailable",
  reason: "token_decimals_unavailable",
  symbol: input.officialAsset.member.sourceSymbol ?? input.officialAsset.member.contractAddress,
  period: input.request.period,
  officialAsset: input.officialAsset,
  block: input.block,
  stockFactory: input.stockFactory,
  tokenDecimals: { status: "unavailable", reason: "call_reverted" },
});

export const createStockTokenTradeHistoryArchiveResult = (input: Readonly<{
  readonly request: StockTokenTradeHistoryInput;
  readonly officialAsset: ReturnType<typeof stockTokenTradeHistoryOfficialAssetSchema.parse>;
  readonly block: ChainAnchor;
  readonly stockFactory: StockFactoryVerification;
  readonly tokenDecimals: number;
  readonly source: StockTokenTradeHistorySourceResult;
}>): StockTokenTradeHistoryData => {
  const request = stockTokenTradeHistoryRequestAtBlock(input.request, input.block);
  const sourceInput = {
    baseCurrencyAddress: input.officialAsset.member.contractAddress,
    baseCurrencyDecimals: input.tokenDecimals,
    requestedStart: request.requestedStart,
    requestedEnd: request.requestedEnd,
    canonicalBlock: input.block,
    resolution: request.resolution.label,
  } as const;
  const source = admitStockTokenTradeHistorySourceResult(sourceInput, input.source);
  const common = {
    symbol: input.officialAsset.member.sourceSymbol ?? input.officialAsset.member.contractAddress,
    period: input.request.period,
    officialAsset: input.officialAsset,
    block: input.block,
    stockFactory: input.stockFactory,
    tokenDecimals: { status: "available" as const, value: input.tokenDecimals },
    ...request,
  };
  if (source.status === "unavailable") {
    return assertStockTokenTradeHistoryData(input.request, {
      status: "unavailable",
      ...common,
      archive: source,
      freshness: deriveStockTokenTradeHistoryArchiveFreshness({
        requestedEnd: request.requestedEnd,
        ...(source.scope === "catalog_root"
          ? {}
          : { currentUntil: source.root.currentUntil.timestamp }),
      }),
    });
  }
  const publicData = projectMarketHistory({
    sourceInput,
    quoteDecimals: stockTokenTradeHistorySourceIdentity.usdgDecimals,
    coverage: source.coverage,
    resolutionOwnerMonths: source.resolutionMembers.map((entry) => entry.ownerMonth),
    candles: source.candles,
  });
  if (!publicData) throw new TypeError("Available archive does not intersect the request.");
  const requiredPoolIds = new Set<string>(
    publicData.positions.flatMap((position) => position.poolId === null
      ? []
      : [position.poolId]),
  );
  const pools = Object.fromEntries(Object.entries(source.pools)
    .filter(([poolId]) => requiredPoolIds.has(poolId)));
  const data = {
    status: "available" as const,
    ...common,
    archive: {
      observedAt: source.observedAt,
      root: source.root,
      base: source.base,
      monthMembers: [...source.monthMembers],
      resolutionMembers: [...source.resolutionMembers],
      pools,
    },
    freshness: deriveStockTokenTradeHistoryArchiveFreshness({
      requestedEnd: request.requestedEnd,
      currentUntil: source.root.currentUntil.timestamp,
    }),
    ...publicData,
  };
  return assertStockTokenTradeHistoryData(input.request, data);
};

export const createEthereumHistoryResult = (
  input: StockTokenTradeHistoryInput, block: ChainAnchor, quoteDecimals: typeof ethereumUsdcDecimals,
  publication: Awaited<ReturnType<MarketHistoryArchive["read"]>>, observedAt: UtcTimestamp,
): EthereumHistoryRead => {
  const request = stockTokenTradeHistoryRequestAtBlock(input, block);
  if (!Array.isArray(publication?.coverage) || !Array.isArray(publication.candles) ||
      publication.coverage.length > stockTokenTradeHistorySourceShapeLimits.statePoolPeriods ||
      publication.candles.length > request.resolution.positionCount) {
    throw new HistorySourceDataError("Invalid Ethereum history coverage or candle list.");
  }
  const supplied = ethereumHistorySourceSchema.safeParse(publication);
  if (!supplied.success) throw new HistorySourceDataError("Invalid Ethereum history publication.", {cause: supplied.error});
  const {coverage: segments, candles} = supplied.data;
  const archive = {...supplied.data.archive, observedAt};
  const boundaries = admitEthereumHistoryPublication(block, request.resolution.label, archive);
  const baseDecimals = Number(nativeAssetUnitFor(ethereumMainnetId)!.decimals);
  boundaries.admitSegments(segments);
  if (segments.some(segment => segment.poolId !== ethereumHistoryMarket.poolId)) {
    throw new HistorySourceDataError("Unexpected history pool.");
  }
  boundaries.admitCandles(candles);
  const sourceInput = {canonicalBlock: block, requestedStart: request.requestedStart, requestedEnd: request.requestedEnd,
    baseCurrencyDecimals: baseDecimals, resolution: request.resolution.label};
  const published = archive.root.currentUntil;
  const common = {chainId: ethereumMainnetId, symbol: "ETH" as const, period: input.period, market: ethereumHistoryMarket,
    block, baseDecimals, quoteDecimals, archive, ...request,
    freshness: deriveStockTokenTradeHistoryArchiveFreshness({requestedEnd: request.requestedEnd, currentUntil: published.timestamp})};
  const derived = projectMarketHistory({
    sourceInput, quoteDecimals, coverage: segments, candles,
    resolutionOwnerMonths: archive.resolutionMembers.map(member => member.ownerMonth),
  });
  if (!derived) return {...common, status: "unavailable", reason: "outside_published_coverage"};
  return {...common, status: "available", ...derived};
};
