import {createHash} from "node:crypto";
import {gzipSync} from "node:zlib";
import type {MarketHistoryArchive} from "../../src/stock-token-trade-history/ports.js";
import {vi} from "vitest";
import {createCapabilityInvocationAuthority, createObservationAuthority, ObservationAuthorityRegistry, parseUnsignedDecimal,
  parseUtcTimestamp, sourceReferenceSchema} from "../../src/core/index.js";
import {chainAnchorSchema} from "../../src/evm/primitives.js";
import {ethereumMainnetId, nativeAssetUnitFor} from "../../src/registry/client.js";
import {createStockTokenTradeHistoryApplication} from "../../src/stock-token-trade-history/application.js";
import {ethereumHistoryMarket, ethereumHistoryPublicationSchema} from "../../src/stock-token-trade-history/result.js";
import {stockTokenTradeHistoryCoverageSegmentSchema, stockTokenTradeHistoryStoredCandleSchema} from "../../src/stock-token-trade-history/source-semantics.js";
import {stockTokenTradeHistoryCapability} from "../../src/stock-token-trade-history/contracts.js";
import {createStockTokenTradeHistoryObservationAuthorities} from "../../src/stock-token-trade-history/application-factory.js";
import {invokeBinding} from "../core/capability-harness.js";
import {createPriceFixture} from "../market-prices/fixture.js";

const at = (hour: string) => parseUtcTimestamp(`2026-09-15T${hour}:00.000Z`);
const block = chainAnchorSchema.parse({chainId: ethereumMainnetId, blockNumber: "1000", blockHash: "0x" + "f".repeat(64), blockTimestamp: at("10:00")});
export const ethereumHistoryInput = {chainId: ethereumMainnetId, native: true, period: {unit: "day", count: 1}} as const;

type Publication = Awaited<ReturnType<MarketHistoryArchive["read"]>>;

export const outsideEthereumHistoryPublication = (value: Publication): Publication => ({
  archive: {...value.archive, resolutionMembers: []},
  coverage: [{...value.coverage[0]!, fromTimestamp: parseUtcTimestamp("2026-09-13T07:00:00.000Z"),
    untilTimestamp: parseUtcTimestamp("2026-09-13T08:00:00.000Z")}],
  candles: [],
});

export interface EthereumHistoryTestOptions {
  start?: string;
  received?: string;
  evaluated?: string;
  publication?: (value: Publication) => Publication;
  finalized?: string;
  requestTime?: string;
}

