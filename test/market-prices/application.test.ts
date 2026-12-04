import {createPoolPriceReadPort} from "../../src/protocols/runtime.js";
import {parseEvmAddress, parseEvmChainId} from "../../src/evm/identities.js";
import type {PinnedEvmReadPort} from "../../src/chain/index.js";
import {createMarketPriceApplication} from "../../src/market-prices/application.js";
import {CapabilityBindingRegistry, CapabilityRegistry, createCapabilityInvocationAuthority, parseHash32, parseHexBytes, parseUnsignedDecimal} from "../../src/core/index.js";
import { describe, expect, it, vi } from "vitest";
import { parseCapabilitySuccess,
  createObservationAuthority, sourceReferenceSchema, ObservationAuthorityRegistry } from "../../src/core/index.js";
import { createEvidenceReplayLayout, createEvidenceReplayBinder, replayPublicEvidence } from "../../src/core/client.js";
import {selectedPoolObservation} from "../../src/market-prices/capability-evidence.js";
import {poolPricesDataSchema} from "../../src/market-prices/result.js";
import { poolPricesCapability, marketAssetsCapability, poolPricesEvidence } from "../../src/market-prices/contracts.js";
import { tokenUnitPoolPrice } from "../../src/market-prices/numeric.js";
import { candidateRow, createPriceFixture, member, stock, v3Pool, v4Pool, dynamicPool, block, toFunctionSelector } from "./fixture.js";
import { marketPriceLabels, poolPriceFeeText, poolPricesHumanSummary } from "../../src/interfaces/market-price-presentation.js";

