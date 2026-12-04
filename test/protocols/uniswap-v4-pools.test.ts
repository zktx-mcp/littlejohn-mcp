import { describe, it, expect, vi } from "vitest";
import { createCapabilityHarness, invokeBinding } from "../core/capability-harness.js";
import { createExchangeFixture } from "../review/fixture.js";
import { createUniswapV4PoolsApplication } from "../../src/protocols/uniswap-v4/application.js";
import { uniswapV4PoolsCapability, uniswapV4PoolsDataSchema } from "../../src/protocols/uniswap-v4/pools.js";

describe("Uniswap V4 pool selection", () => {
  it("binds the offline Ethereum catalog to its pinned deployment, including an empty selection", async () => {
    const fixture = createExchangeFixture();
    const chainId = "eip155:1";
    const reference = "https://github.com/Uniswap/contracts/blob/f56eb0c6016361101d103ffd2754498c9893d107/deployments/json/1.json";
    const scope = createCapabilityHarness(undefined, chainId);
    const synchronize = vi.fn(() => { throw new Error("Offline listing reached the official catalog"); });
    try {
      const binding = createUniswapV4PoolsApplication({
        officialAssets: {...fixture.deps.officialAssets, synchronize},
        officialAssetObservationAuthority: fixture.deps.officialAssetObservationAuthority,
        invocationAuthority: scope.invocationAuthority, invocationPorts: scope.ports,
      });
      for (const selector of [{native: true}, {tokenAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"}]) {
        const result = await invokeBinding(uniswapV4PoolsCapability, binding, {chainId, ...selector});
        if (!result.ok) throw new Error(JSON.stringify(result));
        expect(result.data).toMatchObject({chainId, coverage: "product_selected", deploymentSource: reference});
        expect(result.data.candidates.map(p => p.poolId)).toEqual("native" in selector
          ? ["0x21c67e77068de97969ba93d4aab21826d33ca12bb9f565d8496e8fda8a82ca27"] : []);
        expect(result.evidence.sources.map(s => s.sourceClass)).toEqual(["validated_input"]);
        expect(uniswapV4PoolsDataSchema.safeParse({...result.data, deploymentSource: reference.replace("/1.json", "/4663.json")}).success).toBe(false);
      }
      expect(synchronize).not.toHaveBeenCalled();
    } finally { await fixture.close(); }
  });

  it("returns only current official members from the fixed candidate catalog without a quote or Wallet request", async () => {
    const fixture = createExchangeFixture();
    try {
      const request = fixture.input.request;
      if (!("stockTokenAddress" in request)) throw new Error("Robinhood exchange fixture required.");
      const binding = createUniswapV4PoolsApplication({ officialAssets: fixture.deps.officialAssets,
        officialAssetObservationAuthority: fixture.deps.officialAssetObservationAuthority,
        invocationAuthority: fixture.deps.invocationAuthority, invocationPorts: fixture.invocationPorts });
      const selected = await invokeBinding(uniswapV4PoolsCapability, binding, { tokenAddress: request.stockTokenAddress });
      expect(selected).toMatchObject({ ok: true, data: { assetStatus: "active", candidates: [{ poolId: request.poolId }] } });
      if (!selected.ok) throw new Error(JSON.stringify(selected));
      expect(selected.data).not.toHaveProperty("deploymentSource");
      const native = await invokeBinding(uniswapV4PoolsCapability, binding, {native: true});
      if (!native.ok) throw new Error(JSON.stringify(native));
      expect(native.data.candidates).toEqual([]);
      expect(native.data).not.toHaveProperty("deploymentSource");
      fixture.setListingStatus("inactive");
      expect(await invokeBinding(uniswapV4PoolsCapability, binding, {tokenAddress: request.stockTokenAddress}))
        .toMatchObject({ok: true, data: {assetStatus: "inactive", candidates: []},
          evidence: {conclusions: [{id: "pool_candidates_observed", reason: "observed", freshness: {ruleId: "official_asset_snapshot_current"}}]}});
      const absent = await invokeBinding(uniswapV4PoolsCapability, binding, { tokenAddress: `0x${"ab".repeat(20)}` });
      expect(absent).toMatchObject({ ok: true, data: { assetStatus: null, candidates: [] } });
      expect(fixture.readsCall).not.toHaveBeenCalled();
      expect(fixture.estimate).not.toHaveBeenCalled();
    } finally { await fixture.close(); }
  });
});