export const ethereumHistoryFixture = (connected: boolean, options: EthereumHistoryTestOptions = {}) => {
  let now = options.start ?? "2026-09-15T10:01:23.000Z";
  const base = createPriceFixture({now: () => now});
  const sources = createStockTokenTradeHistoryObservationAuthorities(base.clock);
  const archiveAuthority = createObservationAuthority({clock: base.clock, sourceClass: "public_dataset", owner: "Synthetic archive",
    reference: sourceReferenceSchema.parse({kind: "public", sourceId: "test-history", uri: "https://fixture.invalid/history"})});
  const native = createObservationAuthority({clock: base.clock, sourceClass: "official_document", owner: "Native asset definition",
    reference: sourceReferenceSchema.parse({kind: "public", sourceId: "native-ether-definition", uri: nativeAssetUnitFor(ethereumMainnetId)!.chainSource})});
  const rpc = base.dependencies.protocolReads.observationAuthority;
  const segment = (from: string, until: string, first: string, end: string) => stockTokenTradeHistoryCoverageSegmentSchema.parse({
    fromTimestamp: at(from), untilTimestamp: at(until), fromBlock: first, untilBlock: end, poolId: ethereumHistoryMarket.poolId,
  });
  // One ETH exchanged for 2000 USDC in each of two distinct fifteen-minute intervals.
  const trade = (start: string, end: string, number: string, digit: string) => {
    const price = {numerator: "2000", denominator: "1"};
    const position = {blockNumber: number, blockHash: "0x"+digit.repeat(64), transactionIndex: 1, logIndex: 3,
      transactionHash: "0x"+digit.repeat(63)+"a"};
    return stockTokenTradeHistoryStoredCandleSchema.parse({intervalStart: at(start), intervalEnd: at(end),
      observedStart: at(start), observedEnd: at(start.slice(0,3)+"01"), open: price, high: price, low: price, close: price,
      baseVolumeRaw: "1000000000000000000", quoteVolumeRaw: "2000000000", tradeCount: "1", sourceCandleCount: 1,
      firstSource: position, lastSource: position});
  };
  const read = vi.fn(async () => {
    const finalTime = options.finalized ?? "2026-09-15T10:01:11.000Z";
    const finalizedBlock = chainAnchorSchema.parse({...block, blockNumber: "1100", blockTimestamp: finalTime,
      blockHash: "0x"+createHash("sha256").update(finalTime).digest("hex")});
    const publication = {
    archive: ethereumHistoryPublicationSchema.parse({
      root: {jsonSha256: "1".repeat(64), poolManager: ethereumHistoryMarket.poolManager,
        finalizedBlock, currentUntil: {timestamp: block.blockTimestamp, blockNumber: "1000"}},
      resolutionMembers: [{role:"resolution",resolution:"15m",ownerMonth:"2026-09",member:{logicalId:"eth-usdc/2026-09/15m",assetSha256:"2".repeat(64),
        gzipSha256:"3".repeat(64),jsonSha256:"4".repeat(64)}}]}),
    coverage: [segment("07:00","08:00","700","800"), segment("09:00","10:00","900","1000")],
    candles: [trade("07:00","07:15","702","7"), trade("09:00","09:15","902","9")],
    };
    const supplied = options.publication?.(publication) ?? publication;
    // Bind each normalized test member to the supplied candles, including
    // variants. No fetch or installed Ethereum archive is involved.
    for (const item of supplied.archive.resolutionMembers) {
      const json = JSON.stringify({role:item.role, ownerMonth:item.ownerMonth, resolution:item.resolution,
        candles:supplied.candles.filter(candle => candle.intervalStart.slice(0,7) === item.ownerMonth)});
      const packedDigest = createHash("sha256").update(gzipSync(json)).digest("hex");
      item.member = {logicalId:`eth-usdc/${item.ownerMonth}/${item.resolution}`,
        jsonSha256:createHash("sha256").update(json).digest("hex"), gzipSha256:packedDigest, assetSha256:packedDigest};
    }
    const {jsonSha256: _placeholder, ...rootFields} = supplied.archive.root;
    supplied.archive.root.jsonSha256 = createHash("sha256").update(JSON.stringify({chainId: ethereumMainnetId, poolId: ethereumHistoryMarket.poolId, ...rootFields,
      resolutionMembers: supplied.archive.resolutionMembers, coverage: supplied.coverage})).digest("hex");
    now = options.received ?? "2026-09-15T10:01:35.000Z";
    return supplied;
  });
  const rejected = vi.fn(async (): Promise<never> => {throw new Error("Unexpected Robinhood history read");});
  const requestBlock = options.requestTime ? chainAnchorSchema.parse({...block,
    blockTimestamp: options.requestTime, blockHash:"0x"+createHash("sha256").update(options.requestTime).digest("hex")}) : block;
  const current = vi.fn(async () => ({anchor: requestBlock}));
  const decimals = vi.fn(async () => ({status: "observed" as const, value: parseUnsignedDecimal("6")}));
  const app = createStockTokenTradeHistoryApplication({...base.dependencies,
    chainInvocations: {async run(signal, effect) {
      const result = await base.dependencies.chainInvocations.run(signal, effect);
      now = options.evaluated ?? "2026-09-15T10:01:59.000Z";
      return result;
    }},
    source: {read: rejected, close: async () => {}}, archiveObservationAuthority: sources.archive,
    ethereumNetwork: {invocationAuthority: createCapabilityInvocationAuthority(base.clock, ethereumMainnetId),
      invocationPorts: {observations: new ObservationAuthorityRegistry(base.clock,[rpc,archiveAuthority,native])},
      archives: connected ? [{market: ethereumHistoryMarket, observationAuthority: archiveAuthority, read}] : [],
      reads: {nativeUnitAuthority: native, currentBlockReads: {resolveCurrentBlock: current}, protocolReads: {...base.dependencies.protocolReads, readTokenDecimals: decimals}},
    }});
  return {advanceTo: (value: string) => {now = value;}, read, current, decimals, rejected, official: base.dependencies.officialAssets.synchronize,
    invoke: (input: unknown) => invokeBinding(stockTokenTradeHistoryCapability, app.ethereum!, input),
    async close() {await app.close(); await base.close();}};
};
