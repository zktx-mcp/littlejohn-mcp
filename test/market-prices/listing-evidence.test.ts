import {describe, expect, it} from "vitest";
import {CapabilityBindingRegistry, CapabilityRegistry, createCapabilityInvocationAuthority, getCapabilityDefinitionSnapshot,
  ObservationAuthorityRegistry, parseCapabilitySuccess} from "../../src/core/index.js";
import {createMarketPriceApplication} from "../../src/market-prices/application.js";
import {marketAssetsCapability} from "../../src/market-prices/contracts.js";
import {createUniswapV4PoolsApplication} from "../../src/protocols/uniswap-v4/application.js";
import {uniswapV4PoolsCapability} from "../../src/protocols/uniswap-v4/pools.js";
import {createPriceFixture, stock} from "./fixture.js";

const robinhood = "eip155:4663";
const ethereum = "eip155:1";
const absent = "0x" + "ff".repeat(20);
const cases = [
  {chainId: robinhood, tool: "assets", selector: {}, conclusion: "official_asset_catalog_observed"},
  {chainId: ethereum, tool: "assets", selector: {}, conclusion: "market_request_scoped"},
  {chainId: robinhood, tool: "pools", selector: {tokenAddress: stock}, conclusion: "pool_candidates_observed", hasCandidates: true},
  {chainId: robinhood, tool: "pools", selector: {tokenAddress: absent}, conclusion: "pool_candidates_observed", hasCandidates: false},
  {chainId: robinhood, tool: "pools", selector: {native: true}, conclusion: "market_request_scoped", hasCandidates: false},
  {chainId: ethereum, tool: "pools", selector: {native: true}, conclusion: "market_request_scoped", hasCandidates: true},
  {chainId: ethereum, tool: "pools", selector: {tokenAddress: stock}, conclusion: "market_request_scoped", hasCandidates: false},
] as const;

describe("listing evidence by admitted result", () => {
  it.each(cases)("replays $tool on $chainId with $selector as $conclusion", async testCase => {
    const {chainId, tool, selector, conclusion} = testCase;
    const fixture = createPriceFixture();
    const ethScope = {invocationAuthority: createCapabilityInvocationAuthority(fixture.clock, ethereum),
      invocationPorts: {observations: new ObservationAuthorityRegistry(fixture.clock, [])}};
    const markets = createMarketPriceApplication({...fixture.dependencies, ethereumNetwork: ethScope});
    try {
      const pools = createUniswapV4PoolsApplication({...fixture.dependencies, ...(chainId === ethereum ? ethScope : {})});
      const assets = chainId === ethereum ? markets.ethereum!.tokens : markets.tokens;
      const registry = new CapabilityBindingRegistry(new CapabilityRegistry([marketAssetsCapability, uniswapV4PoolsCapability]), [assets, pools]);
      const definition = tool === "assets" ? marketAssetsCapability : uniswapV4PoolsCapability;
      const input = {chainId, ...selector};
      const result = await registry.invoke(definition, input, {signal: new AbortController().signal});
      if (!result.ok) throw new Error(JSON.stringify(result));
      if ("hasCandidates" in testCase) {
        if (!("candidates" in result.data)) throw new Error("Expected a pool listing");
        expect(result.data.candidates.length > 0).toBe(testCase.hasCandidates);
      }
      const official = conclusion !== "market_request_scoped";
      const officialId = tool === "assets" ? "official_asset_catalog_observed" : "pool_candidates_observed";
      const purpose = tool === "assets" ? "official_catalog" : "official_membership";
      expect(getCapabilityDefinitionSnapshot(definition).conclusionIds).toEqual([officialId, "market_request_scoped"].sort());
      expect(fixture.dependencies.officialAssets.synchronize).toHaveBeenCalledTimes(official ? 1 : 0);
      expect(fixture.fetcher).not.toHaveBeenCalled();
      expect(fixture.calls).toHaveLength(0);
      expect(result.evidence.sources).toMatchObject([official ? {
        sourceClass: "web_api", purpose, owner: "Robinhood", reference: {kind: "public", uri: "https://api.robinhood.com/rhj/assets"},
      } : {sourceClass: "validated_input", purpose: "market_request", reference: {kind: "validated_input"}}]);
      const observationIds = [result.evidence.sources[0]!.observationId];
      const reason = official ? "observed" : "validated_input";
      const ruleId = official ? "official_asset_snapshot_current" : "validated_input_current";
      expect(result.evidence.conclusions).toMatchObject([{id: conclusion, reason, status: "established", observationIds,
        freshness: {ruleId, observationIds}}]);
      expect(result.evidence.coverage).toEqual({status: "complete", established: [conclusion], notApplicable: [], unavailable: []});
      expect(parseCapabilitySuccess(definition, input, result)).toEqual(result);

      const entry = result.evidence.conclusions[0]!;
      const otherId = official ? "market_request_scoped" : officialId;
      for (const change of [{id: otherId}, {reason: official ? "validated_input" : "observed"},
        {freshness: {...entry.freshness, ruleId: official ? "validated_input_current" : "official_asset_snapshot_current"}}]) {
        const changed = {...entry, ...change};
        const evidence = {...result.evidence, conclusions: [changed], coverage: {...result.evidence.coverage, established: [changed.id]}};
        expect(() => parseCapabilitySuccess(definition, input, {...result, evidence})).toThrow();
      }
    } finally { await markets.close(); await fixture.close(); }
  });
});
