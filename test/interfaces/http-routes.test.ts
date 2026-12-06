import { priceInterfaceBindings } from "../market-prices/interface-fixture.js";
import { createPriceFixture, oversizedCandidateResponse } from "../market-prices/fixture.js";
import type { MarketPriceReadPort } from "../../src/market-prices/ports.js";
import { parseMarketCliCommand, runMarketCliCommand } from "../../src/interfaces/market-cli.js";
import { LocalOperationClient } from "../../src/interfaces/operation-client.js";
import { chainStatusInterface, poolPricesInterface, stockTokenTradeHistoryInterface, marketAssetsInterface } from "../../src/interfaces/identities.js";
import { publicReadResponseLimitBytes } from "../../src/runtime/http-limits.js";
import { openTestOwnerSession } from "./owner-session-harness.js";
import { captureCanonicalJson, parseCapabilityInput, parseCapabilitySuccess, sourceReferenceSchema } from "../../src/core/index.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { createErc20CallEncoder, type Erc20CallEncoder } from "../../src/chain/evm-standard.js";
import { extendChainSupportManifest } from "../../src/chain/application.js";
import { extendAccountAssetSupportManifest } from "../../src/account-assets/support.js";
import {walletConnectionCapability} from "../../src/wallet/connection-capability.js";
import {walletConnectionEvidence} from "../../src/wallet/connection-evidence.js";
import {type HandlerInvocationContext, type ObservationWriter} from "../../src/core/index.js";
import {
  extendPublicInterfaceRoutes, createPublicReadBindings,
  publicInterfaceRoutes,
} from "../../src/interfaces/http-routes.js";
import { extendInterfaceSupportManifest } from "../../src/interfaces/support.js";
import {extendStockTokenTradeHistorySupportManifest} from "../../src/stock-token-trade-history/support.js";
import {
  stockTokenTradeHistoryCapability,
  stockTokenTradeHistoryErrorRegistry,
} from "../../src/stock-token-trade-history/contracts.js";
import { composeInterfaceCapabilityCatalog } from "../../src/interfaces/support.js";
import { extendTokenCatalogSupportManifest } from "../../src/token-catalog/support.js";
import {
  createControlCredentialVerifier,
  loadOrCreateControlCredential,
} from "../../src/runtime/control-credential.js";
import {
  createRuntimeRouteRegistry,
  type NormalizedRouteResult,
  type RouteMethod,
  type RuntimeRouteRegistry,
} from "../../src/runtime/http-routing.js";
import { allocateRuntimeEndpoint } from "../runtime/runtime-endpoint.js";

const endpoint = await allocateRuntimeEndpoint();
import { runtimePaths } from "../../src/runtime/paths.js";
import {
  createInitialRuntimeSupportManifest,
  type WalletConnectionReadCapabilityPort,
} from "../../src/runtime/index.js";
import { readRuntimeConfiguration } from "../../src/runtime/configuration.js";
import { extendWalletSupportManifest } from "../../src/wallet/application.js";
import { bindForHarness, createCapabilityHarness } from "../core/capability-harness.js";
import {
  ScriptedRpc,
  createChainHandlerHarness,
  disconnectedWallet,
  rpcValue,
  type ChainHandlerHarness,
} from "../chain/handler-harness.js";
import { tokenCatalogInterfaceHarnessPorts } from "../token-catalog/interface-harness.js";
import {
  extendProtocolHarnessManifest,
  uniswapV2QuoteHarnessBinding,
  uniswapV4PoolsHarnessBinding,
} from "../protocols/interface-harness.js";

const directories: string[] = [];
const blockHash = `0x${"88".repeat(32)}`;
let encoder: Erc20CallEncoder;
const chainHarnesses: ChainHandlerHarness[] = [];

beforeAll(async () => { encoder = await createErc20CallEncoder(); });

afterEach(async () => {
  await Promise.all(chainHarnesses.splice(0).map((harness) => harness.close()));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })));
});

const walletConnection = (
  data: unknown = { status: "disconnected" as const, reason: "no_session" as const },
): WalletConnectionReadCapabilityPort => {
  const harness = createCapabilityHarness(() => "2026-07-15T06:00:00.000Z");
  return Object.freeze({
    connection: bindForHarness(
      walletConnectionCapability,
      harness,
      async (
        _input: Record<string, never>,
        context: HandlerInvocationContext,
        observations: ObservationWriter,
      ) => {
        const sdk = observations.bind(walletConnectionEvidence.targets.sdk);
        observations.record(sdk.slot, {
          source: context.ports.observations.get("wallet_sdk"),
          claims: [{ role: sdk.roles.state, value: data as never }],
        });
        return { status: "success" as const, data: data as never };
      },
    ),
  });
};

