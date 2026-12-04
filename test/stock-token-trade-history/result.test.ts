import { describe, expect, it } from "vitest";

import {getCapabilityDefinitionSnapshot, parseUtcTimestamp} from "../../src/core/index.js";
import {chainAnchorSchema} from "../../src/evm/primitives.js";
import {uint256DecimalSchema} from "../../src/evm/amounts.js";
import {parseEvmAddress} from "../../src/evm/identities.js";
import {
  assertStockTokenTradeHistoryData,
  assertStockTokenTradeHistoryDataAt,
  createStockTokenTradeHistoryArchiveResult,
  deriveStockTokenTradeHistoryArchiveFreshness,
  projectStockTokenTradeHistoryEvidenceStages,
  selectStockTokenTradeHistoryResolution,
  stockTokenTradeHistoryCapability,
  stockTokenTradeHistoryInputSchema,
  stockTokenTradeHistoryMaximumSuccessUtf8Bytes,
  stockTokenTradeHistoryNaturalPositionCount,
  stockTokenTradeHistoryRequestAtBlock,
  stockTokenTradeHistoryRequestedStart,
  type StockTokenTradeHistoryPeriod,
  type StockTokenTradeHistoryData,
} from "../../src/stock-token-trade-history/index.js";
import {createStockTokenTradeHistorySource} from "../../src/stock-token-trade-history/source.js";
import { stockFactoryVerificationSchema } from "../../src/registry/index.js";
import {stockTokenTradeHistorySourceResolution} from "../../src/stock-token-trade-history/source-semantics.js";
import {projectMarketHistory, stockTokenTradeHistoryCoverageSegmentSchema} from "../../src/stock-token-trade-history/source-semantics.js";
import { stockTokenTradeHistoryDataSchema } from "../../src/stock-token-trade-history/result.js";
import {stockTokenTradeHistoryAvailableFixture, stockTokenTradeHistoryUnavailableFixture} from "../interfaces/stock-token-trade-history-fixture.js";
import {
  createStockTokenTradeHistoryCrossPoolFixture,
  createStockTokenTradeHistoryIncompleteWithSwapFixture,
  createStockTokenTradeHistoryPositivePreviousOwnerFixture, emptyPreviousOwnerFixture,
  augustResolutionFixture, type StockTokenTradeHistorySourceFixture,
} from "./source-fixture.js";

const request = { symbol: "AAPL", period: { count: 1, unit: "day" as const } };
const availableData = () => {
  const data = assertStockTokenTradeHistoryData(request, stockTokenTradeHistoryAvailableFixture().data);
  if (data.status !== "available" || !("officialAsset" in data)) throw new Error("Expected Robinhood history.");
  return data;
};
const unavailableData = () => {
  const data = assertStockTokenTradeHistoryData(request, stockTokenTradeHistoryUnavailableFixture().data);
  if (data.status !== "unavailable" || !("officialAsset" in data)) throw new Error("Expected unavailable Robinhood history.");
  return data;
};

const annualRequest = {symbol: "AAPL", period: {count: 1, unit: "year"}} as const;
const readAnnualChart = async (
  fixture: StockTokenTradeHistorySourceFixture, block: ReturnType<typeof chainAnchorSchema.parse>,
) => {
  const baseline = availableData();
  const selected = stockTokenTradeHistoryRequestAtBlock(annualRequest, block);
  const reader = createStockTokenTradeHistorySource({transport: fixture.transport, now: () => new Date("2027-09-01T00:01:00.000Z")});
  try {
    const source = await reader.read({
      baseCurrencyAddress: baseline.officialAsset.member.contractAddress,
      baseCurrencyDecimals: baseline.tokenDecimals.value,
      requestedStart: selected.requestedStart, requestedEnd: selected.requestedEnd,
      canonicalBlock: block, resolution: selected.resolution.label,
    });
    const data = createStockTokenTradeHistoryArchiveResult({
      request: annualRequest, officialAsset: baseline.officialAsset, block,
      stockFactory: stockFactoryVerificationSchema.parse({...baseline.stockFactory, block}),
      tokenDecimals: baseline.tokenDecimals.value, source,
    });
    if (data.status !== "available" || !("officialAsset" in data)) throw new Error("Expected a Robinhood chart.");
    return data;
  } finally { await reader.close(); }
};

