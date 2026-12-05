import { deriveUniswapV4PoolId, ethereumEthUsdcPool, uniswapV4PoolKeySchema } from "../../src/protocols/uniswap-v4/client.js";
import { describe, expect, it } from "vitest";
import {ethereumArchivePublication} from "./ethereum-archive-fixture.js";

import {stockTokenTradeHistorySourceLimits} from "../../src/stock-token-trade-history/source-contract.js";
import {
  parseBaseMonthFile,
  parseBaseResolutionFile,
  parseEthereumRootFile,
  parseEthereumStateFile,
  StockTokenTradeHistorySourceCapacityError,
  StockTokenTradeHistorySourceIntegrityError,
} from "../../src/stock-token-trade-history/source-files.js";
import {
  assertStockTokenTradeHistoryPoolIdentity,
  stockTokenTradeHistorySourceIdentity,
} from "../../src/stock-token-trade-history/source-semantics.js";

const baseAddress = "0xaf3d76f1834a1d425780943c99ea8a608f8a93f9";
const poolId = `0x${"1".repeat(64)}`;
const uint256Maximum = (1n << 256n) - 1n;
const int128MagnitudeMaximum = 1n << 127n;
const maximumResolutionMinutes = 2_880n;
const tradeCountMaximum = maximumResolutionMinutes * BigInt(Number.MAX_SAFE_INTEGER);
const volumeMaximum = tradeCountMaximum * int128MagnitudeMaximum;
const priceNumerator = int128MagnitudeMaximum * 10n ** 249n;
const priceDenominator = int128MagnitudeMaximum - 1n;

describe("Ethereum archive market identity", () => {
  it("binds the root to the registered chain, manager and quote unit and preserves the finalized header", () => {
    const {rootFile, block} = ethereumArchivePublication();
    const read = (root: unknown) => parseEthereumRootFile(root, stockTokenTradeHistorySourceLimits);
    expect(read(rootFile).finalizedBlock).toEqual(block.anchor);
    for (const replacement of [
      {formatRevision: 2}, {chainId: "eip155:4663"}, {poolManager: baseAddress},
      {quoteAddress: baseAddress}, {quoteDecimals: 18},
      {finalizedBlock: {...rootFile.finalizedBlock, timestamp: "2026-09-01T01:00:11.001Z"}},
    ]) {
      expect(() => read({...rootFile, ...replacement})).toThrow(StockTokenTradeHistorySourceIntegrityError);
    }
  });

  it("distinguishes a different registered-pair pool from an inconsistent PoolKey", () => {
    const {stateFile} = ethereumArchivePublication();
    const native = ethereumEthUsdcPool.poolKey.currency0;
    const read = (state: unknown) => parseEthereumStateFile(state, native, 18, stockTokenTradeHistorySourceLimits);
    const original = read(stateFile);
    const id = original.poolPeriods[0]!.poolId;
    const facts = original.pools[id]!;
    const otherKey = {...facts.poolKey, tickSpacing: facts.poolKey.tickSpacing + 1};
    const otherId = deriveUniswapV4PoolId(otherKey);
    for (const pool of [id, otherId]) {
      const altered = {...original, pools: {[pool]: {...facts, poolKey: otherKey}},
        poolPeriods: original.poolPeriods.map(period => ({...period, poolId: pool}))};
      expect(() => read(altered)).toThrow(StockTokenTradeHistorySourceIntegrityError);
    }
  });

  it("bounds the first block of the anchor minute by the observed start block", () => {
    const {stateFile} = ethereumArchivePublication();
    const native = ethereumEthUsdcPool.poolKey.currency0;
    const read = (state: unknown) => parseEthereumStateFile(state, native, 18, stockTokenTradeHistorySourceLimits);
    const original = read(stateFile);
    const id = original.poolPeriods[0]!.poolId;
    const facts = original.pools[id]!;
    const first = BigInt(facts.sourceFrom.blockNumber);
    const withAnchor = (number: bigint) => ({...original, pools: {[id]: {...facts,
      startAnchor: {...facts.startAnchor, blockNumber: String(number)}}}});
    expect(() => read(withAnchor(first + 1n))).not.toThrow();
    expect(() => read(withAnchor(first - 1n))).toThrow(StockTokenTradeHistorySourceIntegrityError);
  });
});

