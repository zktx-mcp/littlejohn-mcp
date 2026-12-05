import { priceInterfaceManifest } from "../market-prices/interface-fixture.js";
import { uniswapV4PackageDescriptor } from "../../src/protocols/uniswap-v4/register.js";
import { officialAssetErrorRegistry } from "../../src/registry/error-registry.js";
import { officialAssetInterfaceErrorMappings } from "../../src/registry/errors.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { z } from "zod";
import { describe, expect, it } from "vitest";
import { extendProtocolHarnessManifest } from "../protocols/interface-harness.js";

import {assertDirectApplicationErrorRegistryExtension, coreErrorRegistry, createApplicationFailure, fieldIssueSchema, type CanonicalJson} from "../../src/core/index.js";
import {readCapabilityRegistry} from "../../src/runtime/read-capabilities.js";
import { accountAssetInterfaceErrorMappings } from "../../src/account-assets/error-mappings.js";
import { chainInterfaceErrorMappings } from "../../src/chain/error-mappings.js";
import {
  chainErrorRegistry,
} from "../../src/chain/errors.js";
import { interfaceReadCapabilityRegistry } from "../../src/interfaces/identities.js";
import { extendInterfaceSupportManifest, composeInterfaceCapabilityCatalog } from "../../src/interfaces/support.js";
import { extendAccountAssetSupportManifest } from "../../src/account-assets/support.js";
import { extendWalletSupportManifest } from "../../src/wallet/application.js";
import { extendChainSupportManifest } from "../../src/chain/application.js";
import {extendStockTokenTradeHistorySupportManifest} from "../../src/stock-token-trade-history/support.js";
import {
  stockTokenTradeHistoryErrorRegistry,
  stockTokenTradeHistoryInterfaceErrorMappings,
} from "../../src/stock-token-trade-history/errors.js";
import { readRuntimeConfiguration } from "../../src/runtime/configuration.js";
import { ownerIdentitySchema } from "../../src/runtime/runtime-identity.js";
import {
  RuntimeOperationError,
  assertDirectInterfaceErrorMappingRegistryExtension,
  createRuntimeFailure,
  normalizeRuntimeError,
  problemDetailsSchema,
  runtimeErrorRegistry,
  runtimeInterfaceErrorMappings,
  toProblemDetails,
} from "../../src/runtime/errors.js";
import {
  createRuntimeStateResetRequiredError,
  getRuntimeStateResetRequiredError,
  runtimeStateResetRequiredCode,
  runtimeStateResetRequiredMessage,
} from "../../src/runtime/sqlite-schema.js";
import {
  assertChainRuntimeSupportManifestExtension,
  assertInterfaceRuntimeSupportManifestExtension,
  assertWalletRuntimeSupportManifestExtension,
  createCapabilityCatalogSchema,
  createCapabilityAvailability,
  composeCapabilityCatalog,
  extendChainRuntimeSupportManifest,
  extendInterfaceRuntimeSupportManifest,
  extendProtocolRuntimeSupportManifest,
  extendWalletRuntimeSupportManifest,
  createInitialRuntimeSupportManifest,
  projectCurrentSupportDocument,
  readRuntimeSupportManifest,
  renderCurrentSupportSection,
  runtimeSupportManifestSchema,
  type RuntimeSupportManifestExtensionInput,
  verifyCurrentSupportDocument,
} from "../../src/runtime/support-manifest.js";
import { extendTokenCatalogSupportManifest } from "../../src/token-catalog/support.js";
import {
  tokenCatalogErrorRegistry,
  tokenCatalogInterfaceErrorMappings,
} from "../../src/token-catalog/errors.js";
import { uniswapV2PackageDescriptor } from "../../src/protocols/uniswap-v2/client.js";
import { uniswapV3PackageRegistration } from "../../src/protocols/uniswap-v3/register.js";
import {
  uniswapV2ErrorRegistry,
  uniswapV2InterfaceErrorMappings,
} from "../../src/protocols/uniswap-v2/errors.js";
import {
  walletErrorRegistry,
  walletInterfaceErrorMappings,
} from "../../src/wallet/errors.js";

const initialRuntimeSupportManifest = createInitialRuntimeSupportManifest(
  readRuntimeConfiguration({}).chain,
);
const suppliedCapabilityCatalogContractVersion = "1" as const;

