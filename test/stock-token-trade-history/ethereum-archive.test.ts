import {gunzipSync} from "node:zlib";
import {describe, expect, it} from "vitest";
import {createCanonicalClock} from "../../src/core/index.js";
import {chainAnchorSchema} from "../../src/evm/primitives.js";
import {ethereumMainnetId} from "../../src/registry/client.js";
import {ethereumHistoryMarket, stockTokenTradeHistoryRequestAtBlock} from "../../src/stock-token-trade-history/result.js";
import {stockTokenTradeHistorySourceLimits} from "../../src/stock-token-trade-history/source-contract.js";
import {parseBaseResolutionFile} from "../../src/stock-token-trade-history/source-files.js";
import {createEthereumHistoryResult} from "../../src/stock-token-trade-history/result-builder.js";
import {createEthereumMarketHistoryArchive} from "../../src/stock-token-trade-history/ethereum-archive.js";
import {annualRetentionPublication, ethereumArchivePublication, recordedBoundaryPublication} from "./ethereum-archive-fixture.js";

type Publication = ReturnType<typeof ethereumArchivePublication>;
const input = {chainId: ethereumMainnetId, native: true, period: {count: 1, unit: "day"}} as const;
const prefix = `base/${ethereumHistoryMarket.poolKey.currency0}`;

const read = async (fixture: Publication, fetch = fixture.fetch,
  query: Parameters<typeof stockTokenTradeHistoryRequestAtBlock>[0] = input) => {
  const reader = createEthereumMarketHistoryArchive({clock: fixture.clock, fetch});
  try {
    const {requestedEnd,requestedStart,resolution} = stockTokenTradeHistoryRequestAtBlock(query,fixture.block.anchor);
    const publication = await reader.read({block: fixture.block, requestedEnd, requestedStart, resolution:resolution.label},
      new AbortController().signal);
    const result = createEthereumHistoryResult(query, fixture.block.anchor, 6, publication, fixture.clock.now());
    return {publication, result};
  } finally {
    await reader.close();
  }
};

