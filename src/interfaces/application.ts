import {ImmutableReadApplication, extendImmutableReadRoutes} from "./immutable-read-application.js";
import {PresentationWorkBudget} from "./presentation-work.js";
import { PresentationCardApplication } from "./mcp-app/card-application.js";
import { extendCardRoutes } from "./mcp-app/card-controls.js";
import type { PresentationCardStore } from "./mcp-app/card-contract.js";
import type { PresentationSnapshotStore } from "../runtime/presentation-snapshot.js";
import type { CanonicalClock } from "../core/index.js";
import { extendExchangeRoutes } from "./exchange-routes.js";
import { extendSigningRoutes } from "./signing-routes.js";
import { extendReviewPresentationRoutes } from "./review-presentation-routes.js";
import type { SigningApplicationPort } from "../review/signing-application-contracts.js";
import type { ExchangeApplicationPort } from "../review/application-contracts.js";
import type { ReceiptActivityPort } from "../receipt-activity/application-contracts.js";
import type {AdmitReviewDiscard} from "../review/material-port.js";
import type { ReviewPresentationSource } from "../runtime/presentation-snapshot.js";
import type { uniswapV4PoolsCapability } from "../protocols/uniswap-v4/pools.js";
import type { AccountAssetApplicationPort } from "../account-assets/index.js";
import type { CapabilityBinding } from "../core/index.js";
import type { StockTokenTradeHistoryReadCapabilityPort } from "../stock-token-trade-history/index.js";
import type { MarketPriceReadPort } from "../market-prices/ports.js";
import type { uniswapV2QuoteCapability } from "../protocols/uniswap-v2/index.js";
import type {
  ChainReadCapabilityPort,
  RuntimeApplicationContext,
  WalletConnectionReadCapabilityPort,
} from "../runtime/application-context.js";
import type { HttpOwnerApplication } from "../runtime/http-owner.js";
import type { RuntimeSupportManifest } from "../runtime/support-manifest.js";
import {
  extendTokenCatalogQueryRoutes,
  type TokenCatalogConsumerPorts,
  type TokenCatalogInspectionPort,
} from "../token-catalog/index.js";
import type { WalletManagementPort } from "../wallet/contracts.js";
import { extendPublicInterfaceRoutes, createPublicReadBindings } from "./http-routes.js";
import { extendOperationRoutes } from "./operation-routes.js";
import { extendInterfaceSupportManifest } from "./support.js";

export interface InterfaceOwnerApplicationContext
  extends RuntimeApplicationContext, Omit<TokenCatalogConsumerPorts, "accountTokenSelectionStore"> {
  readonly supportManifest: RuntimeSupportManifest;
  readonly cardStore: PresentationCardStore;
  readonly snapshots: PresentationSnapshotStore;
  readonly clock: CanonicalClock;
  readonly exchange: ExchangeApplicationPort;
  readonly signing: SigningApplicationPort;
  readonly activity: ReceiptActivityPort;
  readonly reviewPresentations: ReviewPresentationSource;
  readonly admitReviewDiscard: AdmitReviewDiscard;
  readonly ethereumPools?: CapabilityBinding<typeof uniswapV4PoolsCapability>;
  readonly uniswapV4Pools: CapabilityBinding<typeof uniswapV4PoolsCapability>;
  readonly walletConnection: WalletConnectionReadCapabilityPort;
  readonly walletOperations: WalletManagementPort;
  readonly chainReads: ChainReadCapabilityPort;
  readonly uniswapV2Quote: CapabilityBinding<typeof uniswapV2QuoteCapability>;
  readonly tokenInspection: TokenCatalogInspectionPort;
  readonly accountAssets: AccountAssetApplicationPort;
  readonly tradeHistory: StockTokenTradeHistoryReadCapabilityPort;
  readonly prices: MarketPriceReadPort;
}

export interface InterfaceOwnerApplication extends HttpOwnerApplication {
  readonly supportManifest: RuntimeSupportManifest;
}

export type InterfaceOwnerApplicationFactory = (
  context: InterfaceOwnerApplicationContext,
) => Promise<InterfaceOwnerApplication> | InterfaceOwnerApplication;

export const createInterfaceOwnerApplicationFactory = (): InterfaceOwnerApplicationFactory =>
  async (context): Promise<InterfaceOwnerApplication> => {
    const supportManifest = extendInterfaceSupportManifest(context.supportManifest);
    const readBindings = createPublicReadBindings({
      chainReads: context.chainReads,
      walletConnection: context.walletConnection,
      tokenInspection: context.tokenInspection,
      uniswapV2Quote: context.uniswapV2Quote,
      ...(context.ethereumPools && {ethereumPools: context.ethereumPools}),
      uniswapV4Pools: context.uniswapV4Pools,
      tradeHistory: context.tradeHistory,
      prices: context.prices,
    });
    const publicRoutes = extendPublicInterfaceRoutes({ routes: context.routes, bindings: readBindings, supportManifest });
    const tokenRoutes = extendTokenCatalogQueryRoutes({
      routes: publicRoutes,
      inspection: context.tokenInspection, readBindings,
      queries: context.tokenCatalogQueries,
    });
    const work = new PresentationWorkBudget();
    const reads = new ImmutableReadApplication({signal: context.signal, work, snapshots: context.snapshots,
      bindings: readBindings, accountAssets: context.accountAssets, token: context.tokenCatalogQueries, activity: context.activity});
    const readRegistration = context.startupResources.register(reads);
    const cards = new PresentationCardApplication({
      work, ownerSignal: context.signal,
      clock: context.clock, store: context.cardStore, snapshots: context.snapshots,
      reviews: context.reviewPresentations, admitReviewDiscard: context.admitReviewDiscard, domains: {
        wallet: context.walletOperations, token: context.tokenCatalogManagement,
        signing: context.signing, exchange: context.exchange,
      },
      readExecution: {execute: (input, signal) => reads.executeCard(input, signal)},
    });
    const registration = context.startupResources.register(cards);

    const operationRoutes = extendOperationRoutes({
      routes: tokenRoutes,
      wallet: context.walletOperations,
      token: context.tokenCatalogManagement,
      cards,
    });
    const exchangeRoutes = extendExchangeRoutes({ routes: operationRoutes, exchange: context.exchange, activity: context.activity, cards });
    const signingRoutes = extendSigningRoutes(exchangeRoutes, context.signing, cards);
    const reviewRoutes = extendReviewPresentationRoutes(signingRoutes, context.reviewPresentations);
    const routes = extendImmutableReadRoutes(extendCardRoutes(reviewRoutes, cards), reads);
    registration.transfer(); readRegistration.transfer();
    return Object.freeze({
      routes,
      supportManifest,
      close: async (): Promise<void> => {try {await cards.close();} finally {await reads.close();}},
    });
  };

export const createInterfaceOwnerApplication = createInterfaceOwnerApplicationFactory();
