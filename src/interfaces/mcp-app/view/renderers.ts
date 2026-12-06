import { unavailableExchangeTitle, presentationCopy as copy, statusCopy, connectionCopy, connectionStatusCopy, walletOperationCopy, failureCopy, failureDetailsFields, visibilityText, networkText, requestedWalletNetworks, walletNamespaceAccountFields, robinhoodStatusText, permissionText, tokenTextIssue, addressCodeCopy, savedSignatureText, cardTimeText, type StatusCopy, type PresentationRole } from "../../presentation-copy.js";
import { projectAccountAssetCollectionView, officialSnapshotStatusText } from "../../account-assets-presentation.js";
import { selectionAccountFields, tokenReviewPresentation } from "../../token-presentation.js";
import type { ViewIssue } from "./tool-result.js";
import {
  marketPriceLabels, poolPriceFields,
  robinhoodListingRow, marketPriceLimitations, marketPriceUnavailableText,
} from "../../market-price-presentation.js";
import type { ApplicationFailure } from "../../../core/client.js";
import { receiptApplicationContracts } from "../../../receipt-activity/application-contracts.js";
import { exchangeReviewSections, transactionLookupSections, transactionRecordSections, transactionListSections, type TransactionPresentationSection } from "../../exchange-presentation.js";
import { signingReviewPresentation, signingOutcomeText } from "../../signing-presentation.js";
import { walletOutcomePresentation, walletReceiptLookupText } from "../../exchange-presentation.js";
import { cardErrorRegistry, type CardRecord, type CardOperationProjection } from "../card-contract.js";
import type { SigningOutcome } from "../../../review/signing-contracts.js";
import {addressInspectCapability, type AddressInspectData} from "../../../chain/read-contracts.js";
import {formatAmount} from "../../../evm/amounts.js";
import {getCapabilityDefinitionSnapshot, canonicalJsonStringify, captureCanonicalJson, type CanonicalJson, type CapabilitySuccess} from "../../../core/client.js";
import {type ContractAnalysis, type ContractControlFailureReason} from "../../../intelligence/analysis-contract.js";
import {type WalletConnectionData} from "../../../wallet/connection-contract.js";
import {deriveCaip10Account, type EvmAccountIdentity} from "../../../evm/identities.js";
import type {WalletAccountSelection, WalletSelectAccountSuccess} from "../../../wallet/account-selection-contract.js";
import {
  type AccountAssetCollectionSuccess,
} from "../../../account-assets/client.js";
import {
  tokenInspectCapability,
  type TokenCatalogOperation,
  type TokenInspectionSuccess,
  type TokenSelectionDetail,
  type TokenSelectionListResult,
  type TokenSelectionReviewResult,
} from "../../../token-catalog/client.js";
import type {
  StockTokenTradeHistoryAvailableData,
  StockTokenTradeHistoryData,
} from "../../../stock-token-trade-history/result.js";
import {
  createTradeHistoryChartPresentation,
  type TradeHistoryChartMountDescription,
} from "./trade-history-chart.js";
import type {
  WalletManagementOperation,
  WalletQrMatrix,
  WalletReviewResult,
  WalletDisconnectTarget,
} from "../../../wallet/contracts.js";
import {
  presentationContractRegistry,
  presentationContracts,
  type PresentationContractEntry,
  type PresentationContractResult,
} from "../registry.js";
import {
  historyCurrencyUnits, tradeHistoryCoverageMeaning,
  stockTokenTradeHistoryLabel,
  stockTokenTradeHistoryNoTradeLabel,
  stockTokenTradeHistoryPeriodLabel,
  stockTokenTradeHistoryRequestCutCandleWarning,
  stockTokenTradeHistoryRequestedCoverageLabel,
  stockTokenTradeHistoryUnavailableReason,
  stockTokenTradeHistoryUnavailableReasonLabel,
} from "../../stock-token-trade-history-presentation.js";

type AddressInspectionResult = CapabilitySuccess<AddressInspectData>;
type WalletConnectionResult = CapabilitySuccess<WalletConnectionData>;

