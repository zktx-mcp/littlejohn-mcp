import {ethereumMarketAssets, productChainId} from "../registry/client.js";
import {formatAmount} from "../evm/amounts.js";
import { presentationCopy as copy, robinhoodStatusText, readReasonCopy, freshnessText, coverageText, networkText } from "./presentation-copy.js";
import type {StockTokenTradeHistoryPeriod} from "../stock-token-trade-history/period-contract.js";
import type {StockTokenTradeHistoryData} from "../stock-token-trade-history/result.js";
import type {StockTokenTradeHistorySourceReason} from "../stock-token-trade-history/source-semantics.js";

type PreArchiveUnavailable = Extract<
  StockTokenTradeHistoryData,
  { readonly reason: string }
>;
export type StockTokenTradeHistoryUnavailableReason =
  | PreArchiveUnavailable["reason"]
  | StockTokenTradeHistorySourceReason;

const unavailableReasonText = {
  ...readReasonCopy,
  no_registered_market: "This asset has no registered trade-history market on the selected network.",
  history_source_not_configured: "No trade-history source is connected for this market.",
};
const coverageLimitationText = { before_published_coverage: copy.chart.before, after_published_coverage: copy.chart.after, internal_coverage_gap: "The published coverage contains gaps." } as const;

type AvailableTradeHistory = Extract<
  StockTokenTradeHistoryData,
  { readonly status: "available" }
>;

export const historyCurrencyUnits = (series: AvailableTradeHistory) => "market" in series
  ? {base: series.symbol, baseDecimals: series.baseDecimals, quote: ethereumMarketAssets[1].symbol, quoteDecimals: series.quoteDecimals}
  : {base: series.symbol, baseDecimals: series.tokenDecimals.value, quote: "USDG", quoteDecimals: series.archive.root.usdgDecimals};

export const tradeHistoryCoverageMeaning = (position: AvailableTradeHistory["positions"][number]): string => {
  if (position.coverage === "unavailable") return copy.chart.emptyUnavailable;
  if (position.coverage === "partial") return position.candle ? copy.chart.partialCandle : copy.chart.emptyPartial;
  return position.candle ? "Qualifying trades occurred in this complete interval." : copy.chart.emptyComplete;
};

export const stockTokenTradeHistoryLabel = (result: StockTokenTradeHistoryData): string => {
  const sourceName = "officialAsset" in result
    ? result.officialAsset.member.sourceName
    : undefined;
  return sourceName === undefined || sourceName === null || sourceName === result.symbol
    ? result.symbol
    : `${sourceName} · ${result.symbol}`;
};

export const stockTokenTradeHistoryUnavailableReason = (
  result: Extract<StockTokenTradeHistoryData, { readonly status: "unavailable" }>,
): StockTokenTradeHistoryUnavailableReason => "reason" in result
  ? result.reason
  : result.archive.reason;

export const stockTokenTradeHistoryUnavailableReasonLabel = (
  reason: StockTokenTradeHistoryUnavailableReason,
): string => unavailableReasonText[reason];

export const stockTokenTradeHistoryPeriodLabel = (
  period: StockTokenTradeHistoryPeriod,
): string => `${period.count} ${period.unit}${period.count === 1 ? "" : "s"}`;

export const stockTokenTradeHistoryResolutionLabel = (
  intervalSeconds: number,
): string => intervalSeconds % 86_400 === 0
  ? `${intervalSeconds / 86_400}-day`
  : intervalSeconds % 3_600 === 0
    ? `${intervalSeconds / 3_600}-hour`
    : `${intervalSeconds / 60}-minute`;

export const stockTokenTradeCoverageLimitationLabel = (
  limitation: keyof typeof coverageLimitationText,
): string => coverageLimitationText[limitation];

export const stockTokenTradeHistoryNoTradeLabel = (
  result: AvailableTradeHistory,
): string | undefined => {
  if (result.positions.some((position) => position.candle !== null)) return undefined;
  return result.positions.every((position) => position.coverage === "complete")
    ? copy.chart.allEmpty
    : copy.chart.allEmptyUnknown;
};

export const stockTokenTradeHistoryRequestedCoverageLabel = (
  result: AvailableTradeHistory,
): string => {
  const intervals: string[] = [];
  let from = result.coverage.fromTimestamp;
  for (const gap of result.coverage.gaps ?? []) {
    intervals.push(`${from} to ${gap.fromTimestamp}`);
    from = gap.untilTimestamp;
  }
  intervals.push(`${from} to ${result.coverage.untilTimestamp}`);
  return intervals.join(", ");
};