const tradeHistory = () => {
  const harness = createCapabilityHarness(() => "2026-07-15T06:00:00.000Z");
  return Object.freeze({
    binding: bindForHarness(
      stockTokenTradeHistoryCapability,
      harness,
      async () => { throw new Error("Trade-history route invocation is not expected."); },
      stockTokenTradeHistoryErrorRegistry,
    ),
  });
};

const baseRoutes = async (): Promise<RuntimeRouteRegistry> => {
  const directory = await mkdtemp(resolve(tmpdir(), "littlejohn-public-routes-"));
  directories.push(directory);
  const paths = runtimePaths(directory);
  const credential = await loadOrCreateControlCredential(directory, paths.controlCredential);
  return createRuntimeRouteRegistry({
    controlVerifier: createControlCredentialVerifier(credential),
  });
};

const interfaceManifest = () => extendInterfaceSupportManifest(extendProtocolHarnessManifest(
  extendStockTokenTradeHistorySupportManifest(extendAccountAssetSupportManifest(
    extendTokenCatalogSupportManifest(extendChainSupportManifest(
    extendWalletSupportManifest(createInitialRuntimeSupportManifest(readRuntimeConfiguration({}).chain)),
    )),
  )),
));

const createRoutes = async (walletData?: unknown, prices?: MarketPriceReadPort, secondary?: ChainHandlerHarness): Promise<{
  readonly routes: RuntimeRouteRegistry;
  readonly chain: ChainHandlerHarness;
  readonly manifest: ReturnType<typeof interfaceManifest>;
}> => {
  const chain = createChainHandlerHarness({
    rpc: new ScriptedRpc([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getBlockByNumber", {
        number: "0x10",
        hash: blockHash,
        timestamp: "0x65a00000",
        transactions: [],
      }),
    ]),
    encoder,
    wallet: disconnectedWallet(),
  });
  chainHarnesses.push(chain);
  const manifest = interfaceManifest();
  return Object.freeze({
    chain,
    manifest,
    routes: extendPublicInterfaceRoutes({
      routes: await baseRoutes(),
      bindings: createPublicReadBindings({
      chainReads: secondary === undefined ? chain.service.chainReads : { ...chain.service.chainReads,
        additionalReads: new Map([["eip155:1", {...secondary.service.chainReads, tokenInspection: tokenCatalogInterfaceHarnessPorts().tokenInspection}]]),
      },
      walletConnection: walletConnection(walletData),
      tokenInspection: tokenCatalogInterfaceHarnessPorts().tokenInspection,
      uniswapV2Quote: uniswapV2QuoteHarnessBinding(),
      uniswapV4Pools: uniswapV4PoolsHarnessBinding(),
      tradeHistory: tradeHistory(),
      prices: prices ?? priceInterfaceBindings(),
      }),
      supportManifest: manifest,
    }),
  });
};

const invoke = async (
  registry: RuntimeRouteRegistry,
  method: RouteMethod,
  path: string,
  body: unknown = {},
): Promise<NormalizedRouteResult> => {
  const match = registry.match(method, path);
  expect(match.status).toBe("matched");
  if (match.status !== "matched") throw new Error("Expected a public interface route.");
  return registry.normalizeResult(match.route, await match.route.handler({
    params: match.params,
    body,
    query: "",
    signal: new AbortController().signal,
  }));
};

