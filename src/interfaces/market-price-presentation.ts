import { networkText, robinhoodStatusText, presentationCopy as copy, readReasonCopy } from "./presentation-copy.js";
import {formatAmount} from "../evm/amounts.js";
import {formatRationalForDisplay} from "../evm/numeric-display.js";
import type { PricedPool, PoolPricesData, MarketAssetsData } from "../market-prices/result.js";
import {poolSpotPriceScope} from "../market-prices/capability-evidence.js";
import type {ChainAnchor} from "../evm/primitives.js";
import type { PoolPriceReadReason } from "../protocols/pool-price-contract.js";

const reasonLabels: Record<PoolPriceReadReason, string> = readReasonCopy;

export const poolPriceStatusText = (row: PricedPool): string => row.status === "verified" ? "Pool state verified"
  : row.status === "unsupported" ? readReasonCopy.unsupportedPool
    : reasonLabels[row.reason];
export const poolPriceValueText = (row: PricedPool, quote: string): string => {
  if (row.status !== "verified") return copy.label.unavailable;
  const display = formatRationalForDisplay(row.price);
  return `${display.relation === "approximately" ? "≈ " : ""}${display.coefficient}${display.notation === "scientific" ? `e${display.exponent >= 0 ? "+" : ""}${display.exponent}` : ""} ${quote}`;
};
const percent = (millionths: string) => `${formatAmount(millionths, "4")}%`;
export const marketPriceLabels = (data: Extract<PoolPricesData, {status: "available"}>) => {
  const stock = "member" in data;
  const base = stock ? "Stock Token" : "ETH";
  const quote = stock ? "USDG" : "USDC";
  return {base, quote, unit: `${quote} per ${base}`, quoteAddress: data.quoteAsset.address,
    token: stock ? data.member.sourceSymbol ?? data.member.contractAddress : base,
    candidateSource: stock ? data.source.sourceOwner : "Product-selected market"};
};
export const poolPriceFeeText = (row: PricedPool, market: ReturnType<typeof marketPriceLabels>): string => {
  if (row.status !== "verified") return copy.label.unavailable;
  const state = row.state;
  if (state.protocol !== "uniswap_v4") return percent(state.swapFeeMillionths);
  const protocol = state.token0 !== market.quoteAddress ?
    [state.protocolFee0To1Millionths, state.protocolFee1To0Millionths] :
    [state.protocolFee1To0Millionths, state.protocolFee0To1Millionths];
  return `Observed LP fee: ${percent(state.lpFeeMillionths)}${state.dynamicFee ? " (dynamic)" : ""}; ` +
    `protocol fee ${market.base}→${market.quote}: ${percent(protocol[0]!)}; ${market.quote}→${market.base}: ${percent(protocol[1]!)}`;
};
export const marketPriceLimitations = Object.freeze([poolSpotPriceScope, copy.scope.pools]);

export const poolPriceFields = (row: PricedPool, market: ReturnType<typeof marketPriceLabels>, block: ChainAnchor) => {
  type PriceField = [string, string];
  const fields: [price: PriceField, status: PriceField, fee: PriceField, ...basis: PriceField[]] = [
    [copy.label.price, poolPriceValueText(row, market.quote)],
    [copy.label.status, poolPriceStatusText(row)],
    [copy.label.poolFee, poolPriceFeeText(row, market)],
  ];
  if (row.status === "verified") {
    fields.push([copy.label.priceBasis, `Uniswap pool state on ${networkText(row.state.chainId)} at block ${block.blockNumber}`]);
  }
  return fields;
};
export const marketPriceUnavailableText = (data: Exclude<PoolPricesData, { status: "available" }>): string => {
  if (data.status === "asset_unavailable" && "quoteAsset" in data) {
    if (data.reason === "token_decimals_inconsistent") {
      return `USDC unit conflict at block ${data.block.blockNumber}. The registry expects ${data.expectedQuoteDecimals} decimals. The contract returned ${data.observedQuoteDecimals}.`;
    }
    return `USDC decimals could not be read at block ${data.block.blockNumber}.`;
  }
  if (data.status === "market_unavailable") return "No supported market for this asset on the selected chain.";
  if (data.status === "selection_unavailable" && data.reason === "official_asset_not_active") {
    return `${readReasonCopy.official_asset_not_active} ${copy.label.robinhoodAssetStatus}: ${robinhoodStatusText(data.candidates[0]!.status)}`;
  }
  return readReasonCopy[data.reason === "official_asset_ambiguous" ? "official_asset_symbol_ambiguous" : data.reason];
};
export const poolPricesHumanSummary = (data: PoolPricesData): string => {
  if (data.status !== "available") return [copy.title.prices, data.chainId, marketPriceUnavailableText(data),
    ...(data.status === "selection_unavailable" ? data.candidates.map((member) => `${member.sourceSymbol ?? member.sourceName ?? "Official token"}: ${member.contractAddress}`) : [])].join("\n");
  const market = marketPriceLabels(data);
  return [
    `${copy.title.prices}: ${market.token} (${data.chainId})`, market.unit,
    `${copy.label.block}: ${data.block.blockNumber}`, `${copy.label.asOf}: ${data.block.blockTimestamp}`,
    `${copy.label.candidateSource}: ${market.candidateSource}`,
    ...marketPriceLimitations,
    ...(data.pools.length === 0 ? [copy.scope.empty] : data.pools.flatMap((row) => [
      `${row.candidate.protocol ?? row.candidate.sourceDexId} — ${row.candidate.poolId}`,
      ...poolPriceFields(row, market, data.block).map(([label, text]) => `${label}: ${text}`),
      ...(row.status === "verified" && row.state.protocol === "uniswap_v4" && row.state.dynamicFee
        ? [copy.scope.dynamicFee] : []),
    ])),
  ].join("\n");
};
export const robinhoodListingRow = (member: Extract<MarketAssetsData, {snapshot: unknown}>["members"][number]) => ({
  symbol: member.sourceSymbol ?? "Symbol unavailable",
  name: member.sourceName,
  address: member.contractAddress,
  status: robinhoodStatusText(member.status),
});
export const marketAssetsHumanSummary = (data: MarketAssetsData): string => {
  if ("assets" in data) return [copy.title.marketAssets, data.chainId, "Product-selected market assets",
    ...data.assets.map(row => `${row.symbol} — ${row.role} — ${row.asset.kind === "native" ? "Native currency" : row.asset.address}`),
    data.deploymentSource].join("\n");
  return [copy.title.marketAssets, data.chainId, `${copy.label.asOf}: ${data.snapshot.sourceObservedAt}`, copy.scope.officialListing,
    ...data.members.map(robinhoodListingRow).map(row => `${row.symbol} — ${row.name ?? "Name unavailable"} — ${row.address} — ${copy.label.robinhoodAssetStatus}: ${row.status}`)].join("\n");
};
