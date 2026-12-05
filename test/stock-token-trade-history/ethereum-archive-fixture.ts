import {createHash} from "node:crypto";
import {gunzipSync, gzipSync} from "node:zlib";
import {canonicalJsonStringify, captureCanonicalJson, createCanonicalClock, parseUtcTimestamp} from "../../src/core/index.js";
import {chainAnchorSchema} from "../../src/evm/primitives.js";
import {deriveUniswapV4PoolId, uniswapV4PoolKeySchema} from "../../src/protocols/uniswap-v4/client.js";
import {ethereumHistoryMarket} from "../../src/stock-token-trade-history/result.js";
import {stockTokenTradeHistorySourceIdentity} from "../../src/stock-token-trade-history/source-semantics.js";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const json = (value: unknown) => Buffer.from(canonicalJsonStringify(captureCanonicalJson(value)));
const epoch = Date.parse("2026-09-01T00:00:00.000Z");
const utc = (minute: number, seconds = 0) => parseUtcTimestamp(new Date(epoch + minute * 60_000 + seconds * 1000).toISOString());
// The first block of each synthetic minute lands eleven seconds after its UTC cutoff.
const height = (minute: number) => String(10_000 + 5 * minute);
const native = ethereumHistoryMarket.poolKey.currency0;
const secondBase = "0x1111111111111111111111111111111111111111";
const finalizedHash = "0x" + "f".repeat(64);
type Span = readonly [number, number];
type FileBody = readonly [string, unknown];

interface MemberRef {
  logicalId: string;
  assetSha256: string;
  gzipSha256: string;
  jsonSha256: string;
  jsonBytes: number;
  from: number;
  until: number;
}

interface FixtureOptions {
  singleMarket?: boolean;
  onlyCurrentRoot?: boolean;
  poolStart?: number;
  periods?: readonly Span[];
  recordedPeriods?: readonly Span[];
  tradeMinutes?: readonly number[];
  monthPieces?: readonly Span[];
  defect?: "month_block" | "missing_month" | "foreign_member" | "retention_trade_block";
}

const blockHash = (minute: number) => "0x" + Number(height(minute)).toString(16).padStart(64, "0");
const position = (minute: number) => ({
  blockHash: blockHash(minute), blockNumber: height(minute),
  transactionHash: "0x" + (1_000_000 + minute).toString(16).padStart(64, "0"),
  transactionIndex: 1, logIndex: 3,
});

// Each recorded trade exchanges 1 ETH for 2,000 USDC in a distinct minute.
const price = {numerator: "2000", denominator: "1"};
const candle = (start: number, end: number, fills: readonly number[]) => ({
  intervalStart: utc(start), intervalEnd: utc(end),
  observedStart: utc(fills[0]!), observedEnd: utc(fills.at(-1)! + 1),
  open: price, high: price, low: price, close: price,
  baseVolumeRaw: String(BigInt(fills.length) * 10n ** 18n),
  quoteVolumeRaw: String(BigInt(fills.length) * 2_000_000_000n),
  tradeCount: String(fills.length), sourceCandleCount: fills.length,
  firstSource: position(fills[0]!), lastSource: position(fills.at(-1)!),
});

