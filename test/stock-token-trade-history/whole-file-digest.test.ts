import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {gzipSync, gunzipSync} from "node:zlib";
import {expect, it, vi} from "vitest";
import {canonicalJsonStringify, captureCanonicalJson, parseUtcTimestamp} from "../../src/core/index.js";
import {createGitHubStockTokenTradeHistoryTransport} from "../../src/stock-token-trade-history/github-source.js";
import {ethereumHistoryMarket} from "../../src/stock-token-trade-history/result.js";
import {ethereumHistoryRepository, parseStockTokenTradeHistorySourceInput, type StockTokenTradeHistoryProviderTransport} from "../../src/stock-token-trade-history/source-contract.js";
import {createEthereumHistorySource, createStockTokenTradeHistorySource} from "../../src/stock-token-trade-history/source.js";
import {ethereumArchivePublication} from "./ethereum-archive-fixture.js";
import {createStockTokenTradeHistorySourceFixture} from "./source-fixture.js";

const sha = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");

interface RootDirectory {
  publicationSequence: number;
  assets: {assetName: string; sha256: string; bytes: number}[];
  baseCurrencies: Record<string, {assetSha256: string; gzipSha256: string; from: number; until: number}>;
}

function republishState(original: RootDirectory, address: string, previousName: string,
  base: StockTokenTradeHistoryProviderTransport, inconsistent: boolean) {
  const root = structuredClone(original);
  const state = root.baseCurrencies[address]!;
  const asset = root.assets.find(entry => entry.sha256 === state.assetSha256)!;
  const originalName = asset.assetName;
  assert.equal(state.from, 0);
  assert.equal(state.until, asset.bytes);
  assert.equal(state.gzipSha256, state.assetSha256);
  if (inconsistent) {
    asset.sha256 = sha("different physical file");
    asset.assetName = `index-${asset.sha256}.bin`;
    state.assetSha256 = asset.sha256;
    root.assets.sort((a, b) => a.sha256.localeCompare(b.sha256));
  }
  root.publicationSequence++;
  const bytes = gzipSync(canonicalJsonStringify(captureCanonicalJson(root)));
  const name = `root-s${root.publicationSequence}-${sha(bytes)}.json.gz`;
  const roots: string[] = [];
  const served = vi.fn();
  const transport: StockTokenTradeHistoryProviderTransport = {
    async readCatalog(...args) {
      const catalog = await base.readCatalog(...args);
      assert(catalog.status === "read" && catalog.value.assets.some(entry => entry.name === previousName));
      const assets = [...catalog.value.assets, {name, bytes: bytes.length}];
      return {status: "read", value: {...catalog.value, assets, transferredBytes: Buffer.byteLength(JSON.stringify(assets))}};
    },
    async readRoot(requested, limit, signal) {
      roots.push(requested);
      if (requested !== name) return base.readRoot(requested, limit, signal);
      return {status: "read", value: {bytes, identityEncoding: true}};
    },
    async readMember(input, signal) {
      if (input.assetName !== asset.assetName) return base.readMember(input, signal);
      const response = await base.readMember({...input, assetName: originalName}, signal);
      assert(response.status === "read");
      assert.deepEqual(response.value.range, {from: 0, until: asset.bytes, assetBytes: asset.bytes});
      assert.equal(sha(response.value.bytes), state.gzipSha256);
      served();
      return response;
    },
  };
  return {transport, served, roots, name};
}

it.each([false, true])("checks Ethereum's full-file state digest (conflicting claim: %s)", async inconsistent => {
  const fixture = ethereumArchivePublication({singleMarket: true});
  const base = createGitHubStockTokenTradeHistoryTransport({fetch: fixture.fetch, repository: ethereumHistoryRepository});
  const archive = republishState(fixture.rootFile, ethereumHistoryMarket.poolKey.currency0,
    fixture.latestRoot.split("/")[1]!, base, inconsistent);
  const source = createEthereumHistorySource({transport: archive.transport});
  try {
    const result = source.read({block: fixture.block, requestedStart: parseUtcTimestamp("2026-08-31T01:00:11.000Z"),
      requestedEnd: fixture.block.anchor.blockTimestamp, resolution: "15m"}, new AbortController().signal);
    if (inconsistent) await expect(result).rejects.toMatchObject({code: "source_inconsistent"});
    else expect((await result).candles).toEqual([fixture.expectedCandle]);
    expect(archive.served).toHaveBeenCalledOnce();
    expect(archive.roots).toEqual([archive.name]);
  } finally {await source.close();}
});

it.each([false, true])("checks Robinhood's full-file state digest (conflicting claim: %s)", async inconsistent => {
  const fixture = createStockTokenTradeHistorySourceFixture();
  const root = JSON.parse(gunzipSync(fixture.rootBytes).toString("utf8")) as RootDirectory;
  const archive = republishState(root, fixture.baseAddress, fixture.rootName, fixture.transport, inconsistent);
  const source = createStockTokenTradeHistorySource({transport: archive.transport});
  try {
    const requestedEnd = "2026-08-24T07:00:00.000Z";
    const result = await source.read(parseStockTokenTradeHistorySourceInput({baseCurrencyAddress: fixture.baseAddress,
      baseCurrencyDecimals: 18, requestedStart: "2026-08-23T07:00:00.000Z", requestedEnd, resolution: "15m",
      canonicalBlock: {chainId: "eip155:4663", blockNumber: "100", blockHash: "0x" + "e".repeat(64), blockTimestamp: requestedEnd}}));
    if (inconsistent) expect(result).toMatchObject({status: "unavailable", scope: "selected_base", reason: "trade_history_inconsistent"});
    else expect(result.status).toBe("available");
    expect(archive.served).toHaveBeenCalledOnce();
    expect(archive.roots).toEqual([archive.name]);
  } finally {await source.close();}
});