describe("Ethereum ETH/USDC file archive", () => {
  it("reads only the native state, months and candle ranges when two markets share the same files", async () => {
    const fixture = ethereumArchivePublication();
    const {publication, result} = await read(fixture);
    expect(publication.archive.root.jsonSha256).toBe(fixture.rootJsonSha256);
    expect(publication.candles).toEqual([fixture.expectedCandle]);
    expect(publication.archive.resolutionMembers.map(m => m.ownerMonth)).toEqual(["2026-08","2026-09"]);
    const expectedReads = [
      {file:fixture.latestRoot, range:null},
      fixture.expectedMemberRead(`${prefix}/state`),
      ...["2026-08","2026-09"].flatMap(month => [
        fixture.expectedMemberRead(`${prefix}/month/${month}`),
        fixture.expectedMemberRead(`${prefix}/resolution/15m/${month}`),
      ]),
    ];
    expect(fixture.reads).toHaveLength(expectedReads.length);
    expect(fixture.reads).toEqual(expect.arrayContaining(expectedReads));
    expect(result.status).toBe("available");
    if (result.status !== "available") throw new Error("Expected stored candle positions");
    expect(result.positions.find(p => p.naturalStart === "2026-08-31T23:45:00.000Z")).toMatchObject({
      coverage:"complete", poolId:ethereumHistoryMarket.poolId, candle:null,
    });
    expect(result.positions.find(p => p.naturalStart === "2026-09-01T00:00:00.000Z")).toMatchObject({
      coverage:"complete", candle:fixture.expectedCandle,
    });
  });

  it("keeps the observed root without reading candle members for a day entirely after collection", async () => {
    const fixture = ethereumArchivePublication();
    const anchor = chainAnchorSchema.parse({...fixture.block.anchor, blockNumber: "24700",
      blockTimestamp: "2026-09-03T01:00:11.000Z", blockHash: "0x" + "e".repeat(64)});
    const {result} = await read({...fixture, block: {anchor},
      clock: createCanonicalClock(() => "2026-09-03T01:00:20.000Z")});
    expect(result).toMatchObject({status:"unavailable", reason:"outside_published_coverage",
      archive:{root:{jsonSha256:fixture.rootJsonSha256},resolutionMembers:[]}});
    expect(fixture.reads).toEqual([{file:fixture.latestRoot,range:null},fixture.expectedMemberRead(`${prefix}/state`)]);
  });

  it.each(["absent", "different gzip"] as const)("preserves a selected member's %s failure without falling back", async fault => {
    const fixture = ethereumArchivePublication();
    const target = fixture.expectedMemberRead(`${prefix}/resolution/15m/2026-09`);
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const response = await fixture.fetch(url, init);
      if (!String(url).endsWith(target.file) || new Headers(init?.headers).get("range") !== target.range) return response;
      if (fault === "absent") return new Response(null,{status:404});
      const original = Buffer.from(await response.arrayBuffer());
      const altered = Buffer.from(original);
      // The OS byte belongs to the gzip header; changing it preserves both the size and the decoded document.
      altered[9] = original[9]! ^ 1;
      expect(gunzipSync(altered)).toEqual(gunzipSync(original));
      return new Response(altered, {status:206, headers:response.headers});
    };
    await expect(read(fixture, fetch)).rejects.toMatchObject({code:fault === "absent" ? "source_unavailable" : "source_inconsistent"});
    expect(fixture.reads).toContainEqual(target);
    expect(fixture.reads.filter(item => item.range === null)).toEqual([{file:fixture.latestRoot, range:null}]);
  });

  it.each(["month_block","foreign_member","missing_month"] as const)("rejects %s even with valid root and member digests", async defect => {
    const fixture = ethereumArchivePublication({defect});
    await expect(read(fixture)).rejects.toMatchObject({code:"source_inconsistent"});
    expect(fixture.reads).toContainEqual(fixture.expectedMemberRead(`${prefix}/state`));
    expect(fixture.reads).not.toContainEqual({file:fixture.olderRoot, range:null});
  });

  it("coalesces 513 one-minute collection ranges before admitting the selected coverage", async () => {
    const fixture = ethereumArchivePublication({
      monthPieces:Array.from({length:513}, (_,i) => [i,i+1]), periods:[[0,513]],
    });
    const {publication} = await read(fixture);
    expect(publication.coverage).toEqual([{poolId:ethereumHistoryMarket.poolId,
      fromBlock:"10000", untilBlock:"12565", fromTimestamp:"2026-09-01T00:00:00.000Z", untilTimestamp:"2026-09-01T08:33:00.000Z"}]);
    expect(publication.candles).toEqual([fixture.expectedCandle]);
  });

  it("preserves a fifteen-minute hole between two observed runs in a 513-piece month", async () => {
    const fixture = ethereumArchivePublication({
      monthPieces:Array.from({length:513}, (_,i) => i < 255 ? [i,i+1] : [i+15,i+16]), periods:[[0,255],[270,528]],
    });
    const {publication,result} = await read(fixture);
    expect(publication.coverage).toHaveLength(2);
    expect(result.status).toBe("available");
    if (result.status !== "available") throw new Error("Expected available chart around the gap");
    expect(result.coverage.limitations).toContain("internal_coverage_gap");
    for (const [minute,coverage] of [["00","complete"], ["15","unavailable"], ["30","complete"]] as const) {
      const position = result.positions.find(p => p.naturalStart === `2026-09-01T04:${minute}:00.000Z`);
      expect(position).toMatchObject({coverage, candle:null, poolId:coverage === "complete" ? ethereumHistoryMarket.poolId : null});
    }
  });

  it("rejects a missing interior span in a month whose state claims full coverage", async () => {
    const fixture = ethereumArchivePublication({monthPieces:[[0,20],[21,60]], periods:[[0,60]]});
    await expect(read(fixture)).rejects.toMatchObject({code:"source_inconsistent"});
  });

  it("rejects 513 disjoint selected periods", async () => {
    const pieces = Array.from({length:513}, (_,i) => [2*i,2*i+1] as const);
    const fixture = ethereumArchivePublication({monthPieces:pieces,periods:pieces});
    await expect(read(fixture)).rejects.toMatchObject({code:"result_too_large"});
  });
});