describe("Robinhood archive month coverage limits", () => {
  it.each([
    ["2026-09", 43_200],
    ["2026-08", 44_640],
    ["2028-02", 41_760],
  ] as const)("applies the %s UTC minute ceiling before validating coverage entries", (month, maximum) => {
    const coverage = new Array<unknown>(maximum + 1);
    let inspected = false;
    Object.defineProperty(coverage, 0, {
      get() {
        inspected = true;
        throw new Error("Invalid coverage entry");
      },
    });
    const file = { baseCurrencyAddress: baseAddress, coverage, days: [], month, resolutions: {} };
    const parseMonth = () => parseBaseMonthFile(file, baseAddress, month, stockTokenTradeHistorySourceLimits);

    expect(parseMonth).toThrow(StockTokenTradeHistorySourceCapacityError);
    expect(inspected).toBe(false);
    coverage.length = maximum;
    expect(parseMonth).toThrow(StockTokenTradeHistorySourceIntegrityError);
    expect(inspected).toBe(true);
  });
});

const position = (blockNumber: string, fill: string, logIndex: number) => ({
  blockHash: `0x${fill.repeat(64)}`,
  blockNumber,
  transactionHash: `0x${(fill === "a" ? "c" : "d").repeat(64)}`,
  transactionIndex: 0,
  logIndex,
});

const resolutionValue = () => ({
  baseCurrencyAddress: baseAddress,
  candles: [{
    baseVolumeRaw: (tradeCountMaximum * (int128MagnitudeMaximum - 1n)).toString(),
    close: { numerator: priceNumerator.toString(), denominator: priceDenominator.toString() },
    firstSource: position("1", "a", 0),
    high: { numerator: priceNumerator.toString(), denominator: priceDenominator.toString() },
    intervalEnd: "2026-08-03T00:00:00.000Z",
    intervalStart: "2026-08-01T00:00:00.000Z",
    lastSource: position(maximumResolutionMinutes.toString(), "b", 0),
    low: { numerator: priceNumerator.toString(), denominator: priceDenominator.toString() },
    observedEnd: "2026-08-03T00:00:00.000Z",
    observedStart: "2026-08-01T00:00:00.000Z",
    open: { numerator: priceNumerator.toString(), denominator: priceDenominator.toString() },
    quoteVolumeRaw: volumeMaximum.toString(),
    sourceCandleCount: Number(maximumResolutionMinutes),
    tradeCount: tradeCountMaximum.toString(),
  }],
  coverage: [{
    fromBlock: "0",
    fromTimestamp: "2026-08-01T00:00:00.000Z",
    poolId,
    untilBlock: uint256Maximum.toString(),
    untilTimestamp: "2026-08-03T00:00:00.000Z",
  }],
  intervalSeconds: 172_800,
  ownerMonth: "2026-08",
});

const parse = (value: unknown, baseDecimals = 255) => parseBaseResolutionFile(
  value,
  baseAddress,
  baseDecimals,
  "2026-08",
  "2d",
  stockTokenTradeHistorySourceLimits,
);