export const ethereumArchivePublication = (options: FixtureOptions = {}) => {
  const periods = options.periods ?? [[-30, 60]];
  const recordedPeriods = options.recordedPeriods ?? periods;
  const tradeMinutes = options.tradeMinutes ?? [2];
  const monthPieces = options.monthPieces ?? [[-30, 0], [0, 60]];
  const first = periods[0]![0];
  const until = periods.at(-1)![1];
  const months = [...new Set(monthPieces.map(([from]) => utc(from).slice(0, 7)))];
  const assets: Array<{assetName: string; sha256: string; bytes: number; logicalIds: string[]; releaseTag: string}> = [];
  const files = new Map<string, Buffer>();
  const references = new Map<string, MemberRef>();

  const pack = (tag: string, prefix: "index" | "data", bodies: FileBody[]) => {
    bodies.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const entries = bodies.map(([logicalId, body]) => {
      const bytes = json(body);
      return {logicalId, bytes, gzip: gzipSync(bytes)};
    });
    const file = Buffer.concat(entries.map(e => e.gzip));
    const digest = sha(file);
    const name = `${prefix}-${digest}.bin`;
    assets.push({sha256: digest, bytes: file.length, releaseTag: tag, assetName: name,
      logicalIds: entries.map(e => e.logicalId)});
    files.set(`${tag}/${name}`, file);
    let offset = 0;
    for (const entry of entries) {
      references.set(entry.logicalId, {logicalId: entry.logicalId, from: offset, until: offset + entry.gzip.length,
        jsonBytes: entry.bytes.length, jsonSha256: sha(entry.bytes), gzipSha256: sha(entry.gzip), assetSha256: digest});
      offset += entry.gzip.length;
    }
  };
  const monthsToPack: FileBody[] = [];
  const statesToPack: FileBody[] = [];
  const {resolutions} = stockTokenTradeHistorySourceIdentity;
  const markets = (options.singleMarket ? [native] : [native, secondBase]).map(address => {
    const poolKey = uniswapV4PoolKeySchema.parse({...ethereumHistoryMarket.poolKey, currency0: address});
    return {address, poolKey, poolId: deriveUniswapV4PoolId(poolKey)};
  });
  for (const month of months) {
    const dataToPack: FileBody[] = [];
    const raw = monthPieces.filter(([from]) => utc(from).startsWith(month));
    const monthStart = (Date.parse(month + "-01T00:00:00Z") - epoch) / 60_000;
    const nextMonth = new Date(epoch + monthStart * 60_000);
    nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
    const monthEnd = (nextMonth.getTime() - epoch) / 60_000;
    const days = [...new Set(raw.flatMap(([from, end]) => {
      const dates: string[] = [utc(from).slice(0, 10)];
      for (let day = (Math.floor(from / 1440) + 1) * 1440; day < end; day += 1440) dates.push(utc(day).slice(0, 10));
      return dates;
    }))];
    for (const {address, poolId} of markets) {
      const segments = (spans: readonly Span[]) => spans.map(([from, to]) => ({
        poolId, fromBlock: height(from), untilBlock: height(to), fromTimestamp: utc(from), untilTimestamp: utc(to),
      }));
      const buildCandles = (seconds: number) => {
        const buckets = new Map<number, number[]>();
        if (address === native) for (const minute of tradeMinutes) {
          const interval = seconds * 1000;
          const start = (Math.floor((epoch + minute * 60_000) / interval) * interval - epoch) / 60_000;
          if (!utc(start).startsWith(month) || !recordedPeriods.some(([a,b]) => a <= start && start + seconds/60 <= b)) continue;
          const fills = buckets.get(start) ?? [];
          fills.push(minute);
          buckets.set(start, fills);
        }
        return [...buckets].map(([start, fills]) => candle(start, start + seconds/60, fills));
      };
      for (const day of days) {
        const dayStart = (Date.parse(day + "T00:00:00Z") - epoch) / 60_000;
        const dayCoverage = raw.map(([a,b]): Span => [Math.max(a,dayStart), Math.min(b, dayStart + 1440)])
          .filter(([a,b]) => a < b);
        dataToPack.push([`base/${address}/day/${day}`, {baseCurrencyAddress: address, day,
          coverage: segments(dayCoverage), candles: buildCandles(60).filter(c => c.intervalStart.startsWith(day)).map(c => ({
            intervalStart:c.intervalStart, intervalEnd:c.intervalEnd, open:c.open, high:c.high, low:c.low, close:c.close,
            baseVolumeRaw:c.baseVolumeRaw, quoteVolumeRaw:c.quoteVolumeRaw, tradeCount:Number(c.tradeCount), firstSource:c.firstSource, lastSource:c.lastSource,
          }))}]);
      }
      for (const resolution of resolutions.filter(r => r.partition === "month")) {
        const width = resolution.intervalSeconds * 1000;
        const resolutionEnd = (Math.ceil((epoch + monthEnd * 60_000) / width) * width - epoch) / 60_000;
        const clipped = recordedPeriods.map(([a,b]): Span => [Math.max(a,monthStart), Math.min(b,resolutionEnd)])
          .filter(([a,b]) => a < b);
        const candles = buildCandles(resolution.intervalSeconds);
        if (options.defect === "retention_trade_block" && resolution.label === "2d" && month === months[0] && candles.length > 0) {
          const source = candles[0]!.firstSource;
          source.blockNumber = height(first);
          source.blockHash = blockHash(first);
        }
        dataToPack.push([`base/${address}/resolution/${resolution.label}/${month}`, {baseCurrencyAddress: address,
          ownerMonth: month, intervalSeconds: resolution.intervalSeconds, coverage: segments(clipped), candles}]);
      }
    }
    pack(`market-data-${month}-s1`, "data", dataToPack);
    for (const {address, poolId} of markets) {
      const daily = days.map(day => references.get(`base/${address}/day/${day}`)!);
      const byResolution = Object.fromEntries(resolutions.filter(r => r.partition === "month").map(({label}) =>
        [label, references.get(`base/${address}/resolution/${label}/${month}`)!]));
      if (options.defect === "foreign_member" && address === native) {
        byResolution["15m"] = {...byResolution["15m"]!, assetSha256: "3".repeat(64)};
      }
      monthsToPack.push([`base/${address}/month/${month}`, {baseCurrencyAddress: address, month, days: daily, resolutions: byResolution,
        coverage: raw.map(([from,end], index) => ({poolId, fromTimestamp: utc(from), untilTimestamp: utc(end),
          fromBlock: height(from), untilBlock: options.defect === "month_block" && address === native && index === raw.length - 1
            ? String(Number(height(end)) - 1) : height(end)}))}]);
    }
  }
  pack("market-data-index-s1", "index", monthsToPack);
  for (const {address, poolId, poolKey} of markets) {
    const poolStart = options.poolStart ?? first;
    const sourceFrom = {blockNumber: height(poolStart), timestamp: utc(poolStart)};
    const historyFrom = {blockNumber: height(first), timestamp: utc(first)};
    statesToPack.push([`base/${address}/state`, {baseCurrencyAddress: address, decimals: 18,
      poolPeriods: periods.map(([from,end]) => ({poolId, fromBlock: height(from), untilBlock: height(end), fromTimestamp: utc(from), untilTimestamp: utc(end)})),
      pools: {[poolId]: {poolKey, historyFrom, sourceFrom, startAnchor: {...sourceFrom, timestamp: utc(poolStart,11)}}},
      months: months.filter((_, i) => options.defect !== "missing_month" || address !== native || i !== 0)
        .map(month => references.get(`base/${address}/month/${month}`)!)}]);
  }
  pack("market-data-index-s1", "index", statesToPack);
  const anchor = chainAnchorSchema.parse({chainId: "eip155:1", blockTimestamp: utc(until,11), blockHash: finalizedHash,
    blockNumber: height(until)});
  const root = {assets: assets.sort((a,b) => a.sha256 < b.sha256 ? -1 : 1), formatRevision: 1, chainId: "eip155:1",
    poolManager: ethereumHistoryMarket.poolManager, quoteAddress: ethereumHistoryMarket.quoteAsset.address, quoteDecimals: 6,
    baseCurrencies: Object.fromEntries(markets.map(({address}) => [address, references.get(`base/${address}/state`)!])),
    currentUntil: {blockNumber: height(until), timestamp: utc(until)},
    finalizedBlock: {blockNumber: anchor.blockNumber, timestamp: anchor.blockTimestamp, blockHash: anchor.blockHash}, resolutions};
  const snapshots = [1,2].map(publicationSequence => {
    const body = json({...root, publicationSequence});
    const file = gzipSync(body);
    const name = `root-s${publicationSequence}-${sha(file)}.json.gz`;
    files.set(`market-data-catalog/${name}`, file);
    return {name, size: file.length, state: "uploaded", digest: sha(body)};
  });
  const reads: Array<{file: string; range: string | null}> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.href === "https://api.github.com/repos/zktx-mcp/ethereum-token-index/releases/tags/market-data-catalog") {
      return Response.json({id: 17});
    }
    if (url.href === "https://api.github.com/repos/zktx-mcp/ethereum-token-index/releases/17/assets?per_page=100&page=1") {
      const listed = options.onlyCurrentRoot ? snapshots.slice(-1) : snapshots;
      return Response.json(listed.map(({name, size, state}) => ({name,size,state})));
    }
    const baseUrl = "https://github.com/zktx-mcp/ethereum-token-index/releases/download/";
    if (!url.href.startsWith(baseUrl)) throw new Error("Unexpected archive destination");
    const key = url.href.slice(baseUrl.length);
    const file = files.get(key);
    const range = new Headers(init?.headers).get("range");
    reads.push({file:key, range});
    if (!file) return new Response(null, {status:404});
    if (range === null) return new Response(file);
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match || Number(match[2]) >= file.length) return new Response(null, {status:416});
    const start = Number(match[1]), end = Number(match[2]);
    return new Response(file.subarray(start,end+1), {status:206, headers:{"content-range":`bytes ${start}-${end}/${file.length}`}});
  };
  const expectedMemberRead = (id: string) => {
    const ref = references.get(id)!;
    const asset = assets.find(a => a.sha256 === ref.assetSha256)!;
    return {file: `${asset.releaseTag}/${asset.assetName}`, range: `bytes=${ref.from}-${ref.until - 1}`};
  };
  const stateFile = statesToPack.find(([id]) => id === `base/${native}/state`)![1];
  const rootFile = {...root, publicationSequence:2};
  const memberJson = (id: string): unknown => {
    const ref = references.get(id)!;
    const file = files.get(expectedMemberRead(id).file)!;
    return JSON.parse(gunzipSync(file.subarray(ref.from,ref.until)).toString("utf8"));
  };
  return {rootFile, stateFile, block:{anchor}, clock:createCanonicalClock(() => utc(until,20)), fetch, reads, rootJsonSha256:snapshots[1]!.digest,
    latestRoot: `market-data-catalog/${snapshots[1]!.name}`, olderRoot: `market-data-catalog/${snapshots[0]!.name}`,
    expectedMemberRead, memberJson, expectedCandle: candle(0,15,[2])};
};

