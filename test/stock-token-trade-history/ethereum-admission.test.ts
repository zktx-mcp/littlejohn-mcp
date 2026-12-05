import {createHash} from "node:crypto";
import {describe, expect, it, vi} from "vitest";
import {canonicalJsonStringify, captureCanonicalJson, parseUtcTimestamp, parseHash32} from "../../src/core/index.js";
import {nativeAssetUnitFor} from "../../src/registry/client.js";
import {chainAnchorSchema} from "../../src/evm/primitives.js";
import {EthereumHistoryReadError} from "../../src/stock-token-trade-history/source-contract.js";
import {uint256DecimalSchema} from "../../src/evm/amounts.js";
import {assertStockTokenTradeHistoryData, assertStockTokenTradeHistoryDataAt, assertStockTokenTradeHistoryIntrinsicData} from "../../src/stock-token-trade-history/result.js";
import {
  HistoryCollectionBoundaries, stockTokenTradeHistoryCoverageSegmentSchema, stockTokenTradeHistoryStoredCandleSchema,
} from "../../src/stock-token-trade-history/source-semantics.js";
import {ethereumHistoryFixture, ethereumHistoryInput, outsideEthereumHistoryPublication, type EthereumHistoryTestOptions} from "../interfaces/ethereum-history-fixture.js";

const time = (clock: string) => parseUtcTimestamp("2026-09-15T" + clock + ".000Z");
const run = async (options: EthereumHistoryTestOptions) => {
  const fixture = ethereumHistoryFixture(true, options);
  try {
    return await fixture.invoke(ethereumHistoryInput);
  } finally {
    await fixture.close();
  }
};