describe("annual ETH chart at the retained day boundary", () => {
  const annual = {...input,period:{unit:"year",count:1}} as const;
  const firstStart = "2026-09-02T00:00:00.000Z";
  const nextStart = "2026-09-04T00:00:00.000Z";
  const september = (fixture: Publication) => parseBaseResolutionFile(
    fixture.memberJson(`${prefix}/resolution/2d/2026-09`), ethereumHistoryMarket.poolKey.currency0,
    18,"2026-09","2d",stockTokenTradeHistorySourceLimits,ethereumMainnetId,
  );

  it.each(["full","trimmed"] as const)("keeps the next full candle with %s first-day coverage", async mode => {
    const fixture = annualRetentionPublication(mode);
    const stored = september(fixture);
    expect(stored.candles.map(c => [c.intervalStart,c.tradeCount])).toEqual(
      mode === "full" ? [[firstStart,"2"],[nextStart,"1"]] : [[nextStart,"1"]],
    );
    const {publication,result} = await read(fixture,fixture.fetch,annual);
    expect(result).toMatchObject({status:"available",requestedStart:"2026-09-02T00:15:11.000Z",
      requestedEnd:"2027-09-02T00:15:11.000Z",resolution:{label:"2d",positionCount:183}});
    if (result.status !== "available") throw new Error("Expected retained chart");
    expect(result.positions[0]).toMatchObject({naturalStart:firstStart,coverage:"partial",poolId:null,candle:null});
    const prices = {numerator:"2000",denominator:"1"};
    // One fill at 00:02 on September 4, 4,322 minutes from the fixture's origin.
    const position = {blockNumber:"31610", blockHash:"0x"+(31610).toString(16).padStart(64,"0"),
      transactionHash:"0x"+(1_004_322).toString(16).padStart(64,"0"), transactionIndex:1,logIndex:3};
    const expected = {intervalStart:nextStart,intervalEnd:"2026-09-06T00:00:00.000Z",
      observedStart:"2026-09-04T00:02:00.000Z",observedEnd:"2026-09-04T00:03:00.000Z",
      firstSource:position,lastSource:position,sourceCandleCount:1,tradeCount:"1",
      open:prices,high:prices,low:prices,close:prices,baseVolumeRaw:"1000000000000000000",quoteVolumeRaw:"2000000000"};
    expect(publication.candles).toEqual([expected]);
    expect(result.positions.flatMap(p => p.candle ? [p.candle] : [])).toEqual([expected]);
  });

  it("rejects a first trade contradicting the raw cutoff even though its candle would be omitted", async () => {
    const fixture = annualRetentionPublication("invalid_block");
    const first = september(fixture).candles[0]!;
    expect(first).toMatchObject({intervalStart:firstStart,observedStart:"2026-09-02T00:03:00.000Z",
      firstSource:{blockNumber:"17275"},tradeCount:"2"});
    await expect(read(fixture,fixture.fetch,annual)).rejects.toMatchObject({code:"source_inconsistent"});
    expect(fixture.reads).toContainEqual(fixture.expectedMemberRead(`${prefix}/resolution/2d/2026-09`));
  });

  it("rejects a month whose raw ranges start on the day preceding the retained day", async () => {
    const fixture = annualRetentionPublication("previous_day");
    expect(september(fixture).candles).toHaveLength(2);
    await expect(read(fixture,fixture.fetch,annual)).rejects.toMatchObject({code:"source_inconsistent"});
  });

  it.each([
    ["2028-02-28T23:45:00Z","2027-02-28T23:45:11.000Z"],
    ["2028-02-29T00:00:00Z","2027-02-28T00:00:11.000Z"],
    ["2028-02-29T00:15:00Z","2027-02-28T00:15:11.000Z"],
  ])("returns the retained trades from the standalone publication through %s", async (publishedUntil, requestedStart) => {
    const stateStart = "2027-02-28T23:45:00.000Z";
    const fixture = recordedBoundaryPublication({rawStart:"2027-02-28T00:00:00Z", stateStart, publishedUntil});
    const {publication, result} = await read(fixture, fixture.fetch, annual);
    expect(result).toMatchObject({status:"available", requestedStart, resolution:{label:"2d"},
      coverage:{fromTimestamp: requestedStart > stateStart ? requestedStart : stateStart},
      archive:{root:{jsonSha256:fixture.rootJsonSha256}}});
    if (result.status !== "available") throw new Error("Expected the retained annual chart");
    const price = {numerator:"2000",denominator:"1"};
    const position = {blockNumber:"1327610", blockHash:"0x"+"1441fa".padStart(64,"0"),
      transactionHash:"0x"+"1347a2".padStart(64,"0"), transactionIndex:1,logIndex:3};
    const marchCandle = {intervalStart:"2027-03-03T00:00:00.000Z", intervalEnd:"2027-03-05T00:00:00.000Z",
      observedStart:"2027-03-03T00:02:00.000Z", observedEnd:"2027-03-03T00:03:00.000Z",
      firstSource:position, lastSource:position, sourceCandleCount:1,tradeCount:"1",
      open:price,high:price,low:price,close:price, baseVolumeRaw:"1000000000000000000",quoteVolumeRaw:"2000000000"};
    expect(publication.candles).toEqual([marchCandle]);
    expect(result.positions.flatMap(p => p.candle ? [p.candle] : [])).toEqual([marchCandle]);
    expect(fixture.reads.filter(r => r.range === null)).toEqual([{file:fixture.latestRoot,range:null}]);
  });

  it.each([
    {rawStart:"2027-02-28T00:00:00Z", stateStart:"2027-02-28T00:10:00Z", publishedUntil:"2028-02-29T00:16:00Z"},
    {rawStart:"2027-02-27T00:00:00Z", stateStart:"2027-02-28T23:45:00Z", publishedUntil:"2028-02-27T23:45:00Z"},
  ])("rejects an inconsistent retained start $stateStart at $publishedUntil", async input => {
    const fixture = recordedBoundaryPublication(input);
    await expect(read(fixture, fixture.fetch, annual)).rejects.toMatchObject({code:"source_inconsistent"});
    expect(fixture.reads).toContainEqual(fixture.expectedMemberRead(`${prefix}/month/2027-02`));
  });
});
