import { bindCapability, type CapabilityInvocationAuthority, type InvocationBoundaryPorts, type ObservationAuthority } from "../../core/index.js";
import { isActiveOfficialAsset, findOfficialAssetMember, projectOfficialAssetSnapshotEvidence, type OfficialAssetReadPort } from "../../registry/index.js";
import { officialAssetErrorRegistry } from "../../registry/error-registry.js";
import { uniswapV4PoolCatalog } from "./catalog.js";
import { ethereumV4PoolListing, uniswapV4PoolsCapability, uniswapV4PoolsEvidence, v4MembershipClaim } from "./pools.js";

import {ethereumMainnetId, productChainId} from "../../registry/client.js";

export const createUniswapV4PoolsApplication = (input: Readonly<{
  officialAssets: OfficialAssetReadPort;
  officialAssetObservationAuthority: ObservationAuthority;
  invocationAuthority: CapabilityInvocationAuthority;
  invocationPorts: InvocationBoundaryPorts;
}>) => bindCapability({
  definition: uniswapV4PoolsCapability, errorRegistry: officialAssetErrorRegistry,
  invocationAuthority: input.invocationAuthority, createInvocationPorts: () => input.invocationPorts,
  handler: async (request, context, observations) => {
    const chainId = request.chainId ?? productChainId;
    if (chainId !== context.chainScope) return {status: "failure" as const, code: "invalid_input" as const, issues: []};
    if (chainId === ethereumMainnetId) {
      return {status: "success" as const, data: ethereumV4PoolListing("native" in request ? "native" : request.tokenAddress)};
    }
    if ("native" in request) {
      return {status: "success" as const, data: {chainId, coverage: "product_selected" as const, base: "native" as const, candidates: []}};
    }
    const result = await input.officialAssets.synchronize(context.signal);
    if (result.status === "unavailable") return { status: "failure" as const, code: result.reason, issues: [] };
    const member = findOfficialAssetMember(result.snapshot, request.tokenAddress);
    const assetStatus = member?.status ?? null;
    const data = { chainId, stockTokenAddress: request.tokenAddress,
      snapshot: projectOfficialAssetSnapshotEvidence(result.snapshot), assetStatus,
      candidates: isActiveOfficialAsset(member) ? uniswapV4PoolCatalog.filter((pool) => pool.stockTokenAddress === request.tokenAddress) : [],
    };
    const target = observations.bind(uniswapV4PoolsEvidence.target);
    observations.record(target.slot, { source: input.officialAssetObservationAuthority, claims: [{ role: target.roles.value,
      value: v4MembershipClaim(data) }] });
    return { status: "success" as const, data };
  },
});
