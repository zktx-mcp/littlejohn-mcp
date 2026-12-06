import {createRobinhoodExchangeDeployment, type RobinhoodExchangeDependencies} from "../../src/protocols/uniswap-v4/robinhood-execution.js";
import {createReviewApplication} from "../../src/review/application.js";
import type {ReceiptInspectionDependencies} from "../../src/receipt-activity/inspection.js";
import {walletBoundAccountReferenceSchema} from "../../src/wallet/bound-account-contract.js";
import { vi } from "vitest";
import {activeWalletFixturePort} from "../wallet/account-fixture.js";
import {ObservationAuthorityRegistry, createCanonicalClock, createCapabilityInvocationAuthority, createObservationAuthority, createObservationAuthorityIssuer, parseHash32, parseHexBytes, parseUnsignedDecimal, parseUtcTimestamp, sourceReferenceSchema} from "../../src/core/index.js";
import {contractAnalysisSchema, createContractAnalysisSourceClaim} from "../../src/intelligence/analysis-contract.js";
import {dynamicFeeRequestCommitment} from "../../src/evm/transaction-request.js";
import {keccak256FromHex} from "../../src/evm/keccak256.js";
import {parseEvmAddress, parseEvmChainId, type EvmAddress} from "../../src/evm/identities.js";
import {requiredErc8056ObservationSchema} from "../../src/evm/token-standards.js";
import {walletConnectionDataSchema} from "../../src/wallet/connection-contract.js";
import { createChainInvocationLifecycle, createEvmAbiCodec, resolveConfiguredCanonicalBlock } from "../../src/chain/index.js";
import { normalizeRpcBlockAnchor, normalizeRpcTransaction } from "../../src/chain/normalization.js";
import { serializeDynamicFeeRequest } from "../../src/chain/transaction-reads.js";
import {
  assertCommittedOfficialAssetSnapshot, officialAssetSnapshotRevisionSchema, officialAssetSourceDefinition,
  stockFactoryAdmissionManifest, stockFactoryVerificationSchema,
} from "../../src/registry/index.js";
import { officialAssetCandidateListDigest, officialAssetMemberSetDigest } from "../../src/registry/official-asset-contract.js";
import {observeExchange, type ExchangeNetwork, type ExchangeSessionPorts} from "../../src/review/preparation.js";
import { exchangeObservationInputSchema, exchangeObservationResultSchema } from "../../src/review/observation-contract.js";
import { requestReviewLimits } from "../../src/review/request-limits.js";
import { ExchangeCoordinator, type ExchangeCoordinatorDependencies } from "../../src/review/coordinator.js";
import type { WalletRequestPort, WalletTransactionResponse } from "../../src/wallet/request-contract.js";
import type { ReceivedWalletTransaction, TransactionReceiptAdmissionPort, WalletReceiptReservation } from "../../src/receipt-activity/admission.js";
import { createReadyExchangeReview, exchangeDirectDecisionSchema, exchangeReviewSchema } from "../../src/review/contracts.js";
import { createRequestReviewMaterialStore } from "../../src/runtime/request-review-material.js";
import { createUniswapV4Evm } from "../../src/protocols/uniswap-v4/evm.js";
import { walletSessionRequirements } from "../../src/wallet/session-requirements.js";
import { uniswapV4PoolCatalog, uniswapV4ContractAddresses } from "../../src/protocols/uniswap-v4/client.js";
import { uniswapV4RequiredContractFunctions } from "../../src/protocols/uniswap-v4/contract-profile.js";