describe("support snapshot sequence admission", () => {
  it("keeps Market HTTP private while MCP and CLI consume the same canonical support", () => {
    const manifest = extendInterfaceSupportManifest(extendProtocolHarnessManifest(
      extendStockTokenTradeHistorySupportManifest(extendAccountAssetSupportManifest(
        extendTokenCatalogSupportManifest(extendChainSupportManifest(extendWalletSupportManifest(initialRuntimeSupportManifest))),
      )),
    ));
    const expected = {overall: "available", direct: "internal", http: "internal", mcp: "available", cli: "available"};
    const snapshot = readRuntimeSupportManifest(manifest);
    const catalog = composeInterfaceCapabilityCatalog(manifest);
    for (const capabilityId of ["market.pool_prices", "market.trade_history", "market.assets"]) {
      expect(snapshot.capabilities.find((entry) => entry.capabilityId === capabilityId)?.availability).toEqual(expected);
      expect(catalog.capabilities.find((entry) => entry.capabilityId === capabilityId)?.availability).toEqual(expected);
    }
  });

  it("checks capability, protocol and presentation order independently", () => {
    const initial = readRuntimeSupportManifest(initialRuntimeSupportManifest);
    const capabilities = initial.capabilities.map((entry) => ({
      ...entry,
      availability: {
        overall: "available", direct: "internal", http: "unavailable",
        mcp: "available", cli: "unavailable",
      },
    }));
    const snapshot = {
      ...initial,
      capabilities,
      protocols: ["example_a", "example_b"].map((protocolId) => ({
        protocolId, supportLevel: "L0_discovered", identityEvidence: uniswapV2PackageDescriptor.identityEvidence,
      })),
      presentations: ["1", "2"].map((contractVersion) => ({
        contractId: capabilities[0]!.capabilityId, contractVersion,
      })),
    };
    expect(runtimeSupportManifestSchema.parse(snapshot)).toEqual(snapshot);
    for (const field of ["capabilities", "protocols", "presentations"] as const) {
      const values = snapshot[field];
      const duplicate = [values[0], values[0], ...values.slice(1)];
      for (const invalid of [[...values].reverse(), duplicate]) {
        expect(() => runtimeSupportManifestSchema.parse({ ...snapshot, [field]: invalid }))
          .toThrow("must be unique and ordered");
      }
    }
  });
});
const interfaceCapabilityCatalogSchema = createCapabilityCatalogSchema(
  interfaceReadCapabilityRegistry,
  suppliedCapabilityCatalogContractVersion,
);
const initialCapabilityCatalogSchema = createCapabilityCatalogSchema(
  readCapabilityRegistry,
  suppliedCapabilityCatalogContractVersion,
);

const independentCanonicalJson = (value: unknown): string => {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(independentCanonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return `{${entries.map(([key, entry]) =>
      `${JSON.stringify(key)}:${independentCanonicalJson(entry)}`).join(",")}}`;
  }
  throw new TypeError("Unsupported test canonical JSON value.");
};

const outputSchema = (schema: z.ZodType): string => independentCanonicalJson(
  JSON.parse(JSON.stringify(z.toJSONSchema(schema, {
    target: "draft-2020-12",
    io: "output",
    unrepresentable: "throw",
  }))) as CanonicalJson,
);

const unavailable = {
  overall: "unavailable",
  direct: "unavailable",
  http: "unavailable",
  mcp: "unavailable",
  cli: "unavailable",
} as const;

const internal = {
  overall: "internal",
  direct: "internal",
  http: "unavailable",
  mcp: "unavailable",
  cli: "unavailable",
} as const;

const cliAvailable = {
  overall: "available",
  direct: "internal",
  http: "internal",
  mcp: "unavailable",
  cli: "available",
} as const;

const walletExtensionInput = {
  registrations: [
    { capabilityId: "wallet.cancel_operation", availability: cliAvailable },
    { capabilityId: "wallet.connect", availability: cliAvailable },
    { capabilityId: "wallet.disconnect", availability: cliAvailable },
    { capabilityId: "wallet.operation", availability: cliAvailable },
  ],
  changes: [{ capabilityId: "wallet.connection", availability: cliAvailable }],
} as const;

const chainExtensionInput = {
  registrations: [],
  changes: ["account.balance", "address.inspect", "chain.status", "transaction.inspect"].map((capabilityId) => ({
    capabilityId,
    availability: internal,
  })),
};

