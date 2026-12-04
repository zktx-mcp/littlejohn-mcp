import type { CanonicalClock, ObservationAuthority } from "../../core/index.js";
import type { OfficialAssetChainReadPort, PinnedEvmReadPort } from "../../chain/index.js";
import type { TransactionChainReadPort } from "../../chain/transaction-reads.js";
import type { OfficialAssetReadPort } from "../../registry/index.js";
import type { UniswapV4Evm } from "./evm.js";
import { productChainId } from "../../registry/client.js";
import { uniswapV4ContractAddresses } from "./deployment.js";
import type { ExchangeDeployment } from "../../review/preparation.js";
import { readRobinhoodSwap } from "./robinhood-swap.js";
import { readRobinhoodFeeReplacement } from "./robinhood-fee-replacement.js";

export interface RobinhoodExchangeDependencies {
  readonly clock: CanonicalClock;
  readonly reads: PinnedEvmReadPort;
  readonly transactions: TransactionChainReadPort;
  readonly officialAssets: OfficialAssetReadPort;
  readonly officialAssetReads: OfficialAssetChainReadPort;
  readonly officialAssetObservationAuthority: ObservationAuthority;
  readonly evm: UniswapV4Evm;
}

export function createRobinhoodExchangeDeployment(dependencies: RobinhoodExchangeDependencies): ExchangeDeployment {
  const { evm } = dependencies;
  return {
    chainId: productChainId,
    poolManager: uniswapV4ContractAddresses.poolManager,
    permit2: uniswapV4ContractAddresses.permit2,
    router: uniswapV4ContractAddresses.router,
    allowances: evm,
    decode(request, sender) { return { conditions: evm.decodeCall(request, sender) }; },
    actions: {
      swap: context => readRobinhoodSwap(dependencies, context),
      replace_fees: context => readRobinhoodFeeReplacement(dependencies, context),
    },
  };
}
