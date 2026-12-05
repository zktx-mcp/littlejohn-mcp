import {createObservationAuthority, sourceReferenceSchema, type CanonicalClock} from "../core/index.js";
import {createGitHubStockTokenTradeHistoryTransport} from "./github-source.js";
import type {MarketHistoryArchive} from "./ports.js";
import {ethereumHistoryMarket} from "./result.js";
import {ethereumHistoryRepository} from "./source-contract.js";
import {createEthereumHistorySource} from "./source.js";

export const createEthereumMarketHistoryArchive = (input: Readonly<{
  clock: CanonicalClock;
  fetch?: typeof fetch;
}>): MarketHistoryArchive & {close(): Promise<void>} => {
  const observationAuthority = createObservationAuthority({
    clock: input.clock,
    sourceClass: "public_dataset",
    owner: "zktx-mcp",
    reference: sourceReferenceSchema.parse({
      kind: "public", sourceId: "ethereum-token-index",
      uri: `https://github.com/${ethereumHistoryRepository}/releases/tag/market-data-catalog`,
    }),
  });
  const source = createEthereumHistorySource({
    transport: createGitHubStockTokenTradeHistoryTransport({
      repository: ethereumHistoryRepository, ...(input.fetch && {fetch: input.fetch}),
    }),
  });
  return Object.freeze({market: ethereumHistoryMarket, observationAuthority, ...source});
};