describe("runtime support manifest authority", () => {
  it("owns overall availability derivation for every exposure class", () => {
    expect(createCapabilityAvailability({
      direct: "unavailable",
      http: "unavailable",
      mcp: "unavailable",
      cli: "unavailable",
    })).toEqual(unavailable);
    expect(createCapabilityAvailability({
      direct: "internal",
      http: "unavailable",
      mcp: "unavailable",
      cli: "unavailable",
    })).toEqual(internal);
    const callerProjection = Object.freeze({
      overall: "unavailable" as const,
      direct: "internal",
      http: "internal",
      mcp: "unavailable",
      cli: "available",
      unrelated: "caller-owned",
    });
    const exposed = createCapabilityAvailability(callerProjection);
    expect(exposed).toEqual(cliAvailable);
    expect(Object.isFrozen(exposed)).toBe(true);
  });

  it("preserves the independent runtime and owner schema projections", () => {
    for (const [schema, bytes, digest] of [
      [
        runtimeSupportManifestSchema,
        5089,
        "f31446d6bf23696fbbf5359b965fb7e695f597eac3fae39d926d9d046f1400de",
      ],
      [
        interfaceCapabilityCatalogSchema,
        3_320,
        "02d0eea0e7ab52429b4b2e1670548d8519757f218d5f8f591d4a7281e6299918",
      ],
    ] as const) {
      const projection = outputSchema(schema);
      expect(Buffer.byteLength(projection, "utf8")).toBe(bytes);
      expect(createHash("sha256").update(projection, "utf8").digest("hex")).toBe(digest);
    }
  });

  it("projects the complete backend identity contract with package identity from the manifest", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { name: string; version: string };
    // 128/256 bits require 22/43 unpadded base64url symbols. The last symbol
    // retains only its two/four high bits; the remaining low bits are zero.
    const identifier = { type: "string", pattern: "^[A-Za-z0-9_-]{21}[AQgw]$" };
    const digest = { type: "string", pattern: "^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$" };
    const properties = {
      profileId: identifier, ownerInstanceId: identifier, configurationMac: digest,
      challenge: digest, ownerRevision: { type: "string", pattern: "^(?:0|[1-9][0-9]*)$" },
      packageName: { type: "string", const: manifest.name },
      packageVersion: { type: "string", const: manifest.version },
      controlProtocolVersion: { type: "string", const: "1" },
      role: { type: "string", const: "backend" },
      phase: { type: "string", enum: ["starting", "running", "stopping", "failed"] },
      proof: digest,
    };
    expect(JSON.parse(outputSchema(ownerIdentitySchema))).toEqual({
      $schema: "https://json-schema.org/draft/2020-12/schema", type: "object",
      properties, required: Object.keys(properties), additionalProperties: false,
    });
  });

  it("starts with only the five canonical read identities and official L0 evidence", () => {
    const snapshot = readRuntimeSupportManifest(initialRuntimeSupportManifest);
    expect(snapshot.contractVersion).toBe("5");
    expect(snapshot.transactionActions).toEqual([]);
    expect(snapshot.presentations).toEqual([]);
    expect(snapshot.chains).toEqual([{
      chainId: "eip155:4663",
      supportLevel: "L0_discovered",
      evidence: {
        position: "source_defined",
        sourceOwner: "Robinhood",
        canonicalUri: "https://docs.robinhood.com/chain/connecting/",
        coverage: "Published Robinhood Chain network identity and chain ID.",
        unsupportedConclusions: ["Endpoint availability.", "Runtime availability.", "Safety."],
      },
    }, {
      chainId: "eip155:1", supportLevel: "L0_discovered",
      evidence: { position: "source_defined", sourceOwner: "Ethereum",
        canonicalUri: "https://eips.ethereum.org/EIPS/eip-155#list-of-chain-ids",
        coverage: "Ethereum Mainnet network identity and chain ID.", unsupportedConclusions: ["Endpoint availability.", "Protocol deployment or transaction support."] },
    }]);
    expect(snapshot.capabilities.map((entry) => entry.capabilityId)).toEqual([
      "account.balance",
      "address.inspect",
      "chain.status",
      "transaction.inspect",
      "wallet.connection",
    ]);
    expect(snapshot.capabilities.every((entry) => entry.availability.overall === "unavailable")).toBe(true);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.capabilities)).toBe(true);
    expect(Object.isFrozen(snapshot.transactionActions)).toBe(true);
  });

  it("owns protocol and presentation capacities and requires a registered owner for every transaction action", () => {
    const wallet = extendWalletRuntimeSupportManifest(
      initialRuntimeSupportManifest,
      walletExtensionInput,
    );
    const chain = extendChainRuntimeSupportManifest(wallet, chainExtensionInput);
    const tradeHistory = extendStockTokenTradeHistorySupportManifest(
      extendAccountAssetSupportManifest(extendTokenCatalogSupportManifest(chain)),
    );
    const protocolEntries = (count: number) => Object.freeze(Array.from(
      { length: count },
      (_, index) => Object.freeze({
        protocolId: `test_protocol_${String(index).padStart(3, "0")}`,
        supportLevel: uniswapV2PackageDescriptor.supportLevel,
        identityEvidence: uniswapV2PackageDescriptor.identityEvidence,
      }),
    ));
    const protocolAtLimit = extendProtocolRuntimeSupportManifest(priceInterfaceManifest(tradeHistory), {
      protocols: protocolEntries(128),
      registrations: [{
        capabilityId: "test_protocol_000.action",
        availability: internal,
      }],
      changes: [],
    });
    expect(readRuntimeSupportManifest(protocolAtLimit).protocols).toHaveLength(128);

    let protocolFailure: unknown;
    try {
      extendProtocolRuntimeSupportManifest(priceInterfaceManifest(tradeHistory), {
        protocols: protocolEntries(129),
        registrations: [{
          capabilityId: "test_protocol_000.action",
          availability: internal,
        }],
        changes: [],
      });
    } catch (error) {
      protocolFailure = error;
    }
    expect(protocolFailure).toBeInstanceOf(z.ZodError);
    expect((protocolFailure as z.ZodError).issues).toEqual([
      expect.objectContaining({ code: "too_big", maximum: 128 }),
    ]);

    const presentationEntries = (count: number) => Object.freeze(
      Array.from({ length: count }, (_, index) => String(index + 1))
        .sort()
        .map((contractVersion) => Object.freeze({
          contractId: "wallet.operation",
          contractVersion,
        })),
    );
    const interfaceAtLimit = extendInterfaceRuntimeSupportManifest(protocolAtLimit, {
      registrations: [],
      changes: [{
        capabilityId: "wallet.operation",
        availability: { ...cliAvailable, mcp: "available" },
      }],
      presentations: presentationEntries(256),
    });
    expect(readRuntimeSupportManifest(interfaceAtLimit).presentations).toHaveLength(256);

    let presentationFailure: unknown;
    try {
      extendInterfaceRuntimeSupportManifest(protocolAtLimit, {
        registrations: [],
        changes: [{
          capabilityId: "wallet.operation",
          availability: { ...cliAvailable, mcp: "available" },
        }],
        presentations: presentationEntries(257),
      });
    } catch (error) {
      presentationFailure = error;
    }
    expect(presentationFailure).toBeInstanceOf(z.ZodError);
    expect((presentationFailure as z.ZodError).issues).toEqual([
      expect.objectContaining({ code: "too_big", maximum: 256 }),
    ]);

    const initialSnapshot = readRuntimeSupportManifest(initialRuntimeSupportManifest);
    expect(runtimeSupportManifestSchema.safeParse(initialSnapshot).success).toBe(true);
    const actionAdmission = runtimeSupportManifestSchema.safeParse({
      ...initialSnapshot,
      transactionActions: [{
        chainId: "eip155:4663",
        actionId: "test.action", contractVersion: "1", protocolId: "unregistered",
        supportLevel: "L0_discovered",
      }],
    });
    expect(actionAdmission.success).toBe(false);
    if (!actionAdmission.success) {
      expect(actionAdmission.error.issues).toEqual([
        expect.objectContaining({ code: "custom", message: "Transaction action support must have a unique registered protocol owner." }),
      ]);
    }
  });

  it("rejects a structurally forged chain configuration before it enters support", () => {
    for (const chain of [
      { chainId: "4663" },
      { chainId: "eip155:04663" },
      { chainId: "eip155:0" },
      { chainId: "eip155:1" },
      { chainId: "eip155:4663" },
    ]) expect(() => createInitialRuntimeSupportManifest(chain as never)).toThrow();
  });

  it("accepts the complete first-consumer capability set without predeclaring it", () => {
    const wallet = extendWalletRuntimeSupportManifest(initialRuntimeSupportManifest, walletExtensionInput);
    const walletSnapshot = readRuntimeSupportManifest(wallet);
    expect(walletSnapshot.capabilities.map((entry) => entry.capabilityId)).toEqual([
      "account.balance",
      "address.inspect",
      "chain.status",
      "transaction.inspect",
      "wallet.cancel_operation",
      "wallet.connect",
      "wallet.connection",
      "wallet.disconnect",
      "wallet.operation",
    ]);
    expect(walletSnapshot.capabilities.find((entry) => entry.capabilityId === "wallet.operation")?.availability)
      .toEqual(cliAvailable);
    expect(() => assertWalletRuntimeSupportManifestExtension(initialRuntimeSupportManifest, wallet)).not.toThrow();

    const chain = extendChainRuntimeSupportManifest(wallet, chainExtensionInput);
    for (const capabilityId of ["account.balance", "address.inspect", "chain.status", "transaction.inspect"]) {
      expect(readRuntimeSupportManifest(chain).capabilities
        .find((entry) => entry.capabilityId === capabilityId)?.availability).toEqual(internal);
    }
    const accountAssets = extendAccountAssetSupportManifest(
      extendTokenCatalogSupportManifest(chain),
    );
    const tradeHistory = extendStockTokenTradeHistorySupportManifest(accountAssets);
    expect(readRuntimeSupportManifest(tradeHistory).capabilities
      .find((entry) => entry.capabilityId === "market.trade_history")?.availability)
      .toEqual(internal);
    const protocols = extendProtocolHarnessManifest(tradeHistory);
    const protocolSnapshot = readRuntimeSupportManifest(protocols);
    expect(protocolSnapshot.protocols).toEqual([{
      protocolId: uniswapV2PackageDescriptor.protocolId,
      supportLevel: uniswapV2PackageDescriptor.supportLevel,
      identityEvidence: uniswapV2PackageDescriptor.identityEvidence,
    }, {
      protocolId: uniswapV3PackageRegistration.package.protocolId,
      supportLevel: uniswapV3PackageRegistration.package.supportLevel,
      identityEvidence: uniswapV3PackageRegistration.package.identityEvidence,
    }, { protocolId: uniswapV4PackageDescriptor.protocolId, supportLevel: uniswapV4PackageDescriptor.supportLevel, identityEvidence: uniswapV4PackageDescriptor.identityEvidence }]);
    expect(protocolSnapshot.transactionActions).toEqual(
      ["exchange.received_quantity", "exchange.router_allowance", "exchange.sent_quantity", "exchange.token_allowance"].flatMap(actionId =>
        ["eip155:1", "eip155:4663"].map(chainId => ({actionId, chainId, contractVersion: "1", protocolId: "uniswap_v4", supportLevel: "L2_reviewed"}))),
    );
    const actions = protocolSnapshot.transactionActions;
    expect(runtimeSupportManifestSchema.safeParse({
      ...protocolSnapshot, transactionActions: [actions[0], actions[0], ...actions.slice(1)],
    }).success).toBe(false);
    expect(() => runtimeSupportManifestSchema.parse({
      ...protocolSnapshot,
      protocols: protocolSnapshot.protocols.map((entry) => {
        const { identityEvidence: _identityEvidence, ...withoutIdentityEvidence } = entry;
        return withoutIdentityEvidence;
      }),
    })).toThrow();
    const interfaces = extendInterfaceRuntimeSupportManifest(protocols, {
      registrations: [],
      presentations: [],
      changes: [{
        capabilityId: "wallet.operation",
        availability: { ...cliAvailable, mcp: "available" },
      }],
    });
    expect(readRuntimeSupportManifest(interfaces).capabilities
      .find((entry) => entry.capabilityId === "wallet.operation")?.availability.mcp).toBe("available");
    expect(() => assertChainRuntimeSupportManifestExtension(wallet, chain)).not.toThrow();
    expect(() => assertInterfaceRuntimeSupportManifestExtension(protocols, interfaces)).not.toThrow();
    expect(() => assertWalletRuntimeSupportManifestExtension(initialRuntimeSupportManifest, chain as never))
      .toThrow("scope lineage");

    const catalog = composeCapabilityCatalog(
      interfaceReadCapabilityRegistry,
      interfaces,
      suppliedCapabilityCatalogContractVersion,
    );
    expect(catalog.contractVersion).toBe(suppliedCapabilityCatalogContractVersion);
    expect(catalog.capabilities.map((entry) => entry.capabilityId)).toEqual([
      "account.balance",
      "address.inspect",
      "chain.status",
      "market.assets",
      "market.pool_prices",
      "market.trade_history",
      "token.inspect",
      "transaction.inspect",
      "uniswap_v2.quote_exact_input",
      "uniswap_v4.list_pools",
      "wallet.connection",
    ]);
  });

  it("rejects incomplete, invalid, duplicate, replacement, removal, and backward extensions", () => {
    expect(() => extendWalletRuntimeSupportManifest(initialRuntimeSupportManifest, {
      registrations: [], changes: [],
    })).toThrow("empty");
    expect(() => extendWalletRuntimeSupportManifest(initialRuntimeSupportManifest, {
      registrations: [{ capabilityId: "wallet.invalid.name", availability: unavailable }], changes: [],
    })).toThrow();
    expect(() => extendWalletRuntimeSupportManifest(initialRuntimeSupportManifest, {
      registrations: [{ capabilityId: "wallet.connection", availability: unavailable }], changes: [],
    })).toThrow("already registered");
    expect(() => extendWalletRuntimeSupportManifest(initialRuntimeSupportManifest, {
      registrations: [
        { capabilityId: "wallet.operation", availability: internal },
        { capabilityId: "wallet.connect", availability: internal },
      ],
      changes: [],
    })).toThrow("unique and ordered");
    expect(() => extendWalletRuntimeSupportManifest(initialRuntimeSupportManifest, {
      registrations: [{ capabilityId: "wallet.operation", availability: { direct: "internal" } }], changes: [],
    } as unknown as RuntimeSupportManifestExtensionInput)).toThrow();
    expect(() => extendWalletRuntimeSupportManifest(initialRuntimeSupportManifest, {
      registrations: [], changes: [{ capabilityId: "wallet.operation", availability: internal }],
    })).toThrow("previously registered");
    expect(() => extendWalletRuntimeSupportManifest(initialRuntimeSupportManifest, {
      registrations: [], changes: [{ capabilityId: "wallet.connection", availability: unavailable }],
    })).toThrow("does not move forward");

    const wallet = extendWalletRuntimeSupportManifest(initialRuntimeSupportManifest, walletExtensionInput);
    expect(() => extendChainRuntimeSupportManifest(wallet, {
      registrations: [],
      changes: [{ capabilityId: "wallet.operation", availability: internal }],
    })).toThrow("backward");
    expect(() => extendChainRuntimeSupportManifest(wallet, {
      registrations: [{ capabilityId: "wallet.operation", availability: cliAvailable }], changes: [],
    })).toThrow("already registered");
    expect(() => extendChainRuntimeSupportManifest(wallet, {
      registrations: [],
      changes: [{ capabilityId: "wallet.operation", availability: { ...cliAvailable, mcp: "available", overall: "internal" } }],
    })).toThrow();
  });

  it("normalizes hostile extension input and keeps internal schemas independent", () => {
    const hostile = new Proxy({}, {
      ownKeys(): never { throw new Error("secret-support-delta"); },
    });
    let hostileFailure: unknown;
    try { extendWalletRuntimeSupportManifest(initialRuntimeSupportManifest, hostile as never); }
    catch (error) { hostileFailure = error; }
    expect(hostileFailure).toBeInstanceOf(TypeError);
    expect(String(hostileFailure)).not.toContain("secret-support-delta");

    const manifestRuntime = (runtimeSupportManifestSchema as unknown as { _zod: { run: unknown } })._zod;
    const catalogRuntime = (initialCapabilityCatalogSchema as unknown as { _zod: { run: unknown } })._zod;
    const manifestRun = manifestRuntime.run;
    const catalogRun = catalogRuntime.run;
    try {
      manifestRuntime.run = () => ({ value: { forged: true }, issues: [] });
      catalogRuntime.run = () => ({ value: { forged: true }, issues: [] });
      expect(readRuntimeSupportManifest(initialRuntimeSupportManifest).chains[0]?.chainId).toBe("eip155:4663");
      expect(composeCapabilityCatalog(
        readCapabilityRegistry,
        initialRuntimeSupportManifest,
        suppliedCapabilityCatalogContractVersion,
      ).contractVersion).toBe(suppliedCapabilityCatalogContractVersion);
    } finally {
      manifestRuntime.run = manifestRun;
      catalogRuntime.run = catalogRun;
    }
  });

  it("binds the capability catalog schema and projection to the exact supplied registry", () => {
    const wallet = extendWalletRuntimeSupportManifest(initialRuntimeSupportManifest, walletExtensionInput);
    const chain = extendChainRuntimeSupportManifest(wallet, chainExtensionInput);
    const accountAssets = extendAccountAssetSupportManifest(
      extendTokenCatalogSupportManifest(chain),
    );
    const tradeHistory = extendStockTokenTradeHistorySupportManifest(accountAssets);
    const protocols = extendProtocolHarnessManifest(tradeHistory);
    const interfaces = extendInterfaceRuntimeSupportManifest(protocols, {
      registrations: [],
      presentations: [],
      changes: [{
        capabilityId: "token.inspect",
        availability: {
          overall: "available",
          direct: "internal",
          http: "available",
          mcp: "available",
          cli: "available",
        },
      }],
    });
    const catalog = composeCapabilityCatalog(
      interfaceReadCapabilityRegistry,
      interfaces,
      suppliedCapabilityCatalogContractVersion,
    );
    expect(interfaceCapabilityCatalogSchema.parse(catalog)).toEqual(catalog);
    expect(() => initialCapabilityCatalogSchema.parse(catalog)).toThrow();
    expect(() => interfaceCapabilityCatalogSchema.parse({
      ...catalog,
      capabilities: [catalog.capabilities[1], catalog.capabilities[0], ...catalog.capabilities.slice(2)],
    })).toThrow("canonical order");
    const first = catalog.capabilities[0]!;
    expect(() => interfaceCapabilityCatalogSchema.parse({
      ...catalog,
      capabilities: [{ ...first, input: { ...first.input, digest: `0x${"11".repeat(32)}` } }, ...catalog.capabilities.slice(1)],
    })).toThrow("does not match");
  });

  it("projects exactly one generated Current Support section from the manifest", () => {
    const document = [
      "# Product Policy",
      "",
      renderCurrentSupportSection(initialRuntimeSupportManifest).trimEnd(),
      "",
      "## Support Levels",
      "",
      "Support-level fixture content.",
      "",
    ].join("\n");
    expect(() => verifyCurrentSupportDocument(document, initialRuntimeSupportManifest)).not.toThrow();
    const drifted = document.replace("Available user-facing capabilities: none.", "Available user-facing capabilities: all.");
    expect(() => verifyCurrentSupportDocument(drifted, initialRuntimeSupportManifest)).toThrow("not synchronized");
    expect(projectCurrentSupportDocument(drifted, initialRuntimeSupportManifest)).toBe(document);
    expect(() => projectCurrentSupportDocument(
      `${document}\n${renderCurrentSupportSection(initialRuntimeSupportManifest)}`,
      initialRuntimeSupportManifest,
    )).toThrow("identity");
    expect(() => projectCurrentSupportDocument(
      document.replace(
        "<!-- Generated from the runtime support manifest. Do not edit this section. -->",
        "<!-- Generated from the runtime support manifest. Do not edit this section. -->\n" +
          "<!-- Generated from the runtime support manifest. Do not edit this section. -->",
      ),
      initialRuntimeSupportManifest,
    )).toThrow("identity");
  });
});