export const stockTokenTradeHistoryRequestCutCandleWarning = (
  result: AvailableTradeHistory,
): string | undefined => result.positions.some((position) =>
  position.coverage === "partial" && position.candle !== null)
  ? copy.chart.partialCandle
  : undefined;

export const stockTokenTradeHistoryHumanSummary = (
  result: StockTokenTradeHistoryData, evaluatedAt: string,
): string => {
  const lines = [
    copy.title.history,
    `Network: ${networkText("chainId" in result ? result.chainId : productChainId)}`,
    `Token: ${stockTokenTradeHistoryLabel(result)}`,
    `Requested period: ${stockTokenTradeHistoryPeriodLabel(result.period)}`,
  ];
  if (result.status === "unavailable") {
    lines.push(
      "Status: Unavailable",
      `Reason: ${stockTokenTradeHistoryUnavailableReasonLabel(
        stockTokenTradeHistoryUnavailableReason(result),
      )}`,
    );
    if ("member" in result) lines.push(`${copy.label.robinhoodAssetStatus}: ${robinhoodStatusText(result.member.status)}`);
    if ("archive" in result) {
      lines.push(
        `${copy.label.freshness}: ${result.freshness === "unknown"
          ? "Unknown"
          : result.freshness === "current" ? "Current" : "Stale"}`,
        freshnessText(result.freshness, evaluatedAt),
        `Reached scope: ${"scope" in result.archive ? result.archive.scope : "selected_period"}`,
      );
      if ("root" in result.archive) {
        lines.push(`Published through: ${result.archive.root.currentUntil.timestamp}`);
      }
    }
    return lines.join("\n");
  }
  lines.push(
    freshnessText(result.freshness, evaluatedAt),
    coverageText(result.coverage.status, true),
    `${copy.label.requestedPeriod}: ${result.requestedStart} to ${result.requestedEnd}`,
    `${copy.label.freshness}: ${result.freshness === "current" ? "Current" : "Stale"}`,
    `Published through: ${result.archive.root.currentUntil.timestamp}`,
    `${copy.label.coverage}: ${result.coverage.status === "complete" ? "Complete" : "Partial"}`,
    `${copy.label.availablePeriod}: ${stockTokenTradeHistoryRequestedCoverageLabel(result)}`,
    `Resolution: ${result.resolution.label} (${stockTokenTradeHistoryResolutionLabel(
      result.resolution.intervalSeconds,
    )})`,
    ...result.coverage.limitations.map((limitation) =>
      `Limitation: ${stockTokenTradeCoverageLimitationLabel(limitation)}`),
  );
  for (const gap of result.coverage.gaps ?? []) lines.push(`No published data: ${gap.fromTimestamp} to ${gap.untilTimestamp}`);
  const requestCutWarning = stockTokenTradeHistoryRequestCutCandleWarning(result);
  if (requestCutWarning !== undefined) lines.push(`Warning: ${requestCutWarning}`);
  const latest = result.positions.findLast((position) => position.candle !== null)?.candle;
  if (latest === undefined || latest === null) {
    const noTrade = stockTokenTradeHistoryNoTradeLabel(result);
    if (noTrade === undefined) throw new TypeError("Trade-history result has no latest-candle meaning.");
    lines.push(noTrade);
  } else {
    const units = historyCurrencyUnits(result);
    lines.push(
      `Latest chart close: ${latest.close.numerator} / ${latest.close.denominator} ${units.quote}`,
      `Latest candle volume: ${formatAmount(latest.baseVolumeRaw, String(units.baseDecimals))} ${units.base}, ${formatAmount(latest.quoteVolumeRaw, String(units.quoteDecimals))} ${units.quote}`,
      `Trades observed: ${latest.observedStart} to ${latest.observedEnd}`,
    );
  }
  let from = 0;
  while (from < result.positions.length) {
    const first = result.positions[from]!;
    const meaning = tradeHistoryCoverageMeaning(first);
    let until = from + 1;
    while (until < result.positions.length && tradeHistoryCoverageMeaning(result.positions[until]!) === meaning) {
      until++;
    }
    lines.push(`${first.representedStart} to ${result.positions[until - 1]!.representedEnd}: ${meaning}`);
    from = until;
  }
  return lines.join("\n");
};