describe("Ethereum history publication admission", () => {
  it.each(["source_unavailable", "source_inconsistent", "result_too_large"] as const)(
    "delivers the archive reader's %s failure before publication", async code => {
      const result = await run({publication: () => { throw new EthereumHistoryReadError(code); }});
      expect(result).toMatchObject({ok: false, error: {code}});
      expect(result).not.toHaveProperty("evidence");
    },
  );

  it.each(["price numerator", "trade block", "coverage block"] as const)(
    "returns source_inconsistent for invalid %s syntax without leaking an arithmetic exception", async field => {
      const fixture = ethereumHistoryFixture(true, {publication: source => {
        const candle = source.candles[0]!;
        const segment = source.coverage[0]!;
        if (field === "coverage block") {
          return {...source, coverage: [{...segment, fromBlock: "x" as typeof segment.fromBlock}, ...source.coverage.slice(1)]};
        }
        const changed = field === "trade block"
          ? {...candle, firstSource: {...candle.firstSource, blockNumber: "x" as typeof candle.firstSource.blockNumber}}
          : {...candle, open: {...candle.open, numerator: "1.5"}};
        return {...source, candles: [changed, ...source.candles.slice(1)]};
      }});
      try {
        const result = await fixture.invoke(ethereumHistoryInput);
        expect(result).toMatchObject({ok: false, error: {category: "source", code: "source_inconsistent"}});
        expect(result).not.toHaveProperty("evidence");
        const returned = await fixture.read.mock.results[0]!.value;
        const parsed = field === "coverage block"
          ? stockTokenTradeHistoryCoverageSegmentSchema.safeParse(returned.coverage[0])
          : stockTokenTradeHistoryStoredCandleSchema.safeParse(returned.candles[0]);
        expect(parsed.success).toBe(false);
      } finally { await fixture.close(); }
    },
  );

  it("preserves a local TypeError before and after receiving valid publication data", async () => {
    const fault = new TypeError("local reader fault");
    const before = await run({publication: () => { throw fault; }});
    expect(before).toMatchObject({ok: false, error: {code: "internal_error"}});
    const validate = HistoryCollectionBoundaries.prototype.admitCandles;
    const afterValidation = vi.spyOn(HistoryCollectionBoundaries.prototype, "admitCandles")
      .mockImplementationOnce(function (this: HistoryCollectionBoundaries, candles) {
        validate.call(this, candles);
        throw fault;
      });
    try {
      const after = await run({});
      expect(afterValidation).toHaveBeenCalledOnce();
      expect(after).toMatchObject({ok: false, error: {code: "internal_error"}});
    } finally { afterValidation.mockRestore(); }
  });

  it.each([
    [{}, "10:01:35", "10:01:59"],
    [{start: time("10:01:00"), received: time("10:01:11")}, "10:01:11", "10:01:59"],
    [{evaluated: time("10:01:35")}, "10:01:35", "10:01:35"],
  ] as const)("records receipt at the source return and admits equal timestamps", async (options, receipt, evaluation) => {
    const result = await run(options);
    if (!result.ok || !("market" in result.data) || !("archive" in result.data)) throw new Error("Expected admitted publication");
    expect(result.data.archive.observedAt).toBe(time(receipt));
    expect(result.meta.evaluatedAt).toBe(time(evaluation));
    expect(() => assertStockTokenTradeHistoryDataAt(result.data, time("10:01:05"))).toThrow("exceeds evaluation");
    const quote = result.evidence.sources.find(source => source.purpose === "quote_token_decimals");
    if (!quote) throw new Error("Missing USDC observation");
    const {recordDigest, ...source} = quote;
    const claims = [{role: "quote_token_decimals", chainAnchor: result.data.block, value: {
      chainId: "eip155:1", address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6,
    }}];
    expect(recordDigest).toBe(createHash("sha256").update(canonicalJsonStringify(captureCanonicalJson({
      digestKind: "evidence_source_record", source, claims,
    }))).digest("base64url"));
    expect(result.evidence.sources.find(s => s.purpose === "native_units")).toMatchObject({
      sourceClass:"official_document", reference:{uri:"https://ethereum.org/developers/docs/networks/"},
    });
    expect(result.evidence.sources.find(s => s.purpose === "native_units")).not.toHaveProperty("chainAnchor");
    expect(quote.chainAnchor).toEqual(result.data.block);
    const native = result.evidence.sources.find(s => s.purpose === "native_units")!;
    const {recordDigest: nativeDigest, ...nativeSource} = native;
    const definition = nativeAssetUnitFor("eip155:1");
    expect(definition).toMatchObject({registryVersion:"1", decimals:"18", asset:{kind:"native",chainId:"eip155:1"}});
    expect(nativeDigest).toBe(createHash("sha256").update(canonicalJsonStringify(captureCanonicalJson({
      digestKind:"evidence_source_record",source:nativeSource,claims:[{role:"native_units",value:definition}],
    }))).digest("base64url"));
  });

  it.each([
    [{finalized: time("10:01:47")}, "source_inconsistent"],
    [{start: time("10:01:00"), received: time("10:01:10")}, "source_inconsistent"],
    [{evaluated: time("10:01:23")}, "internal_error"],
  ] as const)("distinguishes impossible publication time from a backwards local clock", async (options, code) => {
    expect(await run(options)).toMatchObject({ok: false, error: {code}});
  });

  it("keeps publication time under application ownership and checks stored member resolution", async () => {
    const givenTime = await run({publication: value => ({...value, archive:{...value.archive, observedAt:time("10:00:00")}})});
    expect(givenTime).toMatchObject({ok:false,error:{code:"source_inconsistent"}});

    const valid = await run({});
    if (!valid.ok || valid.data.status !== "available" || !("market" in valid.data)) throw new Error("Expected chart.");
    const data = valid.data;
    expect(() => assertStockTokenTradeHistoryIntrinsicData({...data, archive:{...data.archive,
      resolutionMembers:data.archive.resolutionMembers.map(member => ({...member,resolution:"1h" as const}))}})).toThrow("requested resolution");
    expect(() => assertStockTokenTradeHistoryIntrinsicData({...data, archive:{...data.archive,
      observedAt:time("10:01:10")}})).toThrow();
  });

  it("binds an outside-range result to the observed publication with no resolution members", async () => {
    const result = await run({publication: outsideEthereumHistoryPublication});
    if (!result.ok || !("archive" in result.data) || !("market" in result.data)) throw new Error("Expected observed root.");
    expect(result.data).toMatchObject({status:"unavailable",reason:"outside_published_coverage"});
    const record = result.evidence.sources.find(s => s.purpose === "market_history")!;
    const {recordDigest,...source} = record;
    const value = {root:result.data.archive.root, resolutionMembers:[],
      observation:{observedAt:time("10:01:35")}, derived:{reason:"outside_published_coverage",freshness:"current"}};
    expect(recordDigest).toBe(createHash("sha256").update(canonicalJsonStringify(captureCanonicalJson({
      digestKind:"evidence_source_record",source,claims:[{role:"market_history",value}],
    }))).digest("base64url"));
  });

  it.each(["2026-09", "2026-10"])("rejects a %s resolution member outside coverage on production and replay", async ownerMonth => {
    const control = await run({publication: outsideEthereumHistoryPublication});
    if (!control.ok || !("market" in control.data) || !("archive" in control.data) ||
        control.data.status !== "unavailable") throw new Error("Expected the outside-range control.");
    const outside = control.data;
    const fixture = ethereumHistoryFixture(true, {publication: value => ({
      ...outsideEthereumHistoryPublication(value),
      archive: {...value.archive, resolutionMembers: value.archive.resolutionMembers.map(member => ({...member, ownerMonth}))},
    })});
    try {
      const failed = await fixture.invoke(ethereumHistoryInput);
      expect(failed).toMatchObject({ok: false, error: {code: "source_inconsistent"}});
      expect(failed).not.toHaveProperty("evidence");
      expect(fixture.read).toHaveBeenCalledOnce();
      const publication: Awaited<ReturnType<typeof fixture.read>> = await fixture.read.mock.results[0]!.value;
      expect(publication.archive.resolutionMembers.map(m => m.ownerMonth)).toEqual([ownerMonth]);
      expect(() => assertStockTokenTradeHistoryData(ethereumHistoryInput, {...outside,
        archive: {...publication.archive, observedAt: outside.archive.observedAt}}))
        .toThrow("outside published coverage cannot reference resolution files");
    } finally { await fixture.close(); }
  });

  it("admits overlapping partial coverage with no eligible resolution file", async () => {
    const result = await run({publication: value => ({...value, candles: [],
      coverage: [{...value.coverage[0]!, untilTimestamp: time("07:05:00"), untilBlock: uint256DecimalSchema.parse("710")}],
      archive: {...value.archive, resolutionMembers: []}})});
    if (!result.ok || result.data.status !== "available" || !("market" in result.data)) throw new Error("Expected a chart.");
    expect(result.data.archive.resolutionMembers).toEqual([]);
    expect(result.data.positions.filter(p => p.coverage !== "unavailable")).toMatchObject([
      {naturalStart: time("07:00:00"), coverage: "partial", candle: null, poolId: null},
    ]);
  });

  it.each([
    // Root height 900 at 09:00 is consistent with the request (1000 at 10:00).
    ["1100", "09:30:00", "9"], ["1000", "10:00:00", "9"], ["1000", "10:00:12", "f"],
    ["1100", "10:00:12", "f"],
  ])("rejects contradictory finalized header identity or order", async (number, timestamp, hash) => {
    const result = await run({publication: value => ({...value, coverage:[], candles:[], archive:{...value.archive,
      resolutionMembers:[], root:{...value.archive.root, currentUntil:{timestamp:time("09:00:00"),blockNumber:uint256DecimalSchema.parse("900")},
        finalizedBlock:chainAnchorSchema.parse({...value.archive.root.finalizedBlock,blockNumber:number,
          blockHash:"0x"+hash!.repeat(64),blockTimestamp:time(timestamp!)})}}})});
    expect(result).toMatchObject({ok:false,error:{code:"source_inconsistent"}});
  });

  it("rejects a different resolution even with no candles and the correct owner month", async () => {
    const result = await run({publication: value => ({...value, candles: [], archive: {...value.archive,
      resolutionMembers: value.archive.resolutionMembers.map(member => ({...member, resolution: "1h"}))}})});
    expect(result).toMatchObject({ok:false, error:{code:"source_inconsistent"}});
  });

  it.each([
    ["1000", "09:59:00", true], ["1000", "10:00:00", true], ["999", "10:00:00", false],
  ] as const)("checks the first block at a UTC cutoff even outside coverage", async (height, cutoff, allowed) => {
    const result = await run({publication: value => ({...value, coverage:[], candles:[], archive:{
      ...value.archive, resolutionMembers:[], root:{...value.archive.root,
        currentUntil:{blockNumber:uint256DecimalSchema.parse(height),timestamp:time(cutoff)}},
    }})});
    expect(result).toMatchObject(allowed ? {ok:true,data:{reason:"outside_published_coverage"}}
      : {ok:false,error:{code:"source_inconsistent"}});
  });

  it.each([["702", true], ["802", false]] as const)("compares a trade minute with the original adjoining cutoff", async (height, valid) => {
    const result = await run({publication: publication => {
      const [first, second] = publication.coverage;
      const candle = publication.candles[0]!;
      const trade = {...candle.firstSource, blockNumber:uint256DecimalSchema.parse(height)};
      return {...publication, coverage:[first!, {...second!,fromTimestamp:first!.untilTimestamp,fromBlock:first!.untilBlock}],
        candles:[{...candle,firstSource:trade,lastSource:trade}]};
    }});
    expect(result).toMatchObject(valid ? {ok:true,data:{status:"available"}} : {ok:false,error:{code:"source_inconsistent"}});
  });

  it.each([
    [1, "07:01:00", false, true], [1, "07:15:00", false, false],
    [1, "07:01:00", true, true], [2, "07:02:00", false, true],
    [2, "07:02:00", true, false], [2, "07:15:00", false, true],
  ] as const)("checks contributing minute bounds and preserves sparse trades", async (minutes, end, sameBlock, valid) => {
    const result = await run({publication: publication => {
      const candle = publication.candles[0]!;
      const last = {...candle.firstSource, transactionIndex:2, logIndex:4,
        transactionHash:parseHash32("0x"+"c".repeat(64)),
        ...(!sameBlock && {blockNumber:uint256DecimalSchema.parse("780"),
          blockHash:parseHash32("0x"+"d".repeat(64))})};
      return {...publication, candles:[{...candle,tradeCount:"2",sourceCandleCount:minutes,observedEnd:time(end),lastSource:last}]};
    }});
    expect(result).toMatchObject(valid ? {ok:true,data:{status:"available"}} : {ok:false,error:{code:"source_inconsistent"}});
  });

  it("checks the independent minimum for each raw volume in both the source and public result", async () => {
    const options = (base: string, quote: string): EthereumHistoryTestOptions => ({publication: publication => {
      const sample = publication.candles[0]!;
      const high = {numerator:"4001",denominator:"2"};
      const low = {numerator:"19999",denominator:"10"};
      const candle = {...sample,open:high,high,low,close:low,baseVolumeRaw:base,quoteVolumeRaw:quote,tradeCount:"3",
        lastSource:{...sample.firstSource,transactionIndex:2,logIndex:5,transactionHash:parseHash32("0x"+"c".repeat(64))}};
      return {...publication,candles:[candle]};
    }});
    const normal = await run(options("14000000000000","28001"));
    if (!normal.ok || normal.data.status !== "available" || !("market" in normal.data)) throw new Error("Expected valid three-trade candle");
    const data = normal.data;
    for (const [base,quote] of [["12000000000000","24001"],["12000000000001","24000"]] as const) {
      expect(await run(options(base,quote))).toMatchObject({ok:false,error:{code:"source_inconsistent"}});
      const positions = data.positions.map(p => p.candle ? {...p,candle:{...p.candle,baseVolumeRaw:base,quoteVolumeRaw:quote}} : p);
      expect(() => assertStockTokenTradeHistoryIntrinsicData({...data,positions})).toThrow("required execution prices");
    }
  });

  it.each([["10:02:00",true],["10:12:00",false]] as const)("admits only observable trade minutes in a request-cut candle", async (lastMinute, valid) => {
    const yesterday = (hour: string) => parseUtcTimestamp("2026-09-14T"+hour+".000Z");
    const result = await run({requestTime:time("10:02:47"),finalized:time("10:25:11"),received:time("10:26:00"),
      evaluated:time("10:27:00"), publication: publication => {
        const [first, last] = publication.candles;
        const firstPosition = {...first!.firstSource,blockNumber:uint256DecimalSchema.parse("302")};
        const lastPosition = {...last!.firstSource,blockNumber:uint256DecimalSchema.parse("999")};
        const cutoff = {timestamp:time("10:15:00"),blockNumber:uint256DecimalSchema.parse("1050")};
        return {...publication, archive:{...publication.archive,root:{...publication.archive.root,currentUntil:cutoff}},
          coverage:[
            {...publication.coverage[0]!,fromTimestamp:yesterday("10:00:00"),untilTimestamp:yesterday("10:15:00"),
              fromBlock:uint256DecimalSchema.parse("300"),untilBlock:uint256DecimalSchema.parse("350")},
            {...publication.coverage[1]!,fromTimestamp:time("10:00:00"),untilTimestamp:cutoff.timestamp,
              fromBlock:uint256DecimalSchema.parse("990"),untilBlock:cutoff.blockNumber},
          ],
          candles:[
            {...first!,intervalStart:yesterday("10:00:00"),intervalEnd:yesterday("10:15:00"),observedStart:yesterday("10:00:00"),
              observedEnd:yesterday("10:01:00"),firstSource:firstPosition,lastSource:firstPosition},
            {...last!,intervalStart:time("10:00:00"),intervalEnd:cutoff.timestamp,observedStart:time(lastMinute),
              observedEnd:time(valid ? "10:03:00" : "10:13:00"),firstSource:lastPosition,lastSource:lastPosition},
          ]};
      }});
    if (!valid) {
      expect(result).toMatchObject({ok:false,error:{code:"source_inconsistent"}});
      return;
    }
    if (!result.ok || result.data.status !== "available" || !("market" in result.data)) throw new Error("Expected partial chart");
    const data = result.data;
    expect(data.positions[0]).toMatchObject({coverage:"partial",candle:{observedStart:yesterday("10:00:00")}});
    expect(data.positions.at(-1)).toMatchObject({coverage:"partial",candle:{observedEnd:time("10:03:00")}});
    expect(() => assertStockTokenTradeHistoryIntrinsicData({...data,coverage:{...data.coverage,
      fromTimestamp:yesterday("10:10:00"),limitations:["before_published_coverage","internal_coverage_gap"]}}))
      .toThrow("public candle position");
    const root = {...data.archive.root,currentUntil:{...data.archive.root.currentUntil,timestamp:time("10:10:00")}};
    expect(() => assertStockTokenTradeHistoryIntrinsicData({...data,archive:{...data.archive,root}}))
      .toThrow("public candle position");
  });

  it.each([["800", true], ["1050", false]] as const)("checks a shared cutoff before merging adjacent source ranges", async (split, allowed) => {
    const result = await run({received:time("11:06:00"), evaluated:time("11:07:00"), publication: value => {
      const first = value.coverage[0]!;
      const end = uint256DecimalSchema.parse("1300");
      const root = {...value.archive.root, currentUntil:{timestamp:time("11:00:00"), blockNumber:end},
        finalizedBlock:chainAnchorSchema.parse({...value.archive.root.finalizedBlock, blockNumber:end, blockTimestamp:time("11:05:00")})};
      return {...value, archive:{...value.archive,root},candles:[],coverage:[
        {...first, untilBlock:uint256DecimalSchema.parse(split)},
        {...first, fromTimestamp:first.untilTimestamp, fromBlock:uint256DecimalSchema.parse(split), untilTimestamp:time("11:00:00"),untilBlock:end},
      ]};
    }});
    expect(result).toMatchObject(allowed ? {ok:true,data:{status:"available"}} : {ok:false,error:{code:"source_inconsistent"}});
  });
});