describe("interface error authority", () => {
  it("uses one exact application and mapping authority with two declared branches", () => {
    for (const [parentErrors, childErrors, parentMappings, childMappings] of [
      [runtimeErrorRegistry, walletErrorRegistry, runtimeInterfaceErrorMappings, walletInterfaceErrorMappings],
      [walletErrorRegistry, chainErrorRegistry, walletInterfaceErrorMappings, chainInterfaceErrorMappings],
      [chainErrorRegistry, officialAssetErrorRegistry, chainInterfaceErrorMappings, officialAssetInterfaceErrorMappings],
      [officialAssetErrorRegistry, tokenCatalogErrorRegistry, officialAssetInterfaceErrorMappings, tokenCatalogInterfaceErrorMappings],
      [
        chainErrorRegistry,
        uniswapV2ErrorRegistry,
        chainInterfaceErrorMappings,
        uniswapV2InterfaceErrorMappings,
      ],
    ] as const) {
      expect(() => assertDirectApplicationErrorRegistryExtension(parentErrors, childErrors))
        .not.toThrow();
      expect(() => assertDirectInterfaceErrorMappingRegistryExtension(parentMappings, childMappings))
        .not.toThrow();
    }
    expect(stockTokenTradeHistoryErrorRegistry).toBe(officialAssetErrorRegistry);
    expect(() => stockTokenTradeHistoryErrorRegistry.get("token_selection_not_found")).toThrow();
    expect(stockTokenTradeHistoryInterfaceErrorMappings).toBe(officialAssetInterfaceErrorMappings);
  });

  it("maps each runtime error to its HTTP status, problem title and CLI exit code", () => {
    expect(runtimeInterfaceErrorMappings.values()).toEqual([
      { code: "invalid_input", httpStatus: 400, problemTitle: "Invalid request", cliExitCode: 2 },
      { code: "internal_error", httpStatus: 500, problemTitle: "Internal error", cliExitCode: 1 },
      { code: "invalid_json", httpStatus: 400, problemTitle: "Invalid JSON", cliExitCode: 2 },
      { code: "query_not_supported", httpStatus: 400, problemTitle: "Query not supported", cliExitCode: 2 },
      { code: "payload_too_large", httpStatus: 413, problemTitle: "Payload too large", cliExitCode: 2 },
      { code: "content_type_unsupported", httpStatus: 415, problemTitle: "Unsupported content type", cliExitCode: 2 },
      { code: "invalid_host", httpStatus: 400, problemTitle: "Invalid host", cliExitCode: 6 },
      { code: "invalid_origin", httpStatus: 403, problemTitle: "Invalid origin", cliExitCode: 6 },
      { code: "unauthorized", httpStatus: 401, problemTitle: "Unauthorized", cliExitCode: 6 },
      { code: "route_not_found", httpStatus: 404, problemTitle: "Route not found", cliExitCode: 3 },
      { code: "method_not_allowed", httpStatus: 405, problemTitle: "Method not allowed", cliExitCode: 2 },
      { code: "state_conflict", httpStatus: 409, problemTitle: "State conflict", cliExitCode: 5 },
      { code: "port_conflict", httpStatus: 409, problemTitle: "Port conflict", cliExitCode: 7 },
      { code: "runtime_busy", httpStatus: 503, problemTitle: "Runtime busy", cliExitCode: 4 },
      { code: "runtime_state_unavailable", httpStatus: 500, problemTitle: "Runtime state unavailable", cliExitCode: 7 },
      { code: "request_aborted", httpStatus: 408, problemTitle: "Request aborted", cliExitCode: 4 },
      { code: "result_too_large", httpStatus: 422, problemTitle: "Result too large", cliExitCode: 3 },
    ]);
  });

  it("keeps the provenance-admitted reset source outside every live failure projection", () => {
    const source = createRuntimeStateResetRequiredError();
    expect(getRuntimeStateResetRequiredError(source)).toBe(source);
    expect(source).toMatchObject({
      code: runtimeStateResetRequiredCode,
      message: runtimeStateResetRequiredMessage,
    });
    expect(getRuntimeStateResetRequiredError(Object.freeze({
      name: source.name,
      code: source.code,
      message: source.message,
    }))).toBeUndefined();
    for (const registry of [
      coreErrorRegistry,
      runtimeErrorRegistry,
      walletErrorRegistry,
      chainErrorRegistry,
      tokenCatalogErrorRegistry,
      stockTokenTradeHistoryErrorRegistry,
      uniswapV2ErrorRegistry,
    ]) {
      expect(registry.values().some(({ code }) => code === runtimeStateResetRequiredCode as string)).toBe(false);
    }
    for (const mappings of [
      runtimeInterfaceErrorMappings,
      walletInterfaceErrorMappings,
      chainInterfaceErrorMappings,
      tokenCatalogInterfaceErrorMappings,
      accountAssetInterfaceErrorMappings,
      stockTokenTradeHistoryInterfaceErrorMappings,
      uniswapV2InterfaceErrorMappings,
    ]) {
      expect(mappings.values().some(({ code }) => code === runtimeStateResetRequiredCode as string)).toBe(false);
    }
    expect(normalizeRuntimeError(source).failure.error.code).toBe("internal_error");
  });

  it("projects one canonical application failure without trusting the public schema", () => {
    const failure = createApplicationFailure(runtimeErrorRegistry, "invalid_host");
    const expected = {
      type: "about:blank",
      title: "Invalid host",
      status: 400,
      code: "invalid_host",
      detail: "The request host is not allowed.",
      retryable: false,
      issues: [],
    };
    expect(toProblemDetails(failure)).toEqual(expected);
    expect(toProblemDetails(createRuntimeFailure("port_conflict")).detail)
      .toBe("The fixed Little John port is owned by an incompatible process.");
    expect(toProblemDetails(createRuntimeFailure("result_too_large"))).toMatchObject({
      status: 422,
      title: "Result too large",
      code: "result_too_large",
      detail: "The canonical result exceeds the supported size.",
      retryable: false,
    });
    const runtime = (problemDetailsSchema as unknown as { _zod: { run: unknown } })._zod;
    const original = runtime.run;
    try {
      runtime.run = () => ({ value: { forged: true }, issues: [] });
      expect(toProblemDetails(failure)).toEqual(expected);
    } finally { runtime.run = original; }
    expect(() => toProblemDetails({
      ...failure,
      error: { ...failure.error, message: "forged provider detail" },
    })).toThrow("authority");
  });

  it("preserves the exact canonical issue array through Problem Details admission", () => {
    const issues = Array.from({ length: 65 }, (_, index) => fieldIssueSchema.parse({
      path: `/fields/${String(index).padStart(2, "0")}`,
      code: "invalid_value",
      message: "The field value is invalid.",
    }));
    const failure = createApplicationFailure(
      runtimeErrorRegistry,
      "invalid_host",
      [...issues].reverse(),
    );
    const problem = toProblemDetails(failure);

    expect(failure.error.issues).toEqual(issues.slice(0, 64));
    expect(problem.issues).toEqual(failure.error.issues);
    expect(problemDetailsSchema.parse(problem)).toEqual(problem);
    expect(problemDetailsSchema.safeParse({ ...problem, issues }).success).toBe(false);
  });

  it("extends mappings only through the exact direct application-error lineage", () => {
    const childErrors = runtimeErrorRegistry.extend([{
      code: "wallet_test_failure",
      category: "wallet",
      message: "The wallet test failed.",
      retryable: false,
    }]);
    const childMappings = runtimeInterfaceErrorMappings.extend(childErrors, [{
      code: "wallet_test_failure",
      httpStatus: 409,
      problemTitle: "Wallet test failure",
      cliExitCode: 5,
    }]);
    assertDirectInterfaceErrorMappingRegistryExtension(runtimeInterfaceErrorMappings, childMappings);
    expect(toProblemDetails(createApplicationFailure(childErrors, "wallet_test_failure"), childMappings).status).toBe(409);

    const siblingErrors = runtimeErrorRegistry.extend([{
      code: "wallet_sibling_failure",
      category: "wallet",
      message: "The sibling wallet test failed.",
      retryable: false,
    }]);
    expect(() => childMappings.extend(siblingErrors, [{
      code: "wallet_sibling_failure",
      httpStatus: 409,
      problemTitle: "Sibling wallet test failure",
      cliExitCode: 5,
    }])).toThrow("ancestry");
  });

  it("normalizes unknown exceptions without retaining their payload", () => {
    const secret = "secret-provider-payload";
    const normalized = normalizeRuntimeError(new Error(secret));
    expect(normalized).toBeInstanceOf(RuntimeOperationError);
    expect(normalized.failure.error).toMatchObject({
      code: "internal_error",
      message: "The request could not be completed.",
    });
    expect(JSON.stringify(normalized)).not.toContain(secret);
    expect(JSON.stringify(normalized)).not.toContain("stack");
  });
});