import { nativeAssetUnitDefinition } from "../../src/registry/native-asset.js";
const unsupported = async (): Promise<never> => { throw new Error("Unexpected fixture port."); };
const word = (value: bigint) => parseHexBytes(`0x${value.toString(16).padStart(64, "0")}`);
export interface FixtureRpcHeader {
  number: string;
  hash: string;
  timestamp: string;
  parentHash?: string;
}
export const createExchangeFixture = (
  kind: "swap" | "erc20_approval" | "permit2_approval" = "swap", largeSession = false, topicDigest = "A".repeat(43),
  sourceSymbol?: string,
) => {
  let now = "2026-09-08T00:00:01.000Z";
  const clock = createCanonicalClock(() => now);
  const chainId = parseEvmChainId("eip155:4663");
  const originalSeconds = Date.parse("2026-09-08T00:00:00.000Z") / 1000;
  let head: FixtureRpcHeader = { number: "0x64", hash: `0x${"ab".repeat(32)}`, timestamp: "0x" + originalSeconds.toString(16) };
  const headers = new Map([[head.number, head]]);
  let block = normalizeRpcBlockAnchor(head, chainId);
  function setHead(header: FixtureRpcHeader) {
    block = normalizeRpcBlockAnchor(header, chainId);
    head = header;
    headers.set(header.number, header);
  }
  const blockRequest = vi.fn(async (method: string, params: readonly unknown[]) => {
    if (method === "eth_chainId") return "0x1237";
    if (method !== "eth_getBlockByNumber" || typeof params[0] !== "string") throw new Error("Unexpected block lookup.");
    return params[0] === "latest" ? head : headers.get(params[0]) ?? null;
  });
  const pool = uniswapV4PoolCatalog[0]!;
  const account = parseEvmAddress(`0x${"12".repeat(20)}`);
  const member = { status: "active" as const, assetUid: parseHash32(`0x${"34".repeat(32)}`), contractAddress: pool.stockTokenAddress,
    ...(sourceSymbol === undefined ? {} : {sourceSymbol}) };
  let snapshot = assertCommittedOfficialAssetSnapshot({
    sourceUri: officialAssetSourceDefinition.sourceUri, sourceObservedAt: parseUtcTimestamp(now),
    rawResponseDigest: parseHash32(`0x${"56".repeat(32)}`), memberSetDigest: officialAssetMemberSetDigest([member]),
    candidateListDigest: officialAssetCandidateListDigest([member]), chainId: block.chainId,
    members: [member], revision: officialAssetSnapshotRevisionSchema.parse(Buffer.alloc(16, 1).toString("base64url")), updatedAt: parseUtcTimestamp(now),
  });
  const rpc = createObservationAuthority({ clock, sourceClass: "chain_rpc", owner: "Test RPC", reference: sourceReferenceSchema.parse({ kind: "public", sourceId: "rpc", uri: "https://rpc.example/" }) });
  const api = createObservationAuthority({ clock, sourceClass: "web_api", owner: "Robinhood", reference: sourceReferenceSchema.parse({ kind: "public", sourceId: officialAssetSourceDefinition.sourceId, uri: officialAssetSourceDefinition.sourceUri }) });
  const wallet = createObservationAuthority({ clock, sourceClass: "wallet_session", owner: "WalletConnect session", reference: sourceReferenceSchema.parse({ kind: "wallet_session", sourceId: `wallet-session:${topicDigest}`, topicDigest }) });
  const source = createObservationAuthorityIssuer({ clock, sourceClass: "contract_verification_service", owner: "Sourcify", referenceKind: "public", sourceId: "sourcify-v2" });
  const nativeUnitAuthority = createObservationAuthority({ clock, sourceClass: "official_document", owner: "Native asset definition",
    reference: sourceReferenceSchema.parse({ kind: "public", sourceId: "native-ether-definition", uri: nativeAssetUnitDefinition.chainSource }) });
  const sources = new ObservationAuthorityRegistry(clock, [rpc, api, wallet, source.registration, nativeUnitAuthority]);
  const identifiers = Array.from({ length: 64 }, (_, index) => `${'"'.repeat(62)}${String(index).padStart(2, "0")}`);
  const connection = walletConnectionDataSchema.parse({
    status: "connected", connectionId: `wallet-session:${topicDigest}`, namespaces: [{key: "eip155", accounts: [`${block.chainId}:${account}`],
    methods: largeSession ? [...identifiers.slice(0, 63), "eth_sendTransaction"].sort() : ["eth_sendTransaction"],
    events: largeSession ? [...identifiers.slice(0, 62), ...walletSessionRequirements.requiredEvents].sort() : [...walletSessionRequirements.requiredEvents]}], expiresAt: "2026-09-09T00:00:00.000Z",
  });
  const session = { sourceId: `wallet-session:${topicDigest}`, candidateId: "candidate", topicDigest, observationAuthority: wallet };
  let revision = parseUnsignedDecimal("1");
  let permissionRevision = parseUnsignedDecimal("1");
  const chain = createChainInvocationLifecycle(new AbortController().signal);
  const codec = createEvmAbiCodec();
  const evm = createUniswapV4Evm(codec);
  const addresses = { input_token: pool.poolKey.currency0 === pool.stockTokenAddress ? pool.poolKey.currency1 : pool.poolKey.currency0, output_token: pool.stockTokenAddress, permit2: uniswapV4ContractAddresses.permit2, pool_manager: uniswapV4ContractAddresses.poolManager, quoter: uniswapV4ContractAddresses.quoter, router: uniswapV4ContractAddresses.router, state_view: uniswapV4ContractAddresses.stateView };
  const code = { bytecode: parseHexBytes("0x6000"), identity: { byteLength: parseUnsignedDecimal("2"), codeHash: parseHash32(keccak256FromHex("0x6000")) } };
  const inspect = vi.fn(async (_context: unknown, _block: unknown, address: EvmAddress) => {
    const role = Object.entries(addresses).find(([, value]) => value === address)![0] as keyof typeof addresses;
    const implementation = parseEvmAddress(`0x${"78".repeat(20)}`);
    const proxied = role === "input_token" || role === "output_token";
    const analysis = contractAnalysisSchema.parse({
      chainId: block.chainId, target: address, block, targetRuntimeCode: code.identity,
      proxy: proxied ? { status: "resolved", method: "eip1967_implementation", implementation, implementationRuntimeCode: code.identity, admin: { status: "not_present" } } : { status: "no_supported_proxy_observed" },
      sources: proxied ? [{ role: "target", address, status: "no_record_observed" }, { role: "implementation", address: implementation, status: "exact_match" }] : [{ role: "target", address, status: "exact_match" }],
      declaredFunctions: { status: "observed", signatures: uniswapV4RequiredContractFunctions[role] },
      controls: { owner: { status: "not_declared" }, paused: { status: "not_declared" }, defaultAdmins: { status: "not_declared" } },
    });
    return {
      analysis, targetRuntimeCode: code,
      sourceObservations: analysis.sources.map((entry) => {
        const reference = sourceReferenceSchema.parse({ kind: "public", sourceId: "sourcify-v2", uri: `https://sourcify.example/${entry.address}` });
        if (reference.kind !== "public") throw new Error("Fixture source is not public.");
        return { ...entry, reference, observationAuthority: source.issue(reference), claim: createContractAnalysisSourceClaim(analysis, entry.role) };
      }),
    };
  });
  const readsCall = vi.fn(async (_context: unknown, _block: unknown, call: { to: EvmAddress; data: string }) => {
    let value;
    if (call.to === addresses.state_view) value = codec.encodeParameters([{ type: "uint160" }, { type: "int24" }, { type: "uint24" }, { type: "uint24" }], [1n << 96n, 0, 0, pool.poolKey.fee]);
    else if (call.to === addresses.quoter) value = codec.encodeParameters([{ type: "uint256" }, { type: "uint256" }], [20n, 15_000n]);
    else if (call.to === addresses.permit2) value = codec.encodeParameters([{ type: "uint160" }, { type: "uint48" }, { type: "uint48" }], [kind === "swap" ? 10n : 0n, 2_000_000_000, 0]);
    else if (call.data.startsWith("0xdd62ed3e")) value = word(kind === "erc20_approval" ? 0n : 10n);
    else if (call.data.startsWith("0x70a08231")) value = word(100n);
    else throw new Error("Unexpected token read.");
    return { status: "observed" as const, value };
  });
  const estimate = vi.fn(async () => "100000");
  const simulate = vi.fn(async () => ({ status: "returned" as const, data: kind === "erc20_approval" ? word(1n) : parseHexBytes("0x") }));
  const deps: FixturePreparation & {chainInvocations: typeof chain} = {
    clock, invocationAuthority: createCapabilityInvocationAuthority(clock, block.chainId), createInvocationPorts: () => ({ observations: sources }),
    activeWallet: activeWalletFixturePort(() => ({connection, connectionRevision: revision, sessionSource: session}), () => permissionRevision),
    chainInvocations: chain,
    officialAssets: { synchronize: async () => ({ status: "current", snapshot }), readStored: () => snapshot },
    officialAssetObservationAuthority: api,
    officialAssetReads: {
      verifyAtBlock: async () => ({ status: "verified", member, verification: stockFactoryVerificationSchema.parse({ assetUid: member.assetUid, contractAddress: member.contractAddress, block, proxyAddress: stockFactoryAdmissionManifest.proxyAddress, proxyCodeHash: stockFactoryAdmissionManifest.proxyCodeHash, implementationAddress: stockFactoryAdmissionManifest.implementationAddress, implementationCodeHash: stockFactoryAdmissionManifest.implementationCodeHash, tokenCodeHash: code.identity.codeHash }) }),
      verifyManyAtBlock: unsupported,
    },
    reads: {
      observationAuthority: rpc, resolveBlock: (context, selector) => resolveConfiguredCanonicalBlock({
        context, selector, chainId, rpc: { request: blockRequest },
      }), call: readsCall,
      readTokenDecimals: async () => ({ status: "observed", value: parseUnsignedDecimal("0") }),
      readTokenDisplayScaling: async (_context, _block, token) => requiredErc8056ObservationSchema.parse({
        asset: { kind: "erc20", chainId: block.chainId, address: token }, block,
        erc165: { standardId: "erc165", status: "supported" },
        erc8056: { standardId: "erc8056", status: "supported" },
        pendingMultiplier: { standardId: "erc8056_pending_multiplier", status: "supported" },
        values: { currentMultiplier: "2000000000000000000", pendingMultiplier: "0", pendingEffectiveAt: "0" },
      }),
      inspectContractExecution: inspect, inspectContract: unsupported, readRuntimeCode: unsupported,
      recordConfiguredChain: () => { throw new Error("Unexpected configured-chain evidence call."); },
    },
    transactions: { observationAuthority: rpc, balance: async () => "1000000000", nonce: async () => ({ confirmed: "1", pending: "1" }), estimateGas: estimate, simulate, readTransaction: unsupported, finality: unsupported }, evm,
  };
  const input = exchangeObservationInputSchema.parse({
    operationId: Buffer.alloc(32, 1).toString("base64url"), createdAt: now, actionExpiresAt: "2026-09-08T00:05:00.000Z",
    request: { account: { kind: "address", address: account }, stockTokenAddress: member.contractAddress, direction: "buy", poolId: pool.poolId,
      conditions: { basis: "sent", inputRelation: "equal", inputAmount: "10", outputRelation: "at_least", outputAmount: "19" },
      fees: { maxFeePerGas: "10", maxPriorityFeePerGas: "1" }, deadline: "2026-09-08T00:05:00.000Z" },
  });
  return { deps, input, get permission() { return walletBoundAccountReferenceSchema.parse({connectionId: session.sourceId, account: {chainId: block.chainId, address: account}, requiredMethods: ["eth_sendTransaction"], permissionRevision}); }, inspect, estimate, simulate, readsCall, codec, nativeUnitAuthority, invocationPorts: { observations: sources },
    setTime(value: string) {now = value;},
    setListingStatus(status: "inactive" | "unspecified") {
      const members = [{...member, status}];
      snapshot = assertCommittedOfficialAssetSnapshot({...snapshot, members,
        revision: officialAssetSnapshotRevisionSchema.parse(Buffer.alloc(16, 2).toString("base64url")),
        memberSetDigest: officialAssetMemberSetDigest(members), candidateListDigest: officialAssetCandidateListDigest(members)});
    },
    setHead, blockRequest,
    advanceBlock: () => {
      now = "2026-09-08T00:00:02.000Z";
      setHead({ number: "0x65", hash: `0x${"cd".repeat(32)}`, parentHash: block.blockHash,
        timestamp: "0x" + (originalSeconds + 1).toString(16) });
    },
    expire: () => { now = "2026-09-08T00:05:00.000Z"; },
    replaceConnection: () => { revision = parseUnsignedDecimal("2"); permissionRevision = parseUnsignedDecimal("2"); }, close: () => chain.close() };
};