function collectionSlices(start: number, until: number): Span[] {
  const pieces: Span[] = [];
  for (let minute = start; minute < until;) {
    const next = Math.min(until, (Math.floor(minute / 15) + 1) * 15);
    pieces.push([minute, next]);
    minute = next;
  }
  return pieces;
}

export const annualRetentionPublication = (mode: "full" | "trimmed" | "invalid_block" | "previous_day") => {
  const day = 24 * 60;
  const retained = day + 15; // 2026-09-02 00:15 UTC
  const until = (Date.parse("2027-09-02T00:15:00Z") - epoch) / 60_000;
  const start = mode === "trimmed" ? retained : (mode === "previous_day" ? day - 15 : day);
  return ethereumArchivePublication({
    singleMarket: true, poolStart: day - 15, periods: [[retained, until]], recordedPeriods: [[start, until]],
    monthPieces: collectionSlices(start, until),
    tradeMinutes: mode === "trimmed" ? [day + 22, 3 * day + 2] : [day + 3, day + 22, 3 * day + 2],
    ...(mode === "invalid_block" && {defect: "retention_trade_block" as const}),
  });
};

export const recordedBoundaryPublication = (input: {rawStart: string; stateStart: string; publishedUntil: string}) => {
  const minuteOf = (time: string) => (Date.parse(time) - epoch) / 60_000;
  const raw = minuteOf(input.rawStart), state = minuteOf(input.stateStart), until = minuteOf(input.publishedUntil);
  return ethereumArchivePublication({
    singleMarket: true, onlyCurrentRoot: true, poolStart: raw,
    periods: [[state, until]], recordedPeriods: [[raw, until]],
    monthPieces: [...collectionSlices(raw, state), ...collectionSlices(state, until)],
    tradeMinutes: [minuteOf("2027-02-28T01:02:00Z"), minuteOf("2027-03-03T00:02:00Z")],
  });
};