describe("Stock Token trade-history source numeric admission", () => {
  it("binds the complete PoolKey to the exact derived PoolId", () => {
    const poolKey = uniswapV4PoolKeySchema.parse({
      currency0: stockTokenTradeHistorySourceIdentity.usdgAddress,
      currency1: baseAddress,
      fee: 3_000,
      hooks: "0x0000000000000000000000000000000000000000",
      tickSpacing: 60,
    });
    const derivedPoolId = deriveUniswapV4PoolId(poolKey);

    expect(() => assertStockTokenTradeHistoryPoolIdentity({
      poolId: derivedPoolId,
      baseCurrencyAddress: baseAddress,
      poolKey,
    })).not.toThrow();
    expect(() => assertStockTokenTradeHistoryPoolIdentity({
      poolId: `0x${"1".repeat(64)}`,
      baseCurrencyAddress: baseAddress,
      poolKey,
    })).toThrow("Pool identity is invalid.");
  });

  it("admits the reachable exact numeric maxima", () => {
    expect(parse(resolutionValue())).toBeDefined();
    for (const { baseDecimals, sourceCandleCount, tradesPerSourceCandle } of [
      { baseDecimals: 0, sourceCandleCount: 1, tradesPerSourceCandle: 1 },
      { baseDecimals: 6, sourceCandleCount: 1, tradesPerSourceCandle: 2 },
      { baseDecimals: 18, sourceCandleCount: 10, tradesPerSourceCandle: 1_000 },
    ]) {
      const value = resolutionValue();
      const candle = value.candles[0]!;
      const tradeCount = BigInt(sourceCandleCount) * BigInt(tradesPerSourceCandle);
      candle.sourceCandleCount = sourceCandleCount;
      candle.tradeCount = tradeCount.toString();
      candle.baseVolumeRaw = tradeCount.toString();
      candle.quoteVolumeRaw = tradeCount.toString();
      candle.observedEnd = new Date(
        Date.parse(candle.observedStart) + sourceCandleCount * 60_000,
      ).toISOString();
      if (tradeCount === 1n) candle.lastSource = candle.firstSource;
      const price = baseDecimals >= 6
        ? { numerator: (10n ** BigInt(baseDecimals - 6)).toString(), denominator: "1" }
        : { numerator: "1", denominator: (10n ** BigInt(6 - baseDecimals)).toString() };
      candle.open = price;
      candle.high = price;
      candle.low = price;
      candle.close = price;
      expect(parse(value, baseDecimals)).toBeDefined();
    }
  });

  it.each([
    // Prices are quote units per base. Each raw USDC unit is 10^12 wei at price 1.
    [2, 1000, 2000, 1000, 2000, "1500000000", "2", true],
    [2, 1000, 2000, 1000, 2000, "1600000000", "2", false],
    [2, 1000, 3000, 1000, 3000, "4000000000000000000", "10000000000", true],
    [1, 20, 20, 20, 20, "1000000000000000000", "2000000000", false],
    [2, 20, 20, 20, 20, "2000000000000000000", "4000000000", false],
    [2, 1000, 1000, 1000, 1000, "2000000000", "2", true],
    [3, 2000, 2000, 1000, 3000, "4000000000", "8", false],
    [4, 2000, 2000, 1000, 3000, "4000000000", "8", true],
  ] as const)("admits only jointly realizable one/two trades and required extrema: %s trades %s..%s", (n,o,c,l,h,b,q,valid) => {
    const file = resolutionValue();
    const candle = file.candles[0]!;
    const price = (p:number) => ({numerator:String(p), denominator:"1"});
    Object.assign(candle, {open:price(o), close:price(c), low:price(l), high:price(h), tradeCount:String(n),
      sourceCandleCount:1, observedEnd:"2026-08-01T00:01:00.000Z", baseVolumeRaw:b, quoteVolumeRaw:q});
    if (n === 1) candle.lastSource = candle.firstSource;
    if (valid) expect(parse(file,18)).toBeDefined();
    else expect(() => parse(file,18)).toThrow();
  });

  it.each([
    ["14000000000000","28001",true],
    ["12000000000000","24001",false],
    ["12000000000001","24000",false],
  ] as const)("reserves both raw minimum amounts for each required price", (base, quote, accepted) => {
    const file = resolutionValue();
    const candle = file.candles[0]!;
    const high = {numerator:"4001",denominator:"2"};
    const low = {numerator:"19999",denominator:"10"};
    Object.assign(candle,{open:high,high,low,close:low,baseVolumeRaw:base,quoteVolumeRaw:quote,
      tradeCount:"3",sourceCandleCount:1,observedEnd:"2026-08-01T00:01:00.000Z"});
    if (accepted) expect(parse(file,18)).toBeDefined();
    else expect(() => parse(file,18)).toThrow();
  });

  it("rejects each exact maximum plus one and non-minute source coverage", () => {
    const cases = [
      () => {
        const value = resolutionValue();
        value.coverage[0]!.untilBlock = (uint256Maximum + 1n).toString();
        return value;
      },
      () => {
        const value = resolutionValue();
        value.candles[0]!.tradeCount = (tradeCountMaximum + 1n).toString();
        return value;
      },
      () => {
        const value = resolutionValue();
        value.candles[0]!.baseVolumeRaw = (volumeMaximum + 1n).toString();
        return value;
      },
      () => {
        const value = resolutionValue();
        const price = {
          numerator: ((int128MagnitudeMaximum + 1n) * 10n ** 249n).toString(),
          denominator: priceDenominator.toString(),
        };
        Object.assign(value.candles[0]!, { open: price, high: price, low: price, close: price });
        return value;
      },
      () => {
        const value = resolutionValue();
        const price = {
          numerator: ((int128MagnitudeMaximum - 1n) * 10n ** 249n).toString(),
          denominator: (int128MagnitudeMaximum + 1n).toString(),
        };
        Object.assign(value.candles[0]!, { open: price, high: price, low: price, close: price });
        return value;
      },
      () => {
        const value = resolutionValue();
        value.candles[0]!.quoteVolumeRaw = (tradeCountMaximum - 1n).toString();
        return value;
      },
      () => {
        const value = resolutionValue();
        value.candles[0]!.sourceCandleCount = Number(maximumResolutionMinutes) + 1;
        return value;
      },
      () => {
        const value = resolutionValue();
        value.coverage[0]!.fromTimestamp = "2026-08-01T00:00:01.000Z";
        return value;
      },
    ];
    for (const create of cases) expect(() => parse(create())).toThrow();
  });
});