describe("Stock Token price execution", () => {
  it.each(["inactive", "unspecified"] as const)("keeps the %s member in the catalog but blocks its price before discovery", async status => {
    const fixture = createPriceFixture({members: [{...member, status}]});
    try {
      const signal = new AbortController().signal;
      expect(await fixture.bindings.invoke(marketAssetsCapability, {}, {signal})).toMatchObject({
        ok: true, data: {members: [{contractAddress: stock, status}]},
      });
      expect(await fixture.bindings.invoke(poolPricesCapability, {symbol: "AAPL"}, {signal})).toMatchObject({
        ok: true, data: {status: "selection_unavailable", reason: "official_asset_not_active", candidates: [{status}]},
      });
      expect(fixture.fetcher).not.toHaveBeenCalled();
    } finally {await fixture.close();}
  });

  it("keeps offline Ethereum market selection separate from Robinhood sources", async () => {
    const fixture = createPriceFixture();
    const chainId = "eip155:1";
    const call = {signal: new AbortController().signal};
    const application = createMarketPriceApplication({...fixture.dependencies, ethereumNetwork: {
      invocationAuthority: createCapabilityInvocationAuthority(fixture.clock, chainId),
      invocationPorts: {observations: new ObservationAuthorityRegistry(fixture.clock, [])},
    }});
    try {
      const registry = new CapabilityBindingRegistry(new CapabilityRegistry([marketAssetsCapability, poolPricesCapability]),
        [application.ethereum!.tokens, application.ethereum!.prices]);
      const catalog = await registry.invoke(marketAssetsCapability, {chainId}, call);
      if (!catalog.ok || !("assets" in catalog.data)) throw new Error("Missing Ethereum catalog");
      expect(catalog.meta.chainId).toBe(chainId);
      expect(catalog.data.assets).toEqual([
        {role: "base", symbol: "ETH", asset: {kind: "native", chainId}},
        {role: "quote", symbol: "USDC", asset: {kind: "erc20", chainId, address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"}},
      ]);
      expect(catalog.evidence.sources.map(s => s.sourceClass)).toEqual(["validated_input"]);
      expect(() => parseCapabilitySuccess(marketAssetsCapability, {chainId}, {...catalog, meta: {...catalog.meta, chainId: "eip155:4663"}})).toThrow();
      expect(await registry.invoke(poolPricesCapability, {chainId, symbol: "ETH"}, call)).toMatchObject({ok: false, error: {code: "chain_response_unavailable"}});
      for (const selector of [{symbol: "WETH"}, {tokenAddress: stock}]) {
        expect(await registry.invoke(poolPricesCapability, {chainId, ...selector}, call)).toMatchObject({ok: true, data: {chainId, status: "market_unavailable"}});
      }
      expect(await fixture.bindings.invoke(poolPricesCapability, {symbol: "ETH"}, call)).toMatchObject({ok: true, meta: {chainId: "eip155:4663"}, data: {status: "market_unavailable"}});
      expect(fixture.dependencies.officialAssets.synchronize).not.toHaveBeenCalled();
      expect(fixture.fetcher).not.toHaveBeenCalled();
      expect(fixture.codeReads).not.toHaveBeenCalled();
    } finally { await application.close(); await fixture.close(); }
  });

  it("reads the Ethereum pool through its own deployment and returns USDC per native ETH", async () => {
    const fixture = createPriceFixture();
    const chainId = parseEvmChainId("eip155:1");
    const anchor = {...block, chainId};
    const pool = "0x21c67e77068de97969ba93d4aab21826d33ca12bb9f565d8496e8fda8a82ca27";
    const manager = "0x000000000004444c5dc75cb358380d2e3de08a90";
    const positions = "0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e";
    const view = "0x7ffe42c4a5deea5b0fec41c94c136cf115597227";
    const usdc = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
    // Independent code identities observed at Ethereum block 26498499. The call responses below are synthetic.
    const identities = new Map<string, readonly [string,string]>([
      [manager, ["24009","0x785f1014552b7ce7d5fb7d0c970ca60edee94fd00425d7ca21609acac7ce1293"]],
      [positions, ["23877","0x77e36c08b19959a30dde46dec9abe6208e371ff2f56884a56fe1e1a53615528b"]],
      [view, ["3531","0xd7947778589cf4aac9a092a4451292a2056380941635ab7006d3c691d8dfd878"]],
    ]);
    const words = (...values: bigint[]) => parseHexBytes("0x" + values.map(n => n.toString(16).padStart(64,"0")).join(""));
    const authority = createObservationAuthority({clock: fixture.clock, sourceClass: "chain_rpc", owner: "Ethereum fixture",
      reference: sourceReferenceSchema.parse({kind: "public", sourceId: "ethereum-price-fixture", uri: "https://ethereum.example/"})});
    const reads: PinnedEvmReadPort = {
      ...fixture.dependencies.protocolReads, observationAuthority: authority,
      async readRuntimeCode(_context, pinned, address) {
        expect(pinned.anchor).toEqual(anchor);
        const code = identities.get(address);
        if (!code) throw new Error("Unknown deployment");
        return {bytecode: parseHexBytes("0x00"), identity: {byteLength: parseUnsignedDecimal(code[0]), codeHash: parseHash32(code[1])}};
      },
      async readTokenDecimals(_context, pinned, address) {
        expect(pinned.anchor).toEqual(anchor); expect(address).toBe(usdc);
        return {status: "observed", value: parseUnsignedDecimal("6")};
      },
      async call(_context, pinned, request) {
        expect(pinned.anchor).toEqual(anchor);
        const pairKey = "0x86b6be7d" + pool.slice(2,52).padEnd(64,"0");
        if ((request.to === positions || request.to === view) && request.data === "0xdc4c90d3") return {status: "observed", value: words(BigInt(manager))};
        if (request.to === positions && request.data === pairKey) return {status: "observed", value: words(0n,BigInt(usdc),500n,10n,0n)};
        if (request.to === view && request.data === "0xc815641c" + pool.slice(2)) return {status: "observed", value: words(1n<<96n,0n,1n+(2n<<12n),500n)};
        throw new Error("Unexpected Ethereum pool read");
      },
    };
    const application = createMarketPriceApplication({...fixture.dependencies, ethereumNetwork: {
      invocationAuthority: createCapabilityInvocationAuthority(fixture.clock, chainId),
      invocationPorts: {observations: new ObservationAuthorityRegistry(fixture.clock,[authority])},
      reads: {currentBlockReads: {resolveCurrentBlock: async () => ({anchor})}, protocolReads: reads, poolReads: createPoolPriceReadPort(reads)},
    }});
    try {
      const registry = new CapabilityBindingRegistry(new CapabilityRegistry([poolPricesCapability]), [application.ethereum!.prices]);
      const input = {chainId, symbol: "ETH"};
      const result = await registry.invoke(poolPricesCapability,input,{signal: new AbortController().signal});
      if (!result.ok || result.data.status !== "available") throw new Error(JSON.stringify(result));
      expect(result.meta.chainId).toBe(chainId);
      expect(result.data).toMatchObject({baseAsset: {kind: "native", chainId}, quoteAsset: {kind: "erc20", chainId, address: parseEvmAddress(usdc)},
        pools: [{state: {chainId, poolId: pool, protocolFee0To1Millionths: "1", protocolFee1To0Millionths: "2"},
          price: {numerator: "1000000000000", denominator: "1"}}]});
      expect(result.evidence.sources.filter(source => source.sourceClass === "chain_rpc").map(source => source.owner)).toEqual(["Ethereum fixture"]);
      expect(() => parseCapabilitySuccess(poolPricesCapability, {symbol: "ETH"}, result)).toThrow();
      expect(fixture.fetcher).not.toHaveBeenCalled();
    } finally { await application.close(); await fixture.close(); }
  });

  it("keeps missing and conflicting USDC units distinct at the same block", async () => {
    const fixture = createPriceFixture();
    const chainId = parseEvmChainId("eip155:1");
    const anchor = {...block, chainId};
    const rpc = createObservationAuthority({clock: fixture.clock, sourceClass: "chain_rpc", owner: "Ethereum fixture",
      reference: sourceReferenceSchema.parse({kind: "public", sourceId: "unit-fixture", uri: "https://ethereum.example/"})});
    const readTokenDecimals = vi.fn<PinnedEvmReadPort["readTokenDecimals"]>()
      .mockResolvedValueOnce({status: "reverted"})
      .mockResolvedValueOnce({status: "observed", value: parseUnsignedDecimal("18")});
    const createSession = vi.fn(() => { throw new Error("Unit failure must precede pool reads"); });
    const application = createMarketPriceApplication({...fixture.dependencies, ethereumNetwork: {
      invocationAuthority: createCapabilityInvocationAuthority(fixture.clock, chainId),
      invocationPorts: {observations: new ObservationAuthorityRegistry(fixture.clock, [rpc])},
      reads: {currentBlockReads: {resolveCurrentBlock: async () => ({anchor})},
        protocolReads: {...fixture.dependencies.protocolReads, observationAuthority: rpc, readTokenDecimals},
        poolReads: {observationAuthority: rpc, createSession}},
    }});
    try {
      const registry = new CapabilityBindingRegistry(new CapabilityRegistry([poolPricesCapability]), [application.ethereum!.prices]);
      const input = {native: true, chainId};
      const call = {signal: new AbortController().signal};
      const missing = await registry.invoke(poolPricesCapability, input, call);
      const conflict = await registry.invoke(poolPricesCapability, input, call);
      if (!missing.ok || !conflict.ok) throw new Error("Expected two admitted price outcomes");
      expect(missing.data).toMatchObject({status: "asset_unavailable", reason: "token_decimals_unavailable", block: anchor});
      expect(missing.data).not.toHaveProperty("observedQuoteDecimals");
      expect(conflict.data).toMatchObject({status: "asset_unavailable", reason: "token_decimals_inconsistent", block: anchor,
        expectedQuoteDecimals: 6, observedQuoteDecimals: 18});
      expect(missing.evidence.conclusions.find(c => c.id === "selected_market_price")?.reason).toBe("source_failed");
      expect(conflict.evidence.conclusions.find(c => c.id === "selected_market_price")?.reason).toBe("source_inconsistent");
      if (conflict.data.status !== "asset_unavailable" || conflict.data.reason !== "token_decimals_inconsistent") {
        throw new Error("Expected a recorded unit conflict");
      }
      expect(selectedPoolObservation(conflict.data)).toEqual({
        block: anchor, baseAsset: {kind: "native", chainId},
        quoteAsset: {kind: "erc20", chainId, address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"},
        quoteDecimals: 18,
      });
      expect(createSession).not.toHaveBeenCalled();
      expect(poolPricesHumanSummary(missing.data)).toContain(`USDC decimals could not be read at block ${anchor.blockNumber}.`);
      expect(poolPricesHumanSummary(missing.data)).not.toContain("registry expects");
      expect(poolPricesHumanSummary(conflict.data)).toMatch(/expects 6 decimals.*returned 18/);
      for (const fields of [{expectedQuoteDecimals: 7}, {observedQuoteDecimals: 6}, {observedQuoteDecimals: 256}]) {
        expect(poolPricesDataSchema.safeParse({...conflict.data, ...fields}).success).toBe(false);
      }
      // Another admissible conflicting value must still disagree with the retained RPC evidence.
      const differentObservation = {...conflict.data, observedQuoteDecimals: 17};
      expect(poolPricesDataSchema.safeParse(differentObservation).success).toBe(true);
      expect(() => parseCapabilitySuccess(poolPricesCapability, input, {...conflict, data: differentObservation})).toThrow();
    } finally { await application.close(); await fixture.close(); }
  });

  it.each(["stock_factory_unavailable", "token_decimals_unavailable"] as const)(
    "retains the Robinhood failure description for %s", async reason => {
      const fixture = createPriceFixture();
      const {dependencies} = fixture;
      const application = createMarketPriceApplication({...dependencies,
        officialAssetReads: reason === "stock_factory_unavailable" ? {...dependencies.officialAssetReads,
          verifyAtBlock: async member => ({status: "unavailable", member, reason: "factory_identity_mismatch"}),
        } : dependencies.officialAssetReads,
        protocolReads: {...dependencies.protocolReads, readTokenDecimals: async () => ({status: "reverted"})},
      });
      try {
        const registry = new CapabilityBindingRegistry(new CapabilityRegistry([poolPricesCapability]), [application.prices]);
        const result = await registry.invoke(poolPricesCapability, {symbol: "AAPL"}, {signal: new AbortController().signal});
        if (!result.ok) throw new Error(JSON.stringify(result));
        expect(result.data).toMatchObject({status: "asset_unavailable", reason, member, block});
        const message = reason === "stock_factory_unavailable"
          ? "The official token's on-chain identity could not be verified." : "Token unit information is unavailable.";
        expect(poolPricesHumanSummary(result.data)).toBe(["Pool prices", "eip155:4663", message].join("\n"));
      } finally { await application.close(); await fixture.close(); }
    },
  );

  it("binds each API fact to its own registered owner and rejects source substitution", async () => {
    const fixture = createPriceFixture();
    try {
      const result = await fixture.bindings.invoke(poolPricesCapability, { symbol: "AAPL" }, { signal: new AbortController().signal });
      if (!result.ok) throw new Error(JSON.stringify(result));
      const evidence = poolPricesEvidence;
      const layout = createEvidenceReplayLayout(evidence.definition, evidence.observationTargets({symbol: "AAPL"}));
      const declaration = evidence.declaration({ symbol: "AAPL" }, result.data, createEvidenceReplayBinder(evidence.definition, layout));
      const input = { definition: evidence.definition, layout, ...declaration,
        sources: result.evidence.sources, evaluatedAt: result.meta.evaluatedAt };
      expect(replayPublicEvidence(input).coverage).toEqual(result.evidence.coverage);
      expect(() => replayPublicEvidence({ ...input, observationExpectations: declaration.observationExpectations.map((item) =>
        item.source?.owner === "Robinhood" ? { ...item, source: { ...item.source, owner: "DEX Screener" } } : item) })).toThrow("definition-owned identity");
      expect(() => replayPublicEvidence({ ...input, observationExpectations: declaration.observationExpectations.map((item) =>
        item.source?.owner === "DEX Screener" ? { slot: item.slot, claims: item.claims } : item) })).toThrow("exact definition-owned source");
      const foreign = createObservationAuthority({ clock: fixture.clock, sourceClass: "web_api", owner: "Other provider",
        reference: sourceReferenceSchema.parse({ kind: "public", sourceId: "foreign-provider", uri: "https://other.example/" }) });
      expect(fixture.ports.observations.owns("web_api", foreign)).toBe(false);
      expect(() => fixture.ports.observations.get("web_api")).toThrow("ambiguous");
      const changedReference = createObservationAuthority({ clock: fixture.clock, sourceClass: "web_api", owner: "Robinhood",
        reference: sourceReferenceSchema.parse({ kind: "public", sourceId: "robinhood-official-assets", uri: "https://other.example/" }) });
      expect(() => new ObservationAuthorityRegistry(fixture.clock, [fixture.officialAuthority, changedReference])).toThrow("Duplicate");
    } finally { await fixture.close(); }
  });
  it("checks the full V4 hash before asking for the price state", async () => {
    const fixture = createPriceFixture({ rows: [candidateRow("v4", v4Pool.slice(0, -2) + "00")] });
    try {
      const result = await fixture.bindings.invoke(poolPricesCapability, { symbol: "AAPL" }, { signal: new AbortController().signal });
      if (!result.ok || result.data.status !== "available") throw new Error(JSON.stringify(result));
      expect(result.data.pools).toMatchObject([{ status: "invalid", reason: "pool_identity_mismatch" }]);
      expect(fixture.calls.some((call) => call.data.startsWith(toFunctionSelector("getSlot0(bytes32)")))).toBe(false);
    } finally { await fixture.close(); }
  });

  it("uses observed dynamic fees and labels both protocol directions", async () => {
    const fixture = createPriceFixture({ dynamic: true, rows: [candidateRow("v4", dynamicPool)] });
    try {
      const result = await fixture.bindings.invoke(poolPricesCapability, { symbol: "AAPL" }, { signal: new AbortController().signal });
      if (!result.ok || result.data.status !== "available") throw new Error(JSON.stringify(result));
      const row = result.data.pools[0]!;
      expect(row).toMatchObject({ status: "verified", state: { dynamicFee: true, lpFeeMillionths: "1500", protocolFee0To1Millionths: "500", protocolFee1To0Millionths: "250" } });
      expect(poolPriceFeeText(row, marketPriceLabels(result.data))).toBe("Observed LP fee: 0.15% (dynamic); protocol fee Stock Token→USDG: 0.025%; USDG→Stock Token: 0.05%");
      expect(poolPriceFeeText(row, marketPriceLabels(result.data))).not.toContain("8388608");
    } finally { await fixture.close(); }
  });
  it("reads the three native versions at one block and ignores provider prices", async () => {
    const fixture = createPriceFixture();
    try {
      const result = await fixture.bindings.invoke(poolPricesCapability, { symbol: "aapl" }, { signal: new AbortController().signal });
      expect(result.ok).toBe(true);
      if (!result.ok || result.data.status !== "available") throw new Error(JSON.stringify(result));
      expect(result.data.pools.map((pool) => pool.status)).toEqual(["verified", "verified", "verified"]);
      for (const pool of result.data.pools) {
        if (pool.status !== "verified") throw new Error("Missing price.");
        // 10^6 quote raw units and 10^18 stock raw units represent one token each.
        expect(pool.price).toEqual({ numerator: "1", denominator: "1" });
      }
      expect(result.data.block).toEqual(block);
      expect(fixture.calls.every((call) => call.block === block)).toBe(true);
      expect(new Set(fixture.codeReads.mock.calls.map((call) => call[2])).size).toBe(fixture.codeReads.mock.calls.length);
      expect(fixture.fetcher).toHaveBeenCalledTimes(1);
      expect(result.evidence.sources.filter((source) => source.sourceClass === "web_api").map((source) => source.owner).sort()).toEqual(["DEX Screener", "Robinhood"]);
      expect(result.evidence.conclusions.find((item) => item.freshness.ruleId === "pool_candidate_source_observed")?.freshness.status).toBe("unknown");
      expect(parseCapabilitySuccess(poolPricesCapability, { symbol: "AAPL" }, result)).toEqual(result);
      const altered = structuredClone(result);
      const row = altered.data.status === "available" ? altered.data.pools[0] : undefined;
      if (row?.status !== "verified") throw new Error("Missing mutable test row.");
      row.price.numerator = "2";
      expect(() => parseCapabilitySuccess(poolPricesCapability, { symbol: "AAPL" }, altered)).toThrow();
    } finally { await fixture.close(); }
  });

  it("deduplicates returned IDs and preserves unsupported and unavailable candidates", async () => {
    const fixture = createPriceFixture({ rows: [candidateRow(), candidateRow(), candidateRow("v3", v3Pool),
      { ...candidateRow("v4", "0x0000000000000000000000000000000000000022"), dexId: "sheriff" }],
      intercept: (_address, selector) => selector === toFunctionSelector("poolKeys(bytes25)") ? "empty_key" : undefined });
    try {
      const result = await fixture.bindings.invoke(poolPricesCapability, { tokenAddress: stock }, { signal: new AbortController().signal });
      if (!result.ok || result.data.status !== "available") throw new Error(JSON.stringify(result));
      expect(result.data.pools.map((pool) => pool.status)).toEqual(["unavailable", "verified", "unsupported"]);
      const rows = poolPricesHumanSummary(result.data).split("\n").filter(line => line.startsWith("Price basis:"));
      expect(rows).toEqual(["Price basis: Uniswap pool state on Robinhood Chain at block 100"]);
      expect(result.data.pools[0]).toMatchObject({ reason: "pool_metadata_unavailable" });
      expect(fixture.calls.filter((call) => call.data.startsWith(toFunctionSelector("poolKeys(bytes25)")))).toHaveLength(1);
      expect(fixture.calls.some((call) => call.address.endsWith("0022"))).toBe(false);
      expect(result.evidence.coverage.status).toBe("partial");
    } finally { await fixture.close(); }
  });

  it.each(["wrong_factory", "bad_bytes"] as const)("isolates a V3 %s from an independently valid V4 price", async (change) => {
    const fixture = createPriceFixture({ rows: [candidateRow("v3", v3Pool), candidateRow()],
      intercept: (address, selector) => address === v3Pool && selector === toFunctionSelector("factory()") ? change : undefined });
    try {
      const result = await fixture.bindings.invoke(poolPricesCapability, { symbol: "AAPL" }, { signal: new AbortController().signal });
      if (!result.ok || result.data.status !== "available") throw new Error(JSON.stringify(result));
      expect(result.data.pools.map((pool) => pool.status)).toEqual(["invalid", "verified"]);
      expect(result.data.pools[0]).toMatchObject({ reason: change === "wrong_factory" ? "pool_identity_mismatch" : "pool_response_malformed" });
    } finally { await fixture.close(); }
  });

  it("requires deployment code identity and the PositionManager relationship", async () => {
    for (const options of [{ badCode: true }, { intercept: (_address: string, selector: string) => selector === toFunctionSelector("poolManager()") ? "wrong_manager" as const : undefined }]) {
      const fixture = createPriceFixture({ ...options, rows: [candidateRow()] });
      try {
        const result = await fixture.bindings.invoke(poolPricesCapability, { symbol: "AAPL" }, { signal: new AbortController().signal });
        if (!result.ok || result.data.status !== "available") throw new Error(JSON.stringify(result));
        expect(result.data.pools).toMatchObject([{ status: "invalid", reason: "deployment_identity_mismatch" }]);
        expect(fixture.calls.some((call) => call.data.startsWith(toFunctionSelector("poolKeys(bytes25)")))).toBe(false);
      } finally { await fixture.close(); }
    }
  });

  it("lists official members independently and does not select an ambiguous symbol", async () => {
    const other = { ...member, assetUid: `0x${"8".repeat(64)}` as typeof member.assetUid,
      contractAddress: "0x0000000000000000000000000000000000000044" as typeof stock };
    const fixture = createPriceFixture({ members: [member, other] });
    try {
      const catalog = await fixture.bindings.invoke(marketAssetsCapability, {}, { signal: new AbortController().signal });
      if (!catalog.ok || !("members" in catalog.data)) throw new Error(JSON.stringify(catalog));
      expect(catalog.data.members).toEqual([member, other]);
      const prices = await fixture.bindings.invoke(poolPricesCapability, { symbol: "AAPL" }, { signal: new AbortController().signal });
      if (!prices.ok) throw new Error(JSON.stringify(prices));
      expect(prices.data).toMatchObject({ status: "selection_unavailable", reason: "official_asset_ambiguous", candidates: [member, other] });
      expect(fixture.fetcher).not.toHaveBeenCalled();
      expect(fixture.codeReads).not.toHaveBeenCalled();
    } finally { await fixture.close(); }
  });

  it.each(["caller", "owner"] as const)("settles and drains a blocked source after %s termination", async (who) => {
    let reached!: () => void;
    const started = new Promise<void>((resolve) => { reached = resolve; });
    const fixture = createPriceFixture({ fetch: async (_url, init) => new Promise((_resolve, reject) => {
      reached();
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
    }) });
    const caller = new AbortController();
    try {
      const pending = fixture.bindings.invoke(poolPricesCapability, { symbol: "AAPL" }, { signal: caller.signal });
      await started;
      (who === "caller" ? caller : fixture.owner).abort();
      expect(await pending).toMatchObject({ ok: false, error: { code: who === "caller" ? "request_aborted" : "runtime_state_unavailable" } });
      expect(fixture.calls).toHaveLength(0);
    } finally { await fixture.close(); }
    expect(await fixture.bindings.invoke(poolPricesCapability, { symbol: "AAPL" }, { signal: new AbortController().signal })).toMatchObject({ ok: false, error: { code: "runtime_state_unavailable" } });
    expect(fixture.fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("price numeric contract", () => {
  it("preserves direction, unequal decimals and the admitted extreme without Number arithmetic", () => {
    expect(tokenUnitPoolPrice({ numerator: 2n, denominator: 5n, baseDecimals: 18, quoteDecimals: 6 })).toEqual({ numerator: "400000000000", denominator: "1" });
    expect(tokenUnitPoolPrice({ numerator: 5n, denominator: 2n, baseDecimals: 6, quoteDecimals: 18 })).toEqual({ numerator: "1", denominator: "400000000000" });
    const extreme = tokenUnitPoolPrice({ numerator: 1n, denominator: 1n << 192n, baseDecimals: 0, quoteDecimals: 255 });
    expect(extreme.numerator).toBe("1");
    expect(extreme.denominator).toBe(((1n << 192n) * 10n ** 255n).toString(10));
    expect(extreme.denominator).toHaveLength(313);
    expect(() => tokenUnitPoolPrice({ numerator: 1n, denominator: 0n, baseDecimals: 18, quoteDecimals: 6 })).toThrow();
  });
});