describe("public read HTTP routes", () => {
  it("routes explicit chain status to the selected network and rejects misconfigured and absent endpoints", async () => {
    const network = readRuntimeConfiguration({LITTLEJOHN_MCP_ETHEREUM_RPC_URL: "https://ethereum.example"}).ethereumRpc!;
    const ethereum = createChainHandlerHarness({network, encoder, rpc: new ScriptedRpc([
      rpcValue("eth_chainId", "0x1"),
      rpcValue("eth_getBlockByNumber", {number: "0x11", hash: blockHash, timestamp: "0x65a00000", transactions: []}),
      rpcValue("eth_chainId", "0x1237"),
    ]), chainRpc: {owner: "user_configured", reference: sourceReferenceSchema.parse({kind: "public", sourceId: "ethereum-rpc", uri: "https://ethereum.example/"})}});
    chainHarnesses.push(ethereum);
    const {routes, chain} = await createRoutes(undefined, undefined, ethereum);
    const target = publicInterfaceRoutes.chainStatus + "/eip155:1";
    const selected = await invoke(routes, "GET", target);
    expect(selected).toMatchObject({ok: true, body: {data: {
      chainId: "eip155:1", latestBlock: {chainId: "eip155:1", blockNumber: "17"}},
      meta: {chainId: "eip155:1"}}});
    if (!selected.ok) throw new Error("Expected the Ethereum result.");
    expect(() => parseCapabilitySuccess(chainStatusInterface.definition, {}, selected.body)).toThrow();
    expect(await invoke(routes, "GET", target)).toMatchObject({ok: false, problem: {code: "source_inconsistent"}});
    expect(await invoke(routes, "GET", publicInterfaceRoutes.chainStatus + "/eip155:10")).toMatchObject({ok: false});
    expect(chain.rpc.calls).toEqual([]);
    expect(ethereum.rpc.remainingSteps).toBe(0);
  });
  it("carries candidate-body overflow through the registered price HTTP route and CLI", async () => {
    const fixture = createPriceFixture({ fetch: async () => oversizedCandidateResponse() });
    const output: string[] = [];
    let client: LocalOperationClient | undefined;
    try {
      const { routes } = await createRoutes(undefined, fixture.application);
      const command = parseMarketCliCommand(["market", "pool-prices", "AAPL", "--json"]);
      const runtime = {
        async dispatchRuntimeRequest(request) {
          expect(request.requestClass).toBe("local_control");
          expect(request.path).toBe("/api/v1/internal/control/pool-price-queries");
          const result = await invoke(routes, "POST", request.path, request.body);
          expect(result).toEqual({ ok: false, problem: { type: "about:blank", status: 502,
            title: "Pool candidate response too large", code: "pool_candidate_response_too_large",
            detail: "The pool candidate response exceeds the supported size.", retryable: false, issues: [] } });
          if (result.ok) throw new Error("Expected source failure.");
          return { status: result.problem.status, body: captureCanonicalJson(result.problem) };
        },
      } satisfies import("../../src/interfaces/http-client.js").RuntimeDispatchPort;
      client = new LocalOperationClient({ ownerSessions: { openOwnerSession: (signal) => openTestOwnerSession(runtime, signal) } });
      const exit = await runMarketCliCommand(client, command, { writeOutput: (text) => output.push(text), writeError: (text) => { throw new Error(text); } });
      expect(exit).toBe(4);
      expect(JSON.parse(output.join(""))).toEqual({ ok: false, error: {
        code: "pool_candidate_response_too_large", category: "domain",
        message: "The pool candidate response exceeds the supported size.", retryable: false, issues: [],
      } });
      expect(fixture.fetcher).toHaveBeenCalledTimes(1);
      expect(fixture.calls).toHaveLength(0);
    } finally { await client?.close(); await fixture.close(); }
  });

  it("registers one exact resource-oriented route for every declared read and catalog", async () => {
    const { routes } = await createRoutes();
    const expected = [
      ["POST", publicInterfaceRoutes.accountBalanceQueries],
      ["GET", publicInterfaceRoutes.capabilities],
      ["GET", publicInterfaceRoutes.chainStatus],
      ["POST", publicInterfaceRoutes.addressInspections],
      ["POST", publicInterfaceRoutes.tokenInspections],
      ["POST", publicInterfaceRoutes.transactionInspections],
      ["POST", publicInterfaceRoutes.uniswapV2ExactInputQuotes],
      ["GET", publicInterfaceRoutes.walletConnection],
    ] as const;
    for (const [method, path] of expected) {
      const match = routes.match(method, path);
      expect(match.status).toBe("matched");
      if (match.status === "matched") {
        expect(match.route).toMatchObject({
          method,
          requestClass: "public_read",
          mutation: "none",
          successStatus: 200,
        });
      }
    }
    expect(routes.match("POST", publicInterfaceRoutes.chainStatus).status).toBe("method_not_allowed");
    expect(routes.match("GET", publicInterfaceRoutes.addressInspections).status).toBe("method_not_allowed");
    expect(Object.values(publicInterfaceRoutes).some((path) => path.includes("mcp") || path.includes("cli")))
      .toBe(false);
  });

  it("registers Market reads as credential-protected controls with the complete read response bound", async () => {
    const fixture = createPriceFixture();
    try {
      const { routes, chain } = await createRoutes(undefined, fixture.application);
      for (const identity of [poolPricesInterface, stockTokenTradeHistoryInterface, marketAssetsInterface]) {
        const path = identity.http.path;
        const body = parseCapabilityInput(identity.definition, identity === marketAssetsInterface ? {} : {symbol: "AAPL"});
        const match = routes.match("POST", path);
        expect(match.status).toBe("matched");
        if (match.status !== "matched") throw new Error("Expected Market control route.");
        expect(match.route).toMatchObject({method: "POST", requestClass: "local_control",
          mutation: "declared_control", successStatus: 200, responseLimitBytes: publicReadResponseLimitBytes});
        expect(routes.validateSecurity(match, {
          host: [endpoint.hostHeader], expectedHostHeader: endpoint.hostHeader, origin: [], authorization: [], cookie: [],
          contentType: ["application/json"], bodyLength: Buffer.byteLength(JSON.stringify(body)), query: "",
        })).toEqual({ok: false, code: "unauthorized"});
        expect(routes.match("GET", path).status).toBe("method_not_allowed");
      }
      for (const path of ["/api/v1/stock-token-price-queries", "/api/v1/stock-token-trade-history-queries", "/api/v1/stock-tokens"]) {
        expect(routes.match("POST", path).status).toBe("not_found");
        expect(routes.match("GET", path).status).toBe("not_found");
      }
      expect(fixture.fetcher).not.toHaveBeenCalled();
      expect(fixture.calls).toHaveLength(0);
      expect(chain.rpc.calls).toHaveLength(0);
    } finally { await fixture.close(); }
  });

  it("returns the canonical direct result unchanged and performs only the declared RPC reads", async () => {
    const { routes, chain } = await createRoutes();
    const result = await invoke(routes, "GET", publicInterfaceRoutes.chainStatus);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected canonical JSON.");
    expect(result.body).toMatchObject({
      ok: true,
      meta: { capabilityId: "chain.status", chainId: "eip155:4663" },
      data: {
        chainId: "eip155:4663",
        latestBlock: { chainId: "eip155:4663", blockNumber: "16", blockHash },
      },
    });
    expect(chain.rpc.calls).toEqual([
      { method: "eth_chainId", params: [] },
      { method: "eth_getBlockByNumber", params: ["latest", false] },
    ]);
    expect(chain.rpc.remainingSteps).toBe(0);
  });

  it("rejects malformed canonical input before any dependent RPC call", async () => {
    const { routes, chain } = await createRoutes();
    const result = await invoke(routes, "POST", publicInterfaceRoutes.addressInspections, {
      target: { kind: "address", address: "0xnot-an-address" },
      block: { kind: "latest" },
      extra: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problem.code).toBe("invalid_input");
    expect(chain.rpc.calls).toEqual([]);
  });

  it("rejects missing and extra fields in canonical wallet data", async () => {
    for (const malformedConnection of [
      { status: "disconnected", reason: "no_session", unexpected: true },
      { status: "unresolved" },
    ]) {
      const { routes } = await createRoutes(malformedConnection);
      const result = await invoke(routes, "GET", publicInterfaceRoutes.walletConnection);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.problem.code).toBe("internal_error");
    }
  });

  it("exposes the generated catalog from the same support manifest and accepts no query", async () => {
    const { routes, manifest } = await createRoutes();
    const result = await invoke(routes, "GET", publicInterfaceRoutes.capabilities);
    expect(result).toEqual({
      ok: true,
      body: composeInterfaceCapabilityCatalog(manifest),
    });
    const match = routes.match("GET", publicInterfaceRoutes.capabilities);
    if (match.status !== "matched") throw new Error("Expected catalog route.");
    const base = {
      host: [endpoint.hostHeader], expectedHostHeader: endpoint.hostHeader, origin: [], authorization: [], cookie: [], csrfToken: [],
      contentType: [], bodyLength: 0,
    } as const;
    expect(routes.validateSecurity(match, { ...base, query: "" })).toEqual({ ok: true });
    expect(routes.validateSecurity(match, { ...base, query: "?format=json" }))
      .toEqual({ ok: false, code: "query_not_supported" });
  });
});