describe("Stock Token trade-history period and result ownership", () => {
  it("rejects a retained Robinhood cutoff that contradicts the request header", () => {
    const data = availableData();
    if (!("officialAsset" in data)) throw new Error("Expected Robinhood archive.");
    // The request header is block 100 at 07:00. It cannot precede the first
    // block at that minute while already carrying the cutoff timestamp.
    const root = {...data.archive.root, currentUntil:{...data.archive.root.currentUntil,
      blockNumber: uint256DecimalSchema.parse("101")}};
    expect(() => assertStockTokenTradeHistoryData(request, {...data,archive:{...data.archive,root}}))
      .toThrow("Collection cutoff contradicts");
  });

  it("admits ambiguous official identities only in strict canonical order", () => {
    const available = availableData();
    if (!("officialAsset" in available)) throw new Error("Expected official asset fixture.");
    const data = {
      ...request, status: "unavailable", reason: "official_asset_symbol_ambiguous",
      snapshot: available.officialAsset.snapshot,
      candidateAssetUids: [`0x${"11".repeat(32)}`, `0x${"22".repeat(32)}`],
    };
    expect(stockTokenTradeHistoryDataSchema.parse(data)).toEqual(data);
    for (const candidateAssetUids of [
      [...data.candidateAssetUids].reverse(),
      [data.candidateAssetUids[0], data.candidateAssetUids[0]],
    ]) expect(() => stockTokenTradeHistoryDataSchema.parse({ ...data, candidateAssetUids }))
      .toThrow("Ambiguous Stock Token identities are invalid");
  });

  it("preserves the closed period branch and selects the finest admitted stored resolution", () => {
    expect(stockTokenTradeHistoryInputSchema.parse({ symbol: "aapl" })).toEqual({
      symbol: "AAPL",
      period: { count: 1, unit: "day" },
    });
    const requestedEnd = parseUtcTimestamp("2028-02-29T12:00:00.000Z");
    expect(stockTokenTradeHistoryRequestedStart(
      { count: 1, unit: "year" },
      requestedEnd,
    )).toBe("2027-02-28T12:00:00.000Z");
    const cases = [
      { period: { count: 1, unit: "day" }, expected: "15m" },
      { period: { count: 7, unit: "day" }, expected: "1h" },
      { period: { count: 1, unit: "year" }, expected: "2d" },
    ] as const satisfies readonly Readonly<{
      period: StockTokenTradeHistoryPeriod;
      expected: "15m" | "1h" | "2d";
    }>[];
    for (const { period, expected } of cases) {
      const requestedStart = stockTokenTradeHistoryRequestedStart(period, requestedEnd);
      const selected = selectStockTokenTradeHistoryResolution({ requestedStart, requestedEnd });
      expect(selected).toBe(expected);
      expect(stockTokenTradeHistoryNaturalPositionCount({
        requestedStart,
        requestedEnd,
        intervalSeconds: stockTokenTradeHistorySourceResolution(selected).intervalSeconds,
      })).toBeLessThanOrEqual(185);
    }
  });

  it("applies the accepted archive freshness boundary exactly once", () => {
    const currentUntil = parseUtcTimestamp("2026-08-24T06:00:00.000Z");
    expect(deriveStockTokenTradeHistoryArchiveFreshness({
      requestedEnd: parseUtcTimestamp("2026-08-24T06:30:00.000Z"),
      currentUntil,
    })).toBe("current");
    expect(deriveStockTokenTradeHistoryArchiveFreshness({
      requestedEnd: parseUtcTimestamp("2026-08-24T06:30:01.000Z"),
      currentUntil,
    })).toBe("stale");
    expect(deriveStockTokenTradeHistoryArchiveFreshness({
      requestedEnd: parseUtcTimestamp("2026-08-24T06:30:00.000Z"),
    })).toBe("unknown");
  });

  it("rejects a freshness claim that does not follow the admitted root", () => {
    const available = availableData();
    if (available.status !== "available") throw new TypeError("Expected available fixture data.");
    expect(() => assertStockTokenTradeHistoryData(
      { symbol: "AAPL", period: { count: 1, unit: "day" } },
      { ...available, freshness: available.freshness === "current" ? "stale" : "current" },
    )).toThrow("freshness");

    const unavailable = unavailableData();
    if (unavailable.status !== "unavailable" || !("archive" in unavailable)) {
      throw new TypeError("Expected archive-unavailable fixture data.");
    }
    expect(() => assertStockTokenTradeHistoryData(
      { symbol: "AAPL", period: { count: 1, unit: "day" } },
      { ...unavailable, freshness: "current" },
    )).toThrow("freshness");
  });

  it("preserves both material published-coverage limitations in semantic order", () => {
    const available = availableData();
    if (available.status !== "available") throw new TypeError("Expected available fixture data.");
    const sourceInput = {
      baseCurrencyAddress: available.officialAsset.member.contractAddress,
      baseCurrencyDecimals: available.tokenDecimals.value,
      requestedStart: available.requestedStart, requestedEnd: available.requestedEnd,
      canonicalBlock: available.block, resolution: available.resolution.label,
    };
    const coverage = stockTokenTradeHistoryCoverageSegmentSchema.parse({
      fromTimestamp: "2026-08-23T08:00:00.000Z", fromBlock: "75",
      poolId: Object.keys(available.archive.pools)[0]!,
      untilTimestamp: "2026-08-24T06:00:00.000Z", untilBlock: "98",
    });
    const derived = projectMarketHistory({
      quoteDecimals: 6, sourceInput, coverage: [coverage],
      resolutionOwnerMonths: ["2026-08"],
      candles: [],
    });
    if (!derived) throw new Error("Expected available chart coverage.");
    expect(derived.coverage).toEqual({
      fromTimestamp: "2026-08-23T08:00:00.000Z", untilTimestamp: "2026-08-24T06:00:00.000Z",
      status: "partial",
      limitations: ["before_published_coverage", "after_published_coverage"],
    });
  });

  it("ends raw coverage at the SourcePort and retains only position-owned public facts", () => {
    const available = availableData();
    if (available.status !== "available") throw new TypeError("Expected available fixture data.");
    expect(available.archive).not.toHaveProperty("coverage");
    expect(available.archive).not.toHaveProperty("coverageOwnerMonths");
    expect(available.coverage).toEqual({
      status: "complete",
      limitations: [],
      fromTimestamp: available.requestedStart,
      untilTimestamp: available.requestedEnd,
    });
    const positionPoolIds = [...new Set(available.positions.flatMap((position) =>
      position.poolId === null ? [] : [position.poolId]))].sort();
    expect(Object.keys(available.archive.pools).sort()).toEqual(positionPoolIds);
  });

  it("rejects changed relationships retained by the canonical public result", () => {
    const available = availableData();
    if (available.status !== "available") throw new TypeError("Expected available fixture data.");
    const candleIndex = available.positions.findIndex((position) => position.candle !== null);
    const changedCandle = available.positions[candleIndex]?.candle;
    if (candleIndex < 0 || changedCandle === undefined || changedCandle === null) {
      throw new TypeError("Expected one stored candle.");
    }
    const changed: StockTokenTradeHistoryData[] = [
      {
        ...available,
        coverage: {
          ...available.coverage,
          fromTimestamp: parseUtcTimestamp("2026-08-23T08:00:00.000Z"),
        },
      },
      {
        ...available,
        archive: {
          ...available.archive,
          base: {
            ...available.archive.base,
            state: {
              ...available.archive.base.state,
              logicalId: "base/0x0000000000000000000000000000000000000001/state",
            },
          },
        },
      },
      {
        ...available,
        archive: {
          ...available.archive,
          monthMembers: [...available.archive.monthMembers, available.archive.monthMembers[0]!],
        },
      },
      {
        ...available,
        archive: {
          ...available.archive,
          resolutionMembers: [],
        },
      },
      {
        ...available,
        archive: {
          ...available.archive,
          pools: {
            ...available.archive.pools,
            [`0x${"1".repeat(64)}`]: Object.values(available.archive.pools)[0]!,
          },
        },
      },
      {
        ...available,
        archive: {
          ...available.archive,
          root: {
            ...available.archive.root,
            currentUntil: {
              ...available.archive.root.currentUntil,
              timestamp: parseUtcTimestamp("2026-08-24T06:45:00.000Z"),
            },
          },
        },
      },
      {
        ...available,
        positions: available.positions.map((position, index) => index === candleIndex
          ? {
              ...position,
              candle: {
                ...changedCandle,
                lastSource: {
                  ...changedCandle.lastSource,
                  blockNumber: available.block.blockNumber,
                },
              },
            }
          : position),
      },
    ];
    for (const value of changed) {
      expect(() => assertStockTokenTradeHistoryData(
        { symbol: "AAPL", period: { count: 1, unit: "day" } },
        value,
      )).toThrow();
    }
    expect(() => assertStockTokenTradeHistoryData(request, {
      ...available,
      period: undefined,
    } as unknown as StockTokenTradeHistoryData)).toThrow();
  });

  it("carries the three producer semantic edge cases into exact public positions", async () => {
    const block = chainAnchorSchema.parse({
      chainId: "eip155:4663",
      blockNumber: "10000000",
      blockHash: `0x${"8".repeat(64)}`,
      blockTimestamp: "2027-09-01T00:01:00.000Z",
    });
    const positive = await readAnnualChart(createStockTokenTradeHistoryPositivePreviousOwnerFixture(), block);
    const empty = await readAnnualChart(emptyPreviousOwnerFixture(), block);
    expect(empty.archive.resolutionMembers.map(member => member.ownerMonth)).toEqual(["2026-08"]);
    expect(empty.positions[0]).toMatchObject({naturalStart:"2026-08-31T00:00:00.000Z",
      representedStart:"2026-09-01T00:01:00.000Z",coverage:"partial",poolId:null,candle:null});
    expect(() => assertStockTokenTradeHistoryData(annualRequest, empty)).not.toThrow();
    expect(empty.archive.monthMembers.map(member => member.ownerMonth)).toEqual(["2026-08", "2026-09"]);
    expect(() => assertStockTokenTradeHistoryData(annualRequest, {...empty, archive: {...empty.archive,
      monthMembers: empty.archive.monthMembers.filter(member => member.ownerMonth !== "2026-09")}}))
      .toThrow("month files disagree with the retained coverage");
    const wrongMember = {...empty.archive.resolutionMembers[0]!,ownerMonth:"2026-07"};
    expect(() => assertStockTokenTradeHistoryData(annualRequest, {...empty,archive:{...empty.archive,
      resolutionMembers:[wrongMember]}})).toThrow();
    const positivePosition = positive.positions.find((position) => position.candle !== null);
    expect(positivePosition).toMatchObject({
      coverage: "partial",
      poolId: expect.any(String),
      candle: { intervalStart: "2026-08-31T00:00:00.000Z" },
    });
    expect(projectStockTokenTradeHistoryEvidenceStages(positive).archive.claim).toMatchObject({
      archive: {
        monthMembers: [{ ownerMonth: "2026-08" }, { ownerMonth: "2026-09" }],
        resolutionMembers: [{ ownerMonth: "2026-08" }],
      },
      positions: expect.arrayContaining([expect.objectContaining({
        coverage: "partial",
        candle: expect.objectContaining({ intervalStart: "2026-08-31T00:00:00.000Z" }),
      })]),
    });
    expect(() => assertStockTokenTradeHistoryData(annualRequest, {
      ...positive,
      positions: positive.positions.map((position) => position === positivePosition
        ? { ...position, coverage: "complete" as const }
        : position),
    })).toThrow("position coverage");

    for (const createFixture of [
      createStockTokenTradeHistoryIncompleteWithSwapFixture,
      createStockTokenTradeHistoryCrossPoolFixture,
    ]) {
      const data = await readAnnualChart(createFixture(), block);
      expect(data.positions.find((position) => position.coverage === "partial"))
        .toMatchObject({ coverage: "partial", poolId: null, candle: null });
      expect(projectStockTokenTradeHistoryEvidenceStages(data).archive.claim).toMatchObject({
        positions: expect.arrayContaining([expect.objectContaining({
          coverage: "partial",
          poolId: null,
          candle: null,
        })]),
      });
      expect(Object.keys(data.archive.pools).sort()).toEqual(
        [...new Set(data.positions.flatMap((position) =>
          position.poolId === null ? [] : [position.poolId]))].sort(),
      );
    }
  });

  it("admits only month files that can contribute to the chart window", () => {
    const data = availableData();
    const august = data.archive.monthMembers[0]!;
    expect(august.ownerMonth).toBe("2026-08");
    const october = {ownerMonth: "2026-10", member: {...august.member,
      logicalId: august.member.logicalId.replace("2026-08", "2026-10")}};
    expect(() => assertStockTokenTradeHistoryData(request, {...data, archive: {...data.archive,
      monthMembers: [...data.archive.monthMembers, october]}})).toThrow("month files disagree with the retained coverage");
  });

  it("requires September only when the August resolution file depends on the crossing cell", async () => {
    const block = chainAnchorSchema.parse({chainId: "eip155:4663", blockNumber: "9000500",
      blockHash: "0x" + "8".repeat(64), blockTimestamp: "2026-08-31T12:00:00.000Z"});
    const onlyCrossing = await readAnnualChart(emptyPreviousOwnerFixture(), block);
    const otherAugustCell = await readAnnualChart(augustResolutionFixture(), block);
    for (const chart of [onlyCrossing, otherAugustCell]) {
      expect(chart.archive.resolutionMembers.map(member => member.ownerMonth)).toEqual(["2026-08"]);
      expect(chart.positions.at(-1)).toMatchObject({naturalStart: "2026-08-31T00:00:00.000Z",
        naturalEnd: "2026-09-02T00:00:00.000Z", representedEnd: block.blockTimestamp,
        candle: null, poolId: null, coverage: "partial"});
      expect(() => assertStockTokenTradeHistoryData(annualRequest, chart)).not.toThrow();
    }
    expect(onlyCrossing.positions.filter(p => p.coverage !== "unavailable")).toHaveLength(1);
    expect(onlyCrossing.archive.monthMembers.map(m => m.ownerMonth)).toEqual(["2026-08", "2026-09"]);
    expect(() => assertStockTokenTradeHistoryData(annualRequest, {...onlyCrossing, archive: {...onlyCrossing.archive,
      monthMembers: onlyCrossing.archive.monthMembers.filter(m => m.ownerMonth !== "2026-09")}}))
      .toThrow("resolution owner differs from the represented positions");
    expect(otherAugustCell.positions.at(-2)).toMatchObject({naturalStart: "2026-08-29T00:00:00.000Z",
      naturalEnd: "2026-08-31T00:00:00.000Z", candle: null, coverage: "complete"});
    expect(otherAugustCell.archive.monthMembers.map(m => m.ownerMonth)).toEqual(["2026-08"]);
  });

  it("re-admits identities and observation time on stage-complete unavailable results", () => {
    const available = availableData();
    if (available.status !== "available") throw new TypeError("Expected available fixture data.");
    expect(() => assertStockTokenTradeHistoryData(request, {
      status: "unavailable",
      reason: "stock_factory_unavailable",
      symbol: available.symbol,
      period: available.period,
      officialAsset: available.officialAsset,
      block: available.block,
      stockFactory: {
        status: "unavailable",
        member: { ...available.officialAsset.member, sourceName: "Different label" },
        reason: "source_unavailable",
      },
    })).toThrow("StockFactory unavailable identity");

    const selectedPeriodUnavailable = {
      status: "unavailable",
      symbol: available.symbol,
      period: available.period,
      officialAsset: available.officialAsset,
      block: available.block,
      stockFactory: available.stockFactory,
      tokenDecimals: available.tokenDecimals,
      requestedStart: available.requestedStart,
      requestedEnd: available.requestedEnd,
      resolution: available.resolution,
      archive: {
        status: "unavailable",
        reason: "outside_published_coverage",
        scope: "selected_period",
        observedAt: available.archive.observedAt,
        root: available.archive.root,
        base: available.archive.base,
      },
      freshness: available.freshness,
    } satisfies StockTokenTradeHistoryData;
    expect(() => assertStockTokenTradeHistoryData(request, selectedPeriodUnavailable)).not.toThrow();
    expect(projectStockTokenTradeHistoryEvidenceStages(selectedPeriodUnavailable).archive.outcome)
      .toBe("observed");
    const selectedBaseUnavailable = {
      ...selectedPeriodUnavailable,
      archive: {
        status: "unavailable" as const,
        reason: "asset_not_supported" as const,
        scope: "selected_base" as const,
        observedAt: selectedPeriodUnavailable.archive.observedAt,
        root: selectedPeriodUnavailable.archive.root,
      },
    } satisfies StockTokenTradeHistoryData;
    expect(() => assertStockTokenTradeHistoryData(request, selectedBaseUnavailable)).not.toThrow();
    expect(projectStockTokenTradeHistoryEvidenceStages(selectedBaseUnavailable).archive.outcome)
      .toBe("observed");
    const catalogUnavailable = unavailableData();
    expect(projectStockTokenTradeHistoryEvidenceStages(catalogUnavailable).archive.outcome)
      .toBe("source_failed");
    expect(projectStockTokenTradeHistoryEvidenceStages({
      ...selectedPeriodUnavailable,
      archive: { ...selectedPeriodUnavailable.archive, reason: "trade_history_inconsistent" },
    }).archive.outcome).toBe("source_inconsistent");
    expect(projectStockTokenTradeHistoryEvidenceStages(available).official.claim).toEqual({
      snapshot: available.officialAsset.snapshot,
      member: available.officialAsset.member,
    });
    expect(() => assertStockTokenTradeHistoryData(request, {
      ...selectedPeriodUnavailable,
      archive: {
        ...selectedPeriodUnavailable.archive,
        base: {
          ...selectedPeriodUnavailable.archive.base,
          baseCurrencyAddress: parseEvmAddress("0x0000000000000000000000000000000000000001"),
        },
      },
    })).toThrow("selected base identity");

    expect(() => assertStockTokenTradeHistoryDataAt({
      ...available,
      officialAsset: {
        ...available.officialAsset,
        snapshot: {
          ...available.officialAsset.snapshot,
          sourceObservedAt: parseUtcTimestamp("2026-08-24T07:00:02.000Z"),
        },
      },
    }, parseUtcTimestamp("2026-08-24T07:00:01.000Z"))).toThrow("observation");
  });

  it("owns the accepted initial feature success maximum", () => {
    expect(getCapabilityDefinitionSnapshot(stockTokenTradeHistoryCapability).maximumSuccessUtf8Bytes)
      .toBe(stockTokenTradeHistoryMaximumSuccessUtf8Bytes);
  });
});