type FixturePreparation = RobinhoodExchangeDependencies & ExchangeSessionPorts &
  Pick<ExchangeNetwork, "chainInvocations" | "invocationAuthority" | "createInvocationPorts">;

function fixtureExecution(preparation: FixturePreparation): ExchangeNetwork {
  const deployment = createRobinhoodExchangeDeployment(preparation);
  return {chainId: deployment.chainId, deployment, chainInvocations: preparation.chainInvocations, reads: preparation.reads, invocationAuthority: preparation.invocationAuthority,
    createInvocationPorts: preparation.createInvocationPorts};
}

export function observeFixtureExchange(preparation: FixturePreparation, input: Parameters<typeof observeExchange>[2],
  signal: AbortSignal, permission: Parameters<typeof observeExchange>[4]) {
  return observeExchange(preparation, fixtureExecution(preparation), input, signal, permission);
}

export function createFixtureCoordinator(input: Pick<ExchangeCoordinatorDependencies, "wallet" | "materials"> & {
  preparation: FixturePreparation; receipts: TransactionReceiptAdmissionPort;
}) {
  const scope = {...fixtureExecution(input.preparation), receipts: input.receipts};
  return new ExchangeCoordinator({clock: input.preparation.clock, activeWallet: input.preparation.activeWallet,
    materials: input.materials, wallet: input.wallet, networks: new Map([[scope.chainId, scope]])});
}

export function createFixtureReviewApplication(input: {
  preparation: FixturePreparation; codec: ReceiptInspectionDependencies["codec"];
  nativeUnitAuthority: ReceiptInspectionDependencies["nativeUnitAuthority"];
  receiptInvocationPorts: ReceiptInspectionDependencies["chain"]["invocationPorts"];
} & Pick<Parameters<typeof createReviewApplication>[0], "walletRequests" | "signingCodec" | "ledger">) {
  const execution = fixtureExecution(input.preparation);
  return createReviewApplication({
    clock: input.preparation.clock, activeWallet: input.preparation.activeWallet,
    signingCodec: input.signingCodec, walletRequests: input.walletRequests, ledger: input.ledger,
    networks: [{codec: input.codec, nativeUnitAuthority: input.nativeUnitAuthority, execution,
      chain: {...input.preparation, invocationPorts: input.receiptInvocationPorts}}],
  });
}