const element = <Tag extends keyof HTMLElementTagNameMap>(
  tag: Tag,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[Tag] => {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

type EvidenceStatus = "current" | "stale" | "complete" | "partial" | "unavailable";

type SummaryField = readonly [label: string, value: string, evidenceRole?: EvidenceStatus];

interface PresentationRenderContext {
  readonly normalizedInput?: CanonicalJson;
  readonly walletQr?: WalletQrMatrix;
  registerTradeHistoryChart(description: TradeHistoryChartMountDescription): void;
}

const setFieldValue = (rendered: HTMLElement, label: string, value: string): void => {
  if ([copy.label.account, copy.label.accountToUse, copy.label.token, copy.label.tokenAddress, copy.label.transactionHash,
    copy.label.recipient, copy.label.spender, copy.label.replacesTransaction, "Address"].some(subject => subject === label) && /^0x[0-9a-f]+$/iu.test(value)) {
    const identifier = element("span", "identifier");
    identifier.tabIndex = 0;
    identifier.title = value;
    const preview = element("span", "identifier-preview", `${value.slice(0, 6)}…${value.slice(-4)}`);
    preview.setAttribute("aria-hidden", "true");
    identifier.append(preview, element("span", "identifier-full", value));
    rendered.append(identifier);
  } else rendered.textContent = value;
};

const appendField = (list: HTMLDListElement, [label, value, evidenceRole]: SummaryField): void => {
  const rendered = element("dd", evidenceRole === undefined ? "field-value" : `field-value status-${evidenceRole}`);
  setFieldValue(rendered, label, value);
  list.append(element("dt", "field-label", label), rendered);
};

const summary = (fields: readonly SummaryField[]): HTMLDListElement => {
  const list = element("dl", "summary-grid");
  for (const field of fields) appendField(list, field);
  return list;
};

const factsTable = (label: string, fields: readonly SummaryField[]): HTMLTableElement => {
  const table = element("table", "facts-table");
  table.setAttribute("aria-label", label);
  const body = table.createTBody();
  for (const [field, value, evidenceRole] of fields) {
    const row = body.insertRow();
    const heading = element("th", "field-label", field);
    heading.scope = "row";
    const cell = element("td", evidenceRole === undefined ? "field-value" : `field-value status-${evidenceRole}`);
    setFieldValue(cell, field, value);
    row.append(heading, cell);
  }
  return table;
};

const exactRationalText = (value: Readonly<{
  readonly numerator: string;
  readonly denominator: string;
}>): string =>
  `${value.numerator} / ${value.denominator}`;

const coverageLabels = copy.coverage;

const contractControlFailureLabels = Object.freeze({
  deployment_unresolved: "The contract deployment is unresolved.",
  exact_abi_unavailable: "An exact ABI is unavailable.",
  source_inconsistent: "The source evidence is inconsistent.",
  call_reverted: "The control read reverted.",
  malformed_return: "The control read returned malformed data.",
} satisfies Readonly<Record<ContractControlFailureReason, string>>);

const contractProxyReasonLabels = Object.freeze({
  conflicting_supported_proxy_markers: "Supported proxy markers conflict.",
  admin_without_supported_implementation:
    "A proxy administrator was observed without a supported implementation.",
  malformed_eip1967_address_storage: "The EIP-1967 address storage is malformed.",
  beacon_implementation_reverted: "The beacon implementation read reverted.",
  malformed_beacon_implementation: "The beacon returned a malformed implementation address.",
  implementation_runtime_code_empty: "The resolved implementation has no runtime code.",
  implementation_terminality_unresolved:
    "The first-hop implementation is not terminal within the supported proxy boundary.",
} satisfies Readonly<Record<
  Extract<ContractAnalysis["proxy"], { status: "unresolved" }>["reason"],
  string
>>);

const tokenStandardStatusLabels = copy.standard;

const addressScopeLimitations = getCapabilityDefinitionSnapshot(
  addressInspectCapability,
).staticScopeExclusions.map((value) => value.message);
const tokenScopeLimitations = getCapabilityDefinitionSnapshot(
  tokenInspectCapability,
).staticScopeExclusions.map((value) => value.message);

const noticeList = (
  heading: "Warnings" | "Limitations",
  values: readonly string[],
): HTMLUListElement => {
  const list = element("ul", heading === "Warnings" ? "warning-list" : "limitation-list");
  list.setAttribute("aria-label", heading);
  for (const value of values) {
    const item = element("li", heading === "Warnings" ? "warning-item" : "limitation-item");
    item.append(
      element(
        "strong",
        "notice-label",
        heading === "Warnings" ? "Warning: " : "Limitation: ",
      ),
      document.createTextNode(value),
    );
    list.append(item);
  }
  return list;
};

const noticeSection = (
  heading: "Warnings" | "Limitations",
  values: readonly string[],
): HTMLElement | undefined => {
  if (values.length === 0) return undefined;
  const region = element("section", heading === "Warnings" ? "warning-group" : "limitation-group");
  region.append(element("h2", "section-title", heading));
  region.append(noticeList(heading, values));
  return region;
};

const appendNotices = (
  output: DocumentFragment,
  heading: "Warnings" | "Limitations",
  values: readonly string[],
): void => {
  const region = noticeSection(heading, values);
  if (region !== undefined) output.append(region);
};

const appendWarnings = (output: DocumentFragment, warnings: readonly string[]): void => {
  appendNotices(output, "Warnings", warnings);
};

const disclosure = (
  label: string,
  content: readonly HTMLElement[],
): HTMLDetailsElement => {
  const details = element("details", "disclosure");
  details.append(element("summary", "disclosure-label", label), ...content);
  return details;
};

const appendDetails = (output: HTMLElement | DocumentFragment, details: readonly HTMLDetailsElement[]): void => {
  const [only] = details;
  if (only === undefined) return;
  output.append(details.length === 1 ? only : disclosure(copy.label.details, details));
};

const deferredDisclosure = (
  label: string,
  content: () => readonly HTMLElement[],
): HTMLDetailsElement => {
  const details = element("details", "disclosure");
  details.append(element("summary", "disclosure-label", label));
  const materialize = (): void => {
    if (!details.open) return;
    details.append(...content());
    details.removeEventListener("toggle", materialize);
  };
  details.addEventListener("toggle", materialize);
  return details;
};

const appendCapabilityContext = <Data>(
  output: DocumentFragment,
  result: CapabilitySuccess<Data>,
): void => {
  if (result.evidence.coverage.status !== "complete") {
    output.append(summary([[
      copy.label.coverage,
      coverageLabels[result.evidence.coverage.status],
      result.evidence.coverage.status,
    ]]));
  }
  appendWarnings(output, result.warnings.map((warning) => warning.message));
};

const exactValueTable = (
  captionText: string,
  headings: readonly string[],
  rows: readonly (readonly string[])[],
): HTMLTableElement => {
  const table = element("table", "history-values");
  const caption = element("caption", "section-title", captionText);
  const head = element("thead");
  const headingRow = element("tr");
  for (const label of headings) headingRow.append(element("th", undefined, label));
  head.append(headingRow);
  const body = element("tbody");
  for (const values of rows) {
    const row = element("tr");
    for (const value of values) row.append(element("td", "exact-cell", value));
    body.append(row);
  }
  table.append(caption, head, body);
  return table;
};

const tradeHistoryValues = (series: StockTokenTradeHistoryAvailableData): HTMLTableElement => {
  const units = historyCurrencyUnits(series);
  return exactValueTable(
    copy.chart.intervals,
    [copy.label.intervalStart, copy.label.intervalEnd, copy.label.displayedFrom, copy.label.displayedUntil,
      copy.label.coverage, copy.label.dataLimits, "Pool ID", `${copy.label.firstPrice} (${units.quote})`, `${copy.label.highestPrice} (${units.quote})`,
      `${copy.label.lowestPrice} (${units.quote})`, `${copy.label.lastPrice} (${units.quote})`, `${units.quote} volume`, `${copy.label.tokenVolume} (${series.symbol})`,
      copy.label.tradeCount, copy.label.observedFrom, copy.label.observedUntil],
    series.positions.map(position => {
      const candle = position.candle;
      const absent = copy.label.notApplicable;
      return [position.naturalStart, position.naturalEnd, position.representedStart, position.representedEnd,
        coverageLabels[position.coverage], tradeHistoryCoverageMeaning(position), position.poolId ?? copy.label.unavailable,
        ...[candle?.open, candle?.high, candle?.low, candle?.close].map(price => price === undefined ? absent : exactRationalText(price)),
        candle === null ? absent : `${formatAmount(candle.quoteVolumeRaw, String(units.quoteDecimals))} ${units.quote}`,
        candle === null ? absent : `${formatAmount(candle.baseVolumeRaw, String(units.baseDecimals))} ${series.symbol}`,
        candle?.tradeCount ?? absent, candle?.observedStart ?? absent, candle?.observedEnd ?? absent];
    }),
  );
};

const renderAccountAssets = (value: AccountAssetCollectionSuccess): DocumentFragment => {
  const view = projectAccountAssetCollectionView(value, "card");
  const output = document.createDocumentFragment();
  output.append(factsTable(copy.title.accountBalances, [[copy.label.account, view.account.address], [copy.label.network, networkText(view.account.chainId)], [copy.label.balance, view.nativeBalance]]));
  for (const explanation of view.balanceExplanations) output.append(element("p", "supporting-copy", explanation));
  const list = element("ul", "item-list");
  const details: HTMLDetailsElement[] = [];
  const counts = new Map<string, number>();
  for (const {identity} of view.assets) counts.set(identity.label, (counts.get(identity.label) ?? 0) + 1);
  for (const asset of view.assets) {
    const {label, address} = asset.identity;
    const title = (counts.get(label) ?? 0) > 1 ? `${label} · ${address}` : label;
    const item = element("li", "item");
    item.append(element("h2", "section-title", title), factsTable(title, [
      ...asset.quantity.fields,
      ...(asset.classification.kind === "robinhood_stock_token" ? [[copy.label.robinhoodAssetStatus, asset.classification.status] as const] : []),
    ]));
    for (const limitation of asset.quantity.limitations) item.append(element("p", "supporting-copy", limitation));
    for (const warning of asset.identity.warnings) item.append(element("p", "supporting-copy", warning));
    details.push(disclosure(title, [
      ...asset.quantity.details.flatMap(group => [
        ...(group.title === null ? [] : [element("h3", "section-title", group.title)]), summary(group.fields),
      ]),
      summary([[copy.label.tokenAddress, asset.identity.address],
        ...(asset.classification.label === null ? [] : [[copy.label.officialListing, asset.classification.label] as const])]),
      ...(asset.classification.limitation === null ? [] : [element("p", "supporting-copy", asset.classification.limitation)]),
    ]));
    list.append(item);
  }
  output.append(list);
  if (view.assets.length === 0) output.append(element("p", "supporting-copy", copy.scope.empty));
  if (view.nextCursor !== null) output.append(element("p", "supporting-copy", copy.scope.moreItems));
  details.push(disclosure(copy.label.dataSource, [summary([[copy.label.asOf, view.block.blockTimestamp], [copy.label.block, view.block.blockNumber],
    ...(view.viewRevision.officialSnapshotStatus === "not_applicable" ? [] : [[copy.label.officialListing, officialSnapshotStatusText(view.viewRevision)] as const])]),
    element("p", "supporting-copy", copy.scope.selectedTokens)]));
  appendDetails(output, details);
  return output;
};

const contractControlText = (
  value:
    | ContractAnalysis["controls"]["owner"]
    | ContractAnalysis["controls"]["paused"]
    | ContractAnalysis["controls"]["defaultAdmins"],
): string => {
  if (value.status === "observed") {
    if ("members" in value) return value.members.length === 0
      ? "No members observed"
      : `${value.members.length} observed`;
    return typeof value.value === "boolean" ? value.value ? "Yes" : "No" : String(value.value);
  }
  if (value.status === "not_declared") return copy.standard.not_declared;
  if (value.status === "not_enumerable") return copy.standard.not_enumerable;
  if (value.status === "limit_exceeded") return `${copy.standard.limit_exceeded} (${value.count})`;
  return `Unavailable: ${contractControlFailureLabels[value.reason]}`;
};

const contractProxyText = (proxy: ContractAnalysis["proxy"]): string => {
  if (proxy.status === "resolved") return `Resolved to ${proxy.implementation}`;
  if (proxy.status === "no_supported_proxy_observed") return "No supported proxy observed";
  return `Unresolved: ${contractProxyReasonLabels[proxy.reason]}`;
};

const renderAddressInspection = (result: AddressInspectionResult): DocumentFragment => {
  const data = result.data;
  const output = document.createDocumentFragment();
  const answer = addressCodeCopy[data.status];
  output.append(element("h2", "section-title", answer.label),
    summary([["Address", data.address], [copy.label.network, networkText(data.block.chainId)]]));
  const contractFields: SummaryField[] = [];
  if (data.status === "runtime_code_observed") {
    const analysis = data.analysis;
    const functions = analysis.declaredFunctions.status === "observed" ? analysis.declaredFunctions.signatures.join("\n")
      : `${copy.label.unavailable}: ${contractControlFailureLabels[analysis.declaredFunctions.reason]}`;
    contractFields.push(
      [copy.label.proxy, contractProxyText(analysis.proxy)], [copy.label.declaredFunctions, functions],
      [copy.label.owner, contractControlText(analysis.controls.owner)], [copy.label.pauseStatus, contractControlText(analysis.controls.paused)],
      [copy.label.administrator, contractControlText(analysis.controls.defaultAdmins)], [copy.label.block, analysis.block.blockNumber],
    );
  } else contractFields.push([copy.label.block, data.block.blockNumber]);
  appendCapabilityContext(output, result);
  appendDetails(output, [disclosure(copy.label.contractDetails, [summary(contractFields)]),
    disclosure(copy.label.limitations, [element("p", "supporting-copy", answer.message), noticeList("Limitations", addressScopeLimitations)])]);
  return output;
};

const renderStockTokenTradeHistory = (
  result: CapabilitySuccess<StockTokenTradeHistoryData>,
  context: PresentationRenderContext,
): DocumentFragment => {
  const value = result.data;
  const output = document.createDocumentFragment();
  const label = stockTokenTradeHistoryLabel(value);
  const period = stockTokenTradeHistoryPeriodLabel(value.period);
  const network = networkText(result.meta.chainId);
  if (value.status === "unavailable") {
    const reason = stockTokenTradeHistoryUnavailableReason(value);
    output.append(element("h2", "section-title", `${label} · ${period} · ${network}`));
    output.append(summary([
      [copy.label.status, copy.label.unavailable, "unavailable"],
      ["Reason", stockTokenTradeHistoryUnavailableReasonLabel(reason)],
      ...("member" in value ? [[copy.label.robinhoodAssetStatus, robinhoodStatusText(value.member.status)] as SummaryField] : []),
      ...("archive" in value
        ? [
            [
              copy.label.freshness,
              value.freshness === "unknown"
                ? "Unknown"
                : value.freshness === "current" ? "Current" : "Stale",
              value.freshness === "unknown" ? "unavailable" : value.freshness,
            ] as SummaryField,
            ...(!("root" in value.archive)
              ? []
              : [["Data through", cardTimeText(value.archive.root.currentUntil.timestamp)] as SummaryField]),
          ]
        : []),
    ]));
    const details: HTMLDetailsElement[] = [];
    if ("archive" in value) {
      const scope = "scope" in value.archive ? value.archive.scope : "selected_period";
      const scopeLabels = {catalog_root: "History catalog", selected_base: "Selected asset", selected_period: "Requested period"};
      output.append(summary([["Checked", scopeLabels[scope]]]));
      details.push(disclosure(copy.label.dataSource, [summary([
        [copy.label.dataLimits, scope],
        ...(!("root" in value.archive) ? [] : [[copy.label.publishedThrough, value.archive.root.currentUntil.timestamp] as const]),
        [copy.label.asOf, result.meta.evaluatedAt],
      ])]));
    }
    if ("officialAsset" in value) {
      details.push(disclosure(copy.label.assetDetails, [summary([
        [copy.label.tokenAddress, value.officialAsset.member.contractAddress],
      ])]));
    }
    appendDetails(output, details);
    return output;
  }

  const { base, quote } = historyCurrencyUnits(value);
  output.append(element("h2", "section-title", `${base}/${quote} · ${period} · ${network}`));
  const dataStatus = element("p", "supporting-copy");
  dataStatus.append(
    element("span", `status-${value.freshness}`, value.freshness === "current" ? "Current" : "Stale"),
    " · ",
    element("span", `status-${value.coverage.status}`, `${coverageLabels[value.coverage.status]} coverage`),
    ` · Data through ${cardTimeText(value.archive.root.currentUntil.timestamp)}`,
  );
  output.append(dataStatus);
  const limitations = value.coverage.limitations;
  const before = limitations.includes("before_published_coverage");
  const after = limitations.includes("after_published_coverage");
  if (before || after) {
    const boundary = before && after ? "the start and end" : before ? "the start" : "the end";
    output.append(element("p", "supporting-copy", `Published data is missing at ${boundary} of this period.`));
  }
  for (const gap of value.coverage.gaps ?? []) {
    output.append(element("p", "supporting-copy", `No published data from ${cardTimeText(gap.fromTimestamp)} to ${cardTimeText(gap.untilTimestamp)}.`));
  }
  const noTrade = stockTokenTradeHistoryNoTradeLabel(value);
  if (noTrade !== undefined) output.append(element("p", "supporting-copy", value.coverage.status === "complete"
    ? noTrade : "Trade activity could not be confirmed for the full period."));
  const requestCutWarning = stockTokenTradeHistoryRequestCutCandleWarning(value);
  if (requestCutWarning !== undefined) {
    output.append(noticeList("Warnings", [requestCutWarning]));
  }

  const chart = createTradeHistoryChartPresentation(
    value,
    `${label} · Trades in ${quote}`,
  );
  context.registerTradeHistoryChart(chart.mount);
  output.append(chart.node);
  const chartData = deferredDisclosure(copy.label.chartData, () => {
    const coveredRequest = value.coverage.status === "complete" &&
      value.coverage.fromTimestamp === value.requestedStart && value.coverage.untilTimestamp === value.requestedEnd;
    const ranges: SummaryField[] = [[
      coveredRequest ? "Requested and available period" : copy.label.requestedPeriod,
      `${value.requestedStart} to ${value.requestedEnd}`,
    ]];
    if (!coveredRequest) ranges.push([copy.label.availablePeriod, stockTokenTradeHistoryRequestedCoverageLabel(value)]);
    return [summary(ranges), tradeHistoryValues(value)];
  });
  const sources = new Map<string, SummaryField>();
  for (const source of result.evidence.sources) {
    const identity = canonicalJsonStringify(captureCanonicalJson({owner: source.owner, sourceClass: source.sourceClass, reference: source.reference}));
    if (!sources.has(identity)) sources.set(identity, [copy.label.source,
      `${source.owner} · ${source.reference.kind === "public" ? source.reference.uri : source.reference.kind === "configured_rpc" ? source.reference.publicOrigin : source.reference.sourceId}`]);
  }
  appendDetails(output, [
    disclosure(copy.label.assetDetails, [summary([
      ["Base asset", label],
      ...("officialAsset" in value ? [[copy.label.tokenAddress, value.officialAsset.member.contractAddress] as const] : []),
      [`${quote} contract`, "market" in value ? value.market.quoteAsset.address : value.archive.root.usdgAddress],
      ["Uniswap V4 PoolManager", value.archive.root.poolManager],
      ["Uniswap V4 Pool IDs", "market" in value ? value.market.poolId : Object.keys(value.archive.pools).join(", ")],
    ])]),
    chartData,
    disclosure(copy.label.dataSource, [summary([
      [copy.label.asOf, result.meta.evaluatedAt], [copy.label.publishedThrough, value.archive.root.currentUntil.timestamp],
      [copy.label.block, value.block.blockNumber], ...sources.values(),
    ])]),
  ]);
  return output;
};
type TokenNameFact = { status: "available"; value: string } | { status: "unavailable" };
type TokenNameFacts = Readonly<{ name: TokenNameFact; symbol: TokenNameFact }>;

const tokenCardFields = (address: string, metadata?: TokenNameFacts): SummaryField[] => {
  const name = metadata?.name.status === "available" ? metadata.name.value : undefined;
  const symbol = metadata?.symbol.status === "available" ? metadata.symbol.value : undefined;
  return [[copy.label.token, name ?? symbol ?? address],
    ...(name !== undefined && symbol !== undefined && name !== symbol ? [[copy.label.symbol, symbol] as const] : [])];
};

const renderTokenInspection = (result: TokenInspectionSuccess): DocumentFragment => {
  const value = result.data;
  const output = document.createDocumentFragment();
  const unit = value.totalSupply.decimals;
  const symbol = value.metadata.symbol.status === "available" ? value.metadata.symbol.value : "";
  const supply = unit.status === "available" ? formatAmount(value.totalSupply.raw, unit.value) : value.totalSupply.raw === "0" ? "0" : undefined;
  output.append(summary([...tokenCardFields(value.asset.address, value.metadata), [copy.label.network, networkText(value.asset.chainId)],
    [copy.label.totalSupply, supply === undefined ? copy.label.amountUnavailable : `${supply}${symbol === "" ? "" : ` ${symbol}`}`]]));
  const evidence = element("div");
  const context = document.createDocumentFragment();
  appendCapabilityContext(context, result);
  evidence.append(context);
  appendDetails(output, [disclosure(copy.label.assetDetails, [summary([
    [copy.label.tokenAddress, value.asset.address],
    ...(supply === undefined ? [[copy.label.rawAmount, value.totalSupply.raw] as SummaryField] : []),
    ["Standards", value.standards.standards.map(entry => `${entry.standardId}: ${tokenStandardStatusLabels[entry.status]}`).join(", ")],
    [copy.label.block, value.analysis.block.blockNumber],
  ])]), disclosure(copy.label.limitations, [evidence, noticeList("Limitations", tokenScopeLimitations),
    ...(supply === undefined ? [element("p", "supporting-copy", copy.scope.amountUnavailable)] : []),
    ...(["name", "symbol"] as const).flatMap(field => {
      const fact = value.metadata[field];
      return fact.status === "unavailable" ? [element("p", "supporting-copy", tokenTextIssue(field, fact.reason))] : [];
    })])]);
  return output;
};

const renderTokenSelection = (value: TokenSelectionDetail): DocumentFragment => {
  const {selection, historicalInspection} = value;
  const output = document.createDocumentFragment();
  output.append(summary([...tokenCardFields(selection.asset.address, historicalInspection?.data.metadata),
    ["Shown in balances", selection.included ? "Yes" : "No"], ...selectionAccountFields(selection.account)]));
  appendDetails(output, [disclosure(copy.label.assetDetails, [summary([[copy.label.tokenAddress, selection.asset.address]])])]);
  return output;
};
const renderTokenSelections = (value: TokenSelectionListResult): DocumentFragment => {
  const output = document.createDocumentFragment();
  output.append(summary(selectionAccountFields(value.account)));
  const list = element("ul", "item-list");
  for (const selection of value.selections) {
    const item = element("li", "item");
    setFieldValue(item, copy.label.token, selection.asset.address);
    item.append(` · ${visibilityText(selection.included)}`);
    list.append(item);
  }
  output.append(list);
  if (value.selections.length === 0) output.append(element("p", "supporting-copy", copy.scope.empty));
  if (value.nextCursor !== null) output.append(element("p", "supporting-copy", copy.scope.moreItems));
  return output;
};

const renderWalletNamespaces = (connection: Extract<WalletConnectionData, {status: "connected"}>, layout: "connection" | "disconnect_review") => {
  const facts = document.createDocumentFragment();
  const permissionDetails: SummaryField[] = [];
  for (const namespace of connection.namespaces) {
    const region = element("section", "result-section");
    const accounts = walletNamespaceAccountFields(namespace, "card");
    for (const fields of accounts) region.append(summary(fields));
    if (accounts.length === 0) region.append(element("p", "supporting-copy", copy.scope.empty));
    if (layout === "disconnect_review") {
      const known = namespace.methods.filter(method => Object.hasOwn(copy.permission, method));
      if (known.length > 0) region.append(summary([[copy.label.approvedPermissions, known.map(permissionText).join(", ")]]));
    }
    const supplemental = layout === "connection" ? namespace.methods : namespace.methods.filter(method => !Object.hasOwn(copy.permission, method));
    if (supplemental.length > 0) permissionDetails.push([
      namespace.key.includes(":") ? networkText(namespace.key) : namespace.key, supplemental.map(permissionText).join(", "),
    ]);
    facts.append(region);
  }
  return {facts, permissionDetails};
};

const renderWalletConnection = (result: WalletConnectionResult): DocumentFragment => {
  const value = result.data;
  const status = connectionStatusCopy(value);
  const output = document.createDocumentFragment();
  if (value.status === "connected") output.append(element("h2", "section-title status-completed", "Connected when checked"));
  else output.append(renderStatus(status));
  if (value.status === "unresolved" && BigInt(value.sessionCount) > 1n) output.append(element("p", "supporting-copy", copy.scope.multipleConnections));
  const details: HTMLDetailsElement[] = [];
  const connectionFields: SummaryField[] = [[copy.label.asOf, result.meta.evaluatedAt]];
  if (value.status === "connected") {
    const connection = renderWalletNamespaces(value, "connection");
    output.append(connection.facts);
    if (connection.permissionDetails.length > 0) details.push(disclosure(copy.label.approvedPermissions, [summary(connection.permissionDetails)]));
    connectionFields.push([copy.label.availableUntil, value.expiresAt]);
  }
  appendCapabilityContext(output, result);
  details.push(disclosure(copy.label.connectionDetails, [summary(connectionFields)]));
  appendDetails(output, details);
  return output;
};

const renderWalletReview = (value: WalletReviewResult): DocumentFragment => {
  const output = document.createDocumentFragment();
  if (value.status === "current_connection") { output.append(renderStatus(connectionCopy.connected)); return output; }
  if (value.status === "already_disconnected") { output.append(renderStatus(value.reason === "expired" ? connectionCopy.expired : connectionCopy.disconnected)); return output; }
  const review = value.review;
  if (review.kind === "connect") {
    output.append(summary([
      [copy.label.requestedNetworks, requestedWalletNetworks(review).map(networkText).join(", ")],
    ]));
    output.append(disclosure(copy.label.requestedPermissions, [summary([
      [copy.label.required, review.decision.requiredMethods.map(permissionText).join(", ")],
      [copy.label.optional, review.decision.optionalMethods.map(permissionText).join(", ")],
      ["Wallet events", review.decision.requiredEvents.join(", ")],
    ]), element("p", "supporting-copy", copy.scope.connectCard)]));
  }
  return output;
};

export const renderWalletDisconnectTargets = (targets: readonly WalletDisconnectTarget[]): HTMLElement => {
  const region = element("section", "wallet-disconnect-targets");
  region.append(element("p", "supporting-copy", copy.scope.disconnect));
  const details: HTMLDetailsElement[] = [];
  for (const target of targets) {
    const session = element("section", "result-section");
    // The exact identifier is necessary to distinguish disconnection targets.
    session.append(summary([[copy.label.wallet, target.sourceId]]));
    if (target.status === "available") {
      const connection = renderWalletNamespaces(target.connection, "disconnect_review");
      session.append(connection.facts);
      if (connection.permissionDetails.length > 0) details.push(disclosure(target.sourceId, [
        element("h3", "section-title", copy.label.otherPermissions), summary(connection.permissionDetails),
      ]));
    } else {
      session.append(element("p", "supporting-copy", copy.label.unavailable));
      details.push(disclosure(target.sourceId, [summary([[copy.label.reportedReason, target.reason]])]));
    }
    region.append(session);
  }
  appendDetails(region, details);
  return region;
};

const renderWalletAccountSelection = (selection: WalletAccountSelection): DocumentFragment => {
  const output = document.createDocumentFragment();
  output.append(summary([[copy.label.network, networkText(selection.chainId)]]), element("p", "supporting-copy", copy.scope.accountSelection));
  return output;
};

export const renderReadOnlyAccountSelection = (selection: WalletAccountSelection): HTMLElement => {
  const region = element("div", "account-context");
  region.append(summary([[copy.label.account, selection.account?.address ?? copy.label.noAccount]]));
  const accounts = element("ul", "item-list");
  accounts.setAttribute("aria-label", copy.label.accountToUse);
  for (const account of selection.eligibleAccounts) accounts.append(element("li", "item", account.address));
  region.append(accounts);
  return region;
};

const renderTokenSelectionReview = (value: TokenSelectionReviewResult): DocumentFragment => {
  const review = value.review;
  const view = tokenReviewPresentation(review);
  const output = document.createDocumentFragment();
  const before = review.precondition.previousSelection?.included === true;
  output.append(summary([...tokenCardFields(review.target.asset.address, review.kind === "add" ? review.decision : undefined),
    ["In balances", `${visibilityText(before)} → ${visibilityText(review.kind === "add")}`], ...selectionAccountFields(review.target.account),
    [copy.label.availableUntil, cardTimeText(review.actionExpiresAt)]]));
  appendDetails(output, [disclosure(copy.label.assetDetails, [summary([[copy.label.tokenAddress, review.target.asset.address],
    ...view.metadataFields, [copy.label.availableUntil, review.actionExpiresAt]]), element("p", "supporting-copy", view.effect),
    ...[...view.metadataLimitations, ...(view.classificationLimitation === null ? [] : [view.classificationLimitation]), ...view.warnings]
      .map(line => element("p", "supporting-copy", line))])]);
  return output;
};

const renderFailureDetails = (error: Pick<ApplicationFailure["error"], "code" | "message"> & Partial<Pick<ApplicationFailure["error"], "issues">>): HTMLDetailsElement =>
  disclosure(copy.label.errorDetails, [summary(failureDetailsFields(error))]);

const renderWalletOperationValue = (value: Readonly<{
  state: WalletManagementOperation["state"]; action: "connect" | "disconnect";
  deadline: string; account?: EvmAccountIdentity; network?: string; proposedNetworks?: readonly string[];
  failure?: Pick<ApplicationFailure["error"], "code" | "category" | "message">;
}>, qr?: WalletQrMatrix): HTMLElement => {
  const status = value.failure === undefined ? walletOperationCopy(value.state, value.action) : failureCopy(value.failure);
  const result = renderStatus(qr === undefined ? status : {...status, message: copy.scope.scan});
  const fields: SummaryField[] = [];
  if (value.account !== undefined) fields.push([copy.label.account, value.account.address]);
  if (value.proposedNetworks !== undefined) fields.push([copy.label.requestedNetworks, value.proposedNetworks.map(networkText).join(", ")]);
  if (value.network !== undefined) fields.push([copy.label.network, networkText(value.network)]);
  const waiting = ["starting_connection", "awaiting_wallet_approval", "validating_session", "cancelling", "disconnecting"].includes(value.state);
  if (waiting) fields.push([copy.label.availableUntil, cardTimeText(value.deadline)]);
  if (fields.length > 0) result.append(summary(fields));
  if (qr !== undefined) result.append(renderQr(qr));
  if (waiting) appendDetails(result, [disclosure(copy.label.connectionDetails, [summary([[copy.label.availableUntil, value.deadline]])])]);
  if (value.failure !== undefined) appendDetails(result, [renderFailureDetails(value.failure)]);
  return result;
};
const renderWalletOperation = (operation: WalletManagementOperation, context: PresentationRenderContext): DocumentFragment => {
  const output = document.createDocumentFragment();
  output.append(renderWalletOperationValue({state: operation.state, action: operation.kind, deadline: operation.review.actionExpiresAt,
    ...(operation.review.kind === "connect" ? {proposedNetworks: requestedWalletNetworks(operation.review)} : {}),
    ...(operation.state === "failed" ? {failure: operation.failure.error} : {})}, context.walletQr));
  return output;
};
const renderTokenResult = (value: Readonly<{account: EvmAccountIdentity; asset: TokenSelectionDetail["selection"]["asset"]; included: boolean; completedAt: string}>,
  metadata?: TokenNameFacts): HTMLElement => {
  const output = element("div", "operation-result");
  output.append(element("h2", "section-title status-completed", value.included ? "Shown in balances" : "Hidden from balances"),
    summary([...tokenCardFields(value.asset.address, metadata), ...selectionAccountFields(value.account)]));
  appendDetails(output, [disclosure(copy.label.assetDetails, [summary([[copy.label.tokenAddress, value.asset.address], [copy.label.completedAt, value.completedAt]])])]);
  return output;
};
const renderTokenSelectionOperation = (operation: TokenCatalogOperation): DocumentFragment => {
  const selection = operation.result.selection.selection;
  const output = document.createDocumentFragment();
  output.append(renderTokenResult({account: selection.account, asset: selection.asset, included: selection.included, completedAt: operation.completedAt},
    operation.result.selection.historicalInspection?.data.metadata));
  return output;
};

interface PresentationRendererBinding {
  readonly entry: PresentationContractEntry;
  render(value: CanonicalJson, context: PresentationRenderContext): DocumentFragment;
}

const bindRenderer = <Entry extends PresentationContractEntry>(
  entry: Entry,
  renderer: (
    value: PresentationContractResult<Entry>,
    context: PresentationRenderContext,
  ) => DocumentFragment,
): PresentationRendererBinding => Object.freeze({
  entry,
  render: (value: CanonicalJson, context: PresentationRenderContext) =>
    renderer(value as PresentationContractResult<Entry>, context),
});

export const renderTransactionSections = (sections: readonly TransactionPresentationSection[], individual = true): DocumentFragment => {
  const fragment = document.createDocumentFragment();
  const details: HTMLDetailsElement[] = [];
  for (const section of sections) {
    const content = section.lines.map(line => element("p", "status-copy", line));
    const fields = section.fields === undefined ? [] : [section.tableLabel === undefined
      ? summary(section.fields) : factsTable(section.tableLabel, section.fields)];
    if (section.pendingQuery === true && individual) content.push(element("p", "supporting-copy", copy.scope.pendingQuery));
    if (section.details === true) details.push(disclosure(section.title, [...content, ...fields]));
    else {
      const group = element("section", section.role === undefined ? "result-section" : `result-section status-${section.role}`);
      if (section.title !== "") group.append(element("h2", "section-title", section.title));
      group.append(...content, ...fields);
      fragment.append(group);
    }
  }
  appendDetails(fragment, details);
  return fragment;
};

const poolProtocolNames = {
  uniswap_v2: "Uniswap v2", uniswap_v3: "Uniswap v3", uniswap_v4: "Uniswap v4",
};

const renderPoolPrices = (result: PresentationContractResult<typeof presentationContracts.poolPrices>): DocumentFragment => {
  const output = document.createDocumentFragment();
  const value = result.data;
  output.append(summary([[copy.label.network, networkText(value.chainId)]]));
  if (value.status !== "available") {
    output.append(element("p", "status-copy status-unavailable", marketPriceUnavailableText(value)));
    if (value.status === "selection_unavailable") for (const member of value.candidates) {
      output.append(summary([[copy.label.symbol, member.sourceSymbol ?? copy.label.unavailable], [copy.label.tokenAddress, member.contractAddress], [copy.label.robinhoodAssetStatus, robinhoodStatusText(member.status)]]));
    }
    return output;
  }
  const market = marketPriceLabels(value);
  output.append(summary([
    [copy.label.token, market.token],
    [copy.label.priceUnit, market.unit], [copy.label.asOf, cardTimeText(value.block.blockTimestamp)],
  ]));
  if (value.pools.length === 0) output.append(element("p", "status-copy", copy.scope.empty));
  const details: HTMLDetailsElement[] = [];
  const poolNames = value.pools.map(({candidate}) => candidate.protocol === null
    ? candidate.sourceDexId : poolProtocolNames[candidate.protocol]);
  for (const [index, row] of value.pools.entries()) {
    const section = element("section", "result-section");
    const protocol = poolNames[index]!;
    section.append(element("h2", "section-title", protocol));
    if (poolNames.some((name, other) => name === protocol && index !== other)) section.append(summary([["Pool", row.candidate.poolId]]));
    const [price, status, fee, ...basis] = poolPriceFields(row, market, value.block);
    const fields = [price];
    if (row.status !== "verified") fields.push(status);
    else if (row.state.protocol !== "uniswap_v4") fields.push(fee);
    section.append(factsTable(protocol, fields));
    if (row.status === "verified" && row.state.protocol === "uniswap_v4" && row.state.dynamicFee) {
      section.append(element("p", "status-copy", "Variable pool fee"));
    }
    details.push(disclosure(protocol, [summary([
      ["Pool", row.candidate.poolId], ...basis, status, fee,
      ...(row.status === "verified" ? [[market.unit, exactRationalText(row.price)] as const] : []),
    ]), ...(row.status === "verified" && row.state.protocol === "uniswap_v4" && row.state.dynamicFee
      ? [element("p", "supporting-copy", copy.scope.dynamicFee)] : [])]));
    output.append(section);
  }
  if (value.pools.some(row => row.status === "verified")) {
    output.append(element("p", "supporting-copy", "Spot prices only. A trade needs a separate quote."));
  }
  details.push(disclosure(copy.label.dataSource, [summary([
    [copy.label.asOf, value.block.blockTimestamp], [copy.label.block, value.block.blockNumber],
    [copy.label.candidateSource, market.candidateSource],
  ]), noticeList("Limitations", marketPriceLimitations)]));
  appendDetails(output, details);
  return output;
};
const renderMarketAssets = (result: PresentationContractResult<typeof presentationContracts.marketAssets>): DocumentFragment => {
  const output = document.createDocumentFragment();
  output.append(summary([[copy.label.network, networkText(result.data.chainId)]]));
  if ("assets" in result.data) {
    output.append(element("p", "status-copy", "Product-selected market assets"));
    for (const row of result.data.assets) {
      output.append(summary([[row.role, row.symbol], ["Asset", row.asset.kind === "native" ? "Native currency" : row.asset.address]]));
    }
    appendDetails(output, [disclosure(copy.label.dataSource, [summary([[copy.label.source, result.data.deploymentSource]])])]);
    return output;
  }
  for (const member of result.data.members.map(robinhoodListingRow)) {
    const section = element("section", "result-section");
    section.append(element("h2", "section-title", member.symbol));
    section.append(summary([[copy.label.name, member.name ?? copy.label.unavailable], [copy.label.tokenAddress, member.address], [copy.label.robinhoodAssetStatus, member.status]]));
    output.append(section);
  }
  appendDetails(output, [disclosure(copy.label.dataSource, [summary([[copy.label.asOf, result.data.snapshot.sourceObservedAt]]),
    element("p", "supporting-copy", copy.scope.officialListing)])]);
  return output;
};

const rendererBindings = Object.freeze([
  bindRenderer(presentationContracts.poolPrices, renderPoolPrices),
  bindRenderer(presentationContracts.marketAssets, renderMarketAssets),
  bindRenderer(presentationContracts.transactionReview, (review) => renderTransactionSections(exchangeReviewSections(review, "card"))),
  bindRenderer(presentationContracts.signingReview, (review) => {
    const fragment = document.createDocumentFragment();
    const {fields, bytes, message, exactPayload, expiresAt} = signingReviewPresentation(review, "card");
    if (message !== null) fragment.append(element("h2", "section-title", copy.label.dataToSign), element("p", "field-value", message));
    fragment.append(summary(fields));
    appendDetails(fragment, [disclosure("Signing details", [summary([
      [copy.label.availableUntil, expiresAt],
      ...(bytes === null ? [] : [bytes]),
      ...(exactPayload === null ? [] : [[copy.label.dataToSign, exactPayload] as const]),
    ]), element("p", "supporting-copy", "No action in another service is verified.")])]);
    return fragment;
  }),
  bindRenderer(presentationContracts.activityTransaction, (record, context) => renderTransactionSections(
    record === null ? transactionLookupSections(null, receiptApplicationContracts.get.parseInput(context.normalizedInput), "card")
      : transactionRecordSections(record, "card"))),
  bindRenderer(presentationContracts.activityTransactions, page => renderTransactionSections(transactionListSections(page, "card"), false)),
  bindRenderer(presentationContracts.accountAssets, renderAccountAssets),
  bindRenderer(presentationContracts.addressInspection, renderAddressInspection),
  bindRenderer(presentationContracts.stockTokenTradeHistory, renderStockTokenTradeHistory),
  bindRenderer(presentationContracts.tokenAnalysis, renderTokenInspection),
  bindRenderer(presentationContracts.tokenSelection, renderTokenSelection),
  bindRenderer(presentationContracts.tokenSelectionOperation, renderTokenSelectionOperation),
  bindRenderer(presentationContracts.tokenSelectionReview, renderTokenSelectionReview),
  bindRenderer(presentationContracts.tokenSelections, renderTokenSelections),
  bindRenderer(presentationContracts.walletConnection, renderWalletConnection),
  bindRenderer(presentationContracts.walletOperation, renderWalletOperation),
  bindRenderer(presentationContracts.walletReview, renderWalletReview),
  bindRenderer(presentationContracts.walletSelection, renderWalletAccountSelection),
]);

const renderByEntry = new Map<PresentationContractEntry, PresentationRendererBinding["render"]>();
for (const binding of rendererBindings) {
  if (renderByEntry.has(binding.entry)) throw new TypeError("Presentation renderer is duplicated.");
  renderByEntry.set(binding.entry, binding.render);
}
if (
  renderByEntry.size !== presentationContractRegistry.values().length ||
  presentationContractRegistry.values().some((entry) => !renderByEntry.has(entry))
) throw new TypeError("Presentation renderer registry coverage is incomplete.");

const operationRegion = (content: Node): HTMLElement => {
  const region = element("section", "operation-region");
  region.setAttribute("aria-live", "polite");
  region.append(content);
  return region;
};

export const replaceOperationRegion = (article: HTMLElement, content: Node): HTMLElement => {
  const current = article.querySelector<HTMLElement>(".operation-region");
  if (current === null) throw new TypeError("Review operation region is unavailable.");
  const region = operationRegion(content);
  current.replaceWith(region);
  return region;
};

export interface RenderedReviewControls {
  readonly node: HTMLElement;
  readonly accept: HTMLButtonElement;
  readonly dismiss: HTMLButtonElement;
}

export const renderReviewControls = (
  acceptLabel: string,
  destructive: boolean,
  actionExpiresAt: string | null,
): RenderedReviewControls => {
  const group = element("div", "decision-group");
  if (actionExpiresAt !== null) {
    group.append(element("p", "deadline-copy", `Available until ${cardTimeText(actionExpiresAt)}`),
      disclosure(copy.label.details, [summary([[copy.label.availableUntil, actionExpiresAt]])]));
  }
  const controls = element("div", "action-row");
  const accept = element("button", destructive ? "action destructive" : "action primary", acceptLabel);
  accept.type = "button";
  const dismiss = element("button", "action secondary", copy.action.closeRequest);
  dismiss.type = "button";
  controls.append(accept, dismiss);
  group.append(controls);
  return Object.freeze({ node: group, accept, dismiss });
};

export const renderWalletAccountControls = (
  initial: WalletAccountSelection, current: WalletAccountSelection, actionExpiresAt: string | null,
): RenderedReviewControls & Readonly<{selectedAccount(): EvmAccountIdentity | undefined}> => {
  const controls = renderReviewControls(copy.action.selectAccount, false, actionExpiresAt);
  const [only] = initial.eligibleAccounts;
  if (initial.eligibleAccounts.length === 1 && only !== undefined) {
    controls.node.prepend(summary([[copy.label.accountToUse, only.address]]));
    return {...controls, selectedAccount: () => only};
  }
  const label = element("label", "field-label", copy.label.accountToUse);
  const select = element("select", "field-value");
  label.append(select);
  const placeholder = element("option", undefined, copy.action.chooseAccount); placeholder.value = "";
  select.append(placeholder);
  for (const account of initial.eligibleAccounts) {
    const option = element("option", undefined, account.address); option.value = deriveCaip10Account(account); select.append(option);
  }
  const notice = element("p", "status-copy", `${copy.label.currentAccount}: ${current.account?.address ?? copy.label.noAccount}`);
  controls.node.insertBefore(notice, controls.node.querySelector(".action-row"));
  controls.node.insertBefore(label, controls.node.querySelector(".action-row"));
  controls.accept.disabled = true;
  select.addEventListener("change", () => { controls.accept.disabled = select.value === ""; });
  return {...controls, selectedAccount: () => initial.eligibleAccounts.find((account) => deriveCaip10Account(account) === select.value)};
};

export const renderWalletSelectedAccount = (value: WalletSelectAccountSuccess): HTMLElement => {
  const result = renderStatus(statusCopy.accountSelected);
  result.append(summary([[copy.label.account, value.account.address], [copy.label.network, networkText(value.chainId)]]));
  return result;
};

export const renderOperationMessage = (
  title: string,
  message: string,
  status: PresentationRole = "pending",
): HTMLElement => {
  const region = element("div", `operation-message status-${status}`);
  region.append(element("h2", "section-title", title));
  if (message !== "") region.append(element("p", "status-copy", message));
  return region;
};

// These progress messages only restate their label on a card. Text interfaces
// keep the shared message.
const labelOnlyStatuses: ReadonlySet<StatusCopy> = new Set([statusCopy.loading, statusCopy.submitting,
  statusCopy.starting_connection, statusCopy.validating_session, statusCopy.cancelling, statusCopy.disconnecting,
  connectionCopy.reconciling]);

type StatusPlacement = "page" | "inline";
export const renderStatus = (value: StatusCopy, placement: StatusPlacement = "inline"): HTMLElement => {
  const message = labelOnlyStatuses.has(value) ? "" : value.message;
  if (placement === "inline") return renderOperationMessage(value.label, message, value.role);
  const article = element("article", `card status-${value.role}`);
  article.setAttribute("role", value.role === "error" ? "alert" : "status");
  article.append(element("h1", "title", value.label));
  if (message !== "") article.append(element("p", "status-copy", message));
  return article;
};

// Only confirmed outcomes move the immutable original facts into this disclosure.
// These DOM facts are never read back as decision or result authority.
export const presentTerminalResult = (article: HTMLElement, content: Node): void => {
  const facts = article.querySelector<HTMLElement>(":scope > .request-facts");
  replaceOperationRegion(article, content);
  if (facts !== null) {
    const details = disclosure(copy.label.yourRequest, [facts]);
    article.append(details);
  }
};

export const renderReadFailure = (
  context: "opening" | "saved_state" | "details", issue: ViewIssue | undefined, placement: StatusPlacement = "inline",
): HTMLElement => {
  if (issue?.kind === "operation_delivery" || context === "opening" && issue !== undefined) return renderViewIssue(issue, placement);
  const region = renderStatus(context === "details" ? statusCopy.detailsUnavailable
    : context === "saved_state" ? statusCopy.savedReadFailed : statusCopy.presentationUnavailable, placement);
  region.setAttribute("role", "alert");
  if (issue?.kind === "application") appendDetails(region, [renderFailureDetails(issue.failure.error)]);
  return region;
};

const renderQr = (matrix: WalletQrMatrix): HTMLElement => {
  const region = element("section", "qr-region");
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "qr-matrix");
  svg.setAttribute("viewBox", `-4 -4 ${matrix.size + 8} ${matrix.size + 8}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "Active WalletConnect pairing code");
  const background = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  background.setAttribute("class", "qr-background");
  background.setAttribute("x", "-4");
  background.setAttribute("y", "-4");
  background.setAttribute("width", String(matrix.size + 8));
  background.setAttribute("height", String(matrix.size + 8));
  svg.append(background);
  for (const [rowIndex, row] of matrix.rows.entries()) {
    for (let columnIndex = 0; columnIndex < row.length; columnIndex += 1) {
      if (row[columnIndex] !== "1") continue;
      const module = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      module.setAttribute("class", "qr-module");
      module.setAttribute("x", String(columnIndex));
      module.setAttribute("y", String(rowIndex));
      module.setAttribute("width", "1");
      module.setAttribute("height", "1");
      svg.append(module);
    }
  }
  region.append(svg);
  return region;
};

export interface RenderedOperation {
  readonly node: HTMLElement;
  readonly cancel?: HTMLButtonElement;
}

export const renderOperation = (
  entry: PresentationContractEntry,
  result: CanonicalJson,
  options: Readonly<{ qr?: WalletQrMatrix; cancellable?: boolean }> = {},
): RenderedOperation => {
  if (entry.presentationKind !== "operation") {
    throw new TypeError("Presentation entry is not an operation.");
  }
  const renderer = renderByEntry.get(entry);
  if (renderer === undefined) throw new TypeError("Operation renderer is not registered.");
  const region = element("div", "operation-result");
  region.append(renderer(result, {
    ...(options.qr === undefined ? {} : {walletQr: options.qr}),
    registerTradeHistoryChart: () => {
      throw new TypeError("An operation cannot register a trade-history chart.");
    },
  }));
  if (options.cancellable !== true) return Object.freeze({ node: region });
  const cancel = element("button", "action secondary", copy.action.cancelConnection);
  cancel.type = "button";
  region.append(cancel);
  return Object.freeze({ node: region, cancel });
};

export interface RenderedPresentation {
  readonly node: HTMLElement;
  readonly tradeHistoryChart: TradeHistoryChartMountDescription | null;
}

export const renderSigningResult = (outcome: SigningOutcome, signature: string) => {
  const node = element("div", "operation-result");
  node.append(element("h2", "section-title status-completed", statusCopy.verified.label), element("p", "status-copy", signingOutcomeText(outcome)));
  node.append(element("p", "field-label", copy.label.signature), element("p", "field-value", signature));
  appendDetails(node, [disclosure("Signing details", [element("p", "supporting-copy", copy.scope.signing)])]);
  const dismiss = element("button", "action secondary", copy.action.closeSignature); dismiss.type = "button";
  node.append(dismiss);
  return { node, dismiss };
};

export const renderPresentation = (
  entry: PresentationContractEntry,
  result: CanonicalJson,
  normalizedInput?: CanonicalJson,
): RenderedPresentation => {
  if (entry.presentationKind === "operation") {
    throw new TypeError("An operation cannot create a top-level presentation.");
  }
  const article = element("article", "card");
  const header = element("header", "card-header");
  const title = entry === presentationContracts.transactionReview
    ? (() => { const review = result as unknown as import("../../../review/contracts.js").ExchangeReview;
      return review.state !== "ready_for_wallet_review" ? copy.title.transaction
        : "replacement" in review.observation.data || review.observation.data.predecessor !== undefined ? copy.title.replacement
          : review.expectedEffect.kind === "swap" ? copy.title.swap : copy.title.approval; })()
    : entry.title;
  header.append(element("h1", "title", title));
  const renderer = renderByEntry.get(entry);
  if (renderer === undefined) throw new TypeError("Presentation renderer is not registered.");
  let tradeHistoryChart: TradeHistoryChartMountDescription | null = null;
  const facts = element("div", entry.cardKind === undefined ? "result-facts" : "request-facts");
  facts.append(renderer(result, {
    ...(normalizedInput === undefined ? {} : {normalizedInput}),
    registerTradeHistoryChart: (description) => {
      if (tradeHistoryChart !== null) {
        throw new TypeError("A presentation cannot register more than one trade-history chart.");
      }
      tradeHistoryChart = description;
    },
  }));
  article.append(header, facts);
  if (entry.cardKind !== undefined) article.append(operationRegion(renderStatus(statusCopy.loading)));
  return Object.freeze({ node: article, tradeHistoryChart });
};

export const renderWalletTransactionOutcome = (outcome: Parameters<typeof walletOutcomePresentation>[0]): HTMLElement => {
  const {state} = walletOutcomePresentation(outcome);
  const node = renderStatus(state);
  if (outcome.status === "hash_returned") {
    node.append(summary([[copy.label.transactionHash, outcome.transactionHash]]));
    if (outcome.recording === "failed") node.append(element("p", "status-copy", copy.label.hashNotRecorded));
    if (outcome.lookup !== "completed") node.append(element("p", "status-copy", walletReceiptLookupText(outcome.lookup)));
  }
  return node;
};

export const renderCardStateMessage = (record: CardRecord): HTMLElement => {
  if (record.kind === "preparing") return renderStatus(record.creationState === "creating" ? statusCopy.loading : statusCopy.owner_lost);
  if (record.kind === "read") {
    if (record.preparationState === "pending") return renderStatus(statusCopy.loading);
    if (record.outcome?.kind === "failure") return renderSavedFailure(record.outcome.failureCode);
    return renderOperationMessage(statusCopy.presentationUnavailable.label, statusCopy.savedReadFailed.message, "unavailable");
  }
  const outcome = record.outcome;
  if (outcome === null) {
    if (record.inputState === "input_pending") return renderStatus(statusCopy.notSubmitted);
    if (record.closeReason === "submitted") return renderStatus(statusCopy.checkingResult);
    return renderStatus(statusCopy[record.closeReason!]);
  }
  if (outcome.kind === "signing") {
    const state = outcome.status === "wallet_rejected" ? statusCopy.rejected : statusCopy[outcome.status];
    const node = renderStatus(state); node.append(element("p", "supporting-copy", savedSignatureText)); return node;
  }
  if (outcome.kind === "transaction") return renderWalletTransactionOutcome(outcome.result);
  if (record.kind === "transaction" && outcome.kind === "review" && outcome.failureCode === "exchange_chain_action_unsupported") {
    return renderSavedFailure(outcome.failureCode, unavailableExchangeTitle(record.context));
  }
  if (outcome.kind === "failure" || outcome.kind === "review") return renderSavedFailure(outcome.failureCode);
  if (outcome.kind === "delivery") return renderStatus(statusCopy.actionUnknown);
  if (outcome.kind === "operation") return renderStatus(statusCopy.ended);
  return renderWalletSelectedAccount(outcome.value);
};
const renderSavedFailure = (code: string, title?: string): HTMLElement => {
  const error = cardErrorRegistry.get(code);
  const status = failureCopy(error);
  const node = renderStatus(title === undefined ? status : {...status, label: title});
  appendDetails(node, [renderFailureDetails(error)]);
  return node;
};

export const presentCardState = (article: HTMLElement, record: CardRecord): void => {
  replaceOperationRegion(article, renderCardStateMessage(record));
  if (record.kind === "read" || record.kind === "preparing" || record.inputState !== "input_closed") return;
  const facts = article.querySelector<HTMLElement>(":scope > .request-facts");
  const region = article.querySelector<HTMLElement>(":scope > .operation-region");
  if (facts !== null && region !== null) article.insertBefore(region, facts);
};

export const renderSavedCard = (record: CardRecord): HTMLElement => {
  const article = element("article", "card");
  const header = element("header", "card-header");
  header.append(element("h1", "title", record.kind === "preparing" ? statusCopy.loading.label : record.kind === "read"
    ? presentationContractRegistry.requireIdentity(record.contractId, record.contractVersion).title : presentationContractRegistry.requireCardKind(record.kind).title));
  article.append(header);
  if (record.kind === "wallet_selection" && record.outcome?.kind !== "wallet_selection") article.append(summary([[copy.label.network, networkText(record.context.chainId)]]));
  else if (record.kind === "signing" || record.kind === "transaction") {
    const account = record.context.account;
    const fields: SummaryField[] = [];
    if (account !== null) fields.push([copy.label.account, account.address], [copy.label.network, networkText(account.chainId)]);
    if (record.kind === "signing") fields.push([copy.label.signingMethod, copy.method[record.context.method]]);
    article.append(summary(fields));
  }
  article.append(operationRegion(renderCardStateMessage(record)));
  return article;
};

export const renderCardOperation = (value: CardOperationProjection, qr?: WalletQrMatrix): HTMLElement => {
  const node = value.kind === "wallet" ? renderWalletOperationValue({state: value.state, action: value.action, deadline: value.actionExpiresAt,
    ...(value.account === null ? {} : {account: value.account, network: value.account.chainId}),
    ...(value.failureCode === null ? {} : {failure: cardErrorRegistry.get(value.failureCode)})}, qr)
    : renderTokenResult({account: value.account, asset: value.asset, included: value.included, completedAt: value.completedAt});
  return node;
};

export const renderViewIssue = (issue: ViewIssue, placement: StatusPlacement = "inline"): HTMLElement => {
  if (issue.kind === "application") return renderApplicationFailure(issue.failure, placement);
  if (issue.kind === "operation_delivery") return renderStatus(statusCopy.actionUnknown, placement);
  return renderPresentationFailure(placement);
};

export const renderApplicationFailure = (failure: ApplicationFailure, placement: StatusPlacement = "page"): HTMLElement => {
  const region = renderStatus(failureCopy(failure.error), placement);
  region.setAttribute("role", "alert");
  appendDetails(region, [renderFailureDetails(failure.error)]);
  return region;
};
export const renderPresentationFailure = (placement: StatusPlacement = "page"): HTMLElement => {
  const region = renderStatus(statusCopy.presentationUnavailable, placement);
  region.setAttribute("role", "alert");
  return region;
};
export const renderPresentationPending = (): HTMLElement => renderStatus(statusCopy.loading, "page");
