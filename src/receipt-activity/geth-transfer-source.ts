import { assertActiveChainInvocationContext } from "../chain/invocation-lifecycle.js";
import { createFlatCallTraceReader } from "../chain/rpc.js";
import { ethereumMainnetId } from "../registry/client.js";
import type { ChainOwnerBootstrapPort } from "../runtime/application-context.js";
import { readConfiguredRpcEndpoint } from "../runtime/configuration.js";
import { ReceiptActivityError } from "./errors.js";
import { admitFlatCallTrace } from "./flat-call-trace.js";
import type { NativeTransferSource } from "./inspection.js";

export function createGethNativeTransferSource(
  chain: {
    readonly configuration: ChainOwnerBootstrapPort["configuration"];
    readonly sourceAuthority: Pick<ChainOwnerBootstrapPort["sourceAuthority"], "observationAuthority">;
  },
  fetchImplementation?: typeof fetch,
): NativeTransferSource {
  if (chain.configuration.chain.chainId !== ethereumMainnetId) {
    throw new TypeError("The Ethereum transfer source requires an Ethereum Mainnet endpoint.");
  }
  const endpoint = readConfiguredRpcEndpoint(chain.configuration.endpoint);
  const readTrace = createFlatCallTraceReader({
    url: endpoint.exactUri,
    ...(fetchImplementation && { fetch: fetchImplementation }),
  });
  return {
    observationAuthority: chain.sourceAuthority.observationAuthority,
    async readTransfers(context, included) {
      assertActiveChainInvocationContext(context);
      if (included.block.chainId !== ethereumMainnetId || included.transaction.chainScope !== ethereumMainnetId) {
        throw new ReceiptActivityError("source_inconsistent");
      }
      const result = await readTrace(included.transaction.transactionHash, context.signal);
      return admitFlatCallTrace(result, included);
    },
  };
}
