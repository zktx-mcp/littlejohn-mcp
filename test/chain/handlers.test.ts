import {readRuntimeConfiguration} from "../../src/runtime/configuration.js";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  createErc20CallEncoder,
  eip1967StorageSlots,
  type Erc20CallEncoder,
} from "../../src/chain/evm-standard.js";
import { ChainRpcError } from "../../src/chain/rpc.js";
import {
  createAddressTargetResolver,
  requireAvailableAddressTarget,
  sameResolvedAddressTarget,
} from "../../src/chain/address-target.js";
import {accountBalanceCapability} from "../../src/account-assets/balance-capability.js";
import {addressInspectCapability, chainStatusCapability, transactionInspectCapability} from "../../src/chain/read-contracts.js";
import {erc20TransferTopic0} from "../../src/evm/erc20-events.js";
import {keccak256FromHex} from "../../src/evm/keccak256.js";
import {parseCapabilityDataAt, parseCapabilitySuccess, parseHash32, parseUnsignedDecimal, type Hash32} from "../../src/core/index.js";
import {parseEvmAddress, parseEvmChainId, type EvmAddress} from "../../src/evm/identities.js";
import {walletConnectionCapability} from "../../src/wallet/connection-capability.js";
import {
  ScriptedRpc,
  activeWallet,
  connectedWallet,
  configuredChainId,
  createChainHandlerHarness,
  disconnectedWallet,
  handlerEvaluationTime,
  rpcFailure,
  rpcValue,
  type ChainHandlerHarness,
  type RpcStep,
} from "./handler-harness.js";

const account = parseEvmAddress(`0x${"11".repeat(20)}`);
const recipient = parseEvmAddress(`0x${"22".repeat(20)}`);
const contract = parseEvmAddress(`0x${"33".repeat(20)}`);
const token = parseEvmAddress(`0x${"44".repeat(20)}`);
const secondToken = parseEvmAddress(`0x${"45".repeat(20)}`);
const implementation = parseEvmAddress(`0x${"46".repeat(20)}`);
const transferFrom = parseEvmAddress(`0x${"55".repeat(20)}`);
const transferTo = parseEvmAddress(`0x${"66".repeat(20)}`);
const transactionHash = parseHash32(`0x${"77".repeat(32)}`);
const blockHash = parseHash32(`0x${"88".repeat(32)}`);
const blockReference = Object.freeze({ blockHash, requireCanonical: true as const });

const largeDecimal = "9007199254740993" as const;
const largeQuantity = "0x20000000000001" as const;
const blockTimestamp = "0x65a00000" as const;
const expectedBlockTimestamp = new Date(Number(BigInt(blockTimestamp) * 1_000n)).toISOString();

const block = (
  number: string = largeQuantity,
  hash: Hash32 = blockHash,
) => ({
  number,
  hash,
  timestamp: blockTimestamp,
  transactions: [`0x${"01".repeat(32)}`, `0x${"02".repeat(32)}`, transactionHash],
});

const abiWord = (value: bigint): `0x${string}` => `0x${value.toString(16).padStart(64, "0")}`;

const indexedAddress = (address: EvmAddress): Hash32 =>
  parseHash32(`0x${address.slice(2).padStart(64, "0")}`);

const pendingTransaction = () => ({
  hash: transactionHash,
  from: account,
  to: recipient,
  value: largeQuantity,
  input: "0x1234",
  nonce: largeQuantity,
  gas: largeQuantity,
  type: "0x2",
  chainId: "0x1237",
  accessList: [],
  maxFeePerGas: largeQuantity,
  maxPriorityFeePerGas: "0x1",
  blockNumber: null,
  blockHash: null,
  transactionIndex: null,
});

const includedTransaction = () => ({
  hash: transactionHash,
  from: account,
  to: recipient,
  value: largeQuantity,
  input: "0x",
  nonce: "0x1",
  gas: "0x5208",
  type: "0x0",
  gasPrice: largeQuantity,
  blockNumber: "0x10",
  blockHash,
  transactionIndex: "0x2",
});

const includedReceipt = () => ({
  transactionHash,
  from: account,
  to: recipient,
  type: "0x0",
  transactionIndex: "0x2",
  blockNumber: "0x10",
  blockHash,
  status: "0x1",
  cumulativeGasUsed: largeQuantity,
  gasUsed: "0x5208",
  effectiveGasPrice: largeQuantity,
  contractAddress: null,
  logs: [{
    address: token,
    topics: [erc20TransferTopic0, indexedAddress(transferFrom), indexedAddress(transferTo)],
    data: abiWord(BigInt(largeDecimal)),
    logIndex: "0x1",
    transactionIndex: "0x2",
    transactionHash,
    blockNumber: "0x10",
    blockHash,
    removed: false,
  }],
});

let encoder: Erc20CallEncoder;
const openHarnesses: ChainHandlerHarness[] = [];

beforeAll(async () => {
  encoder = await createErc20CallEncoder();
});

afterEach(async () => {
  const current = openHarnesses.splice(0);
  await Promise.all(current.map((item) => item.close()));
});

const createHarness = (
  steps: readonly RpcStep[],
  wallet = disconnectedWallet(),
  network?: Parameters<typeof createChainHandlerHarness>[0]["network"],
): ChainHandlerHarness => {
  const created = createChainHandlerHarness({ rpc: new ScriptedRpc(steps), encoder, wallet, ...(network && {network}) });
  openHarnesses.push(created);
  return created;
};

function expectSuccess<Value extends { readonly ok: boolean }>(
  value: Value,
): asserts value is Extract<Value, { ok: true }> {
  if (!value.ok) expect.fail(`Expected capability success, received ${JSON.stringify(value)}.`);
  expect(value.ok).toBe(true);
}

async function inspectIncluded(
  chain: "robinhood" | "ethereum", transaction: object, receipt: object,
) {
  const configuration = readRuntimeConfiguration({LITTLEJOHN_MCP_ETHEREUM_RPC_URL: "https://ethereum.example"});
  const network = chain === "robinhood" ? configuration.rpc : configuration.ethereumRpc!;
  const chainId = chain === "robinhood" ? "0x1237" : "0x1";
  const service = createHarness([
    rpcValue("eth_chainId", chainId),
    rpcValue("eth_getTransactionByHash", {...transaction, chainId}),
    rpcValue("eth_getTransactionReceipt", receipt),
    rpcValue("eth_getBlockByHash", block("0x10")),
  ], disconnectedWallet(), network);
  return service.invoke(transactionInspectCapability, {transactionHash, chainId: network.chain.chainId});
}

describe("Robinhood Chain read handlers", () => {
  it("owns explicit resolution and complete active target continuity", async () => {
    const explicit = (await createAddressTargetResolver({
      chainId: configuredChainId,
      activeWallet: Object.freeze({
        capture(): never { throw new Error("Explicit resolution read the Wallet."); },
        resolveAccount(): never { throw new Error("Explicit resolution read the Wallet."); },
        validateBoundAccount(): never { throw new Error("Explicit resolution read the Wallet."); },
        assertBoundAccountCurrent(): never { throw new Error("Explicit resolution read the Wallet."); },
      }),
    }).resolve({ kind: "address", address: account }));
    expect(requireAvailableAddressTarget(explicit)).toMatchObject({
      target: { kind: "address", address: account },
      account: { chainId: configuredChainId, address: account },
      active: false,
    });

    const active = connectedWallet(account);
    const resolver = createAddressTargetResolver({
      chainId: configuredChainId,
      activeWallet: active.port,
    });
    const first = requireAvailableAddressTarget((await resolver.resolve({ kind: "active_wallet" })));
    const second = requireAvailableAddressTarget((await resolver.resolve({ kind: "active_wallet" })));
    expect(sameResolvedAddressTarget(first, second)).toBe(true);
    expect(first).toMatchObject({
      target: { kind: "active_wallet" },
      account: { chainId: configuredChainId, address: account },
      active: true,
      connectionRevision: "0",
      sessionSource: { sourceId: `wallet-session:${"A".repeat(43)}` },
    });
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.account)).toBe(true);

    const changedRevision = requireAvailableAddressTarget((await createAddressTargetResolver({
      chainId: configuredChainId,
      activeWallet: connectedWallet(account, configuredChainId, true, "1").port,
    }).resolve({ kind: "active_wallet" })));
    const changedSource = requireAvailableAddressTarget((await createAddressTargetResolver({
      chainId: configuredChainId,
      activeWallet: connectedWallet(account, configuredChainId, true, "0", "E").port,
    }).resolve({ kind: "active_wallet" })));
    const changedAccount = requireAvailableAddressTarget((await createAddressTargetResolver({
      chainId: configuredChainId,
      activeWallet: connectedWallet(recipient).port,
    }).resolve({ kind: "active_wallet" })));
    expect(sameResolvedAddressTarget(first, changedRevision)).toBe(false);
    expect(sameResolvedAddressTarget(first, changedSource)).toBe(false);
    expect(sameResolvedAddressTarget(first, changedAccount)).toBe(false);
    expect(sameResolvedAddressTarget(first, requireAvailableAddressTarget(explicit))).toBe(false);

    for (const connection of [
      { status: "unknown" as const, reason: "reconciling" as const },
      { status: "unresolved" as const, sessionCount: "2" },
      { status: "disconnected" as const, reason: "no_session" as const },
    ]) {
      const unavailable = (await createAddressTargetResolver({
        chainId: configuredChainId,
        activeWallet: activeWallet(Object.freeze({
          connection: parseCapabilityDataAt(
            walletConnectionCapability,
            connection,
            handlerEvaluationTime,
          ),
          connectionRevision: parseUnsignedDecimal("0"),
        })).port,
      }).resolve({ kind: "active_wallet" }));
      expect(unavailable).toMatchObject({
        status: "unavailable",
        failure: connection.status === "unknown" ? "runtime_state_unavailable" : connection.status === "unresolved" ? "wallet_session_unusable" : "wallet_not_connected",
      });
    }
  });

  it("checks the exact chain ID first and preserves block integers above 2^53", async () => {
    const service = createHarness([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getBlockByNumber", block()),
    ]);

    const result = await service.invoke(chainStatusCapability, {});
    expectSuccess(result);
    expect(result.evidence.sources.every((source) =>
      /^[A-Za-z0-9_-]{43}$/u.test(source.recordDigest))).toBe(true);
    expect(result.data).toEqual({
      chainId: configuredChainId,
      latestBlock: {
        chainId: configuredChainId,
        blockNumber: largeDecimal,
        blockHash,
        blockTimestamp: expectedBlockTimestamp,
      },
    });
    expect(service.rpc.calls).toEqual([
      { method: "eth_chainId", params: [] },
      { method: "eth_getBlockByNumber", params: ["latest", false] },
    ]);
    expect(service.rpc.remainingSteps).toBe(0);

    for (const incompatible of ["0x1", "0x01237", "0X1237", "4663", 4663, null]) {
      const mismatch = createHarness([rpcValue("eth_chainId", incompatible)]);
      const rejected = await mismatch.invoke(chainStatusCapability, {});
      expect(rejected).toMatchObject({ ok: false, error: { code: "source_inconsistent" } });
      expect(mismatch.rpc.calls).toEqual([{ method: "eth_chainId", params: [] }]);
    }
  });

  it("anchors address bytecode to the exact canonical block hash and computes exact code identity", async () => {
    const bytecode = "0x6001600055" as const;
    const emptyStorageWord = `0x${"00".repeat(32)}`;
    const service = createHarness([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getBlockByNumber", block()),
      rpcValue("eth_getCode", bytecode),
      rpcValue("eth_getStorageAt", emptyStorageWord),
      rpcValue("eth_getStorageAt", emptyStorageWord),
      rpcValue("eth_getStorageAt", emptyStorageWord),
    ]);

    const result = await service.invoke(addressInspectCapability, {
      target: { kind: "address", address: contract },
      block: { kind: "number", blockNumber: largeDecimal },
    });
    expectSuccess(result);
    expect(result.evidence.sources.every((source) =>
      /^[A-Za-z0-9_-]{43}$/u.test(source.recordDigest))).toBe(true);
    expect(result.data).toEqual({
      status: "runtime_code_observed",
      address: contract,
      block: {
        chainId: configuredChainId,
        blockNumber: largeDecimal,
        blockHash,
        blockTimestamp: expectedBlockTimestamp,
      },
      analysis: {
        chainId: configuredChainId,
        target: contract,
        block: {
          chainId: configuredChainId,
          blockNumber: largeDecimal,
          blockHash,
          blockTimestamp: expectedBlockTimestamp,
        },
        targetRuntimeCode: {
          byteLength: "5",
          codeHash: keccak256FromHex(bytecode),
        },
        proxy: { status: "no_supported_proxy_observed" },
        sources: [{
          role: "target",
          address: contract,
          status: "no_record_observed",
        }],
        declaredFunctions: {
          status: "unavailable",
          reason: "exact_abi_unavailable",
        },
        controls: {
          owner: { status: "unavailable", reason: "exact_abi_unavailable" },
          paused: { status: "unavailable", reason: "exact_abi_unavailable" },
          defaultAdmins: { status: "unavailable", reason: "exact_abi_unavailable" },
        },
      },
      runtimeCode: bytecode,
    });
    expect(result.evidence.conclusions.map((entry) => entry.id)).toEqual([
      "address_target_bound",
      "contract_controls_observed",
      "contract_deployment_observed",
      "contract_source_checked",
      "runtime_code_observed",
    ]);
    expect(service.contractSourceVerificationRequests()).toBe(1);
    expect(() => parseCapabilitySuccess(
      addressInspectCapability,
      { target: { kind: "address", address: contract }, block: { kind: "number", blockNumber: largeDecimal } },
      result,
    )).not.toThrow();
    const changedBytecode = "0x6002" as const;
    expect(() => parseCapabilitySuccess(
      addressInspectCapability,
      { target: { kind: "address", address: contract }, block: { kind: "number", blockNumber: largeDecimal } },
      {
        ...result,
        data: {
          ...result.data,
          runtimeCode: changedBytecode,
        },
      },
    )).toThrow();
    for (const source of result.evidence.sources) {
      expect(() => parseCapabilitySuccess(
        addressInspectCapability,
        { target: { kind: "address", address: contract }, block: { kind: "number", blockNumber: largeDecimal } },
        {
          ...result,
          evidence: {
            ...result.evidence,
            sources: result.evidence.sources.map((candidate) => candidate === source
              ? { ...candidate, recordDigest: "A".repeat(43) as typeof candidate.recordDigest }
              : candidate),
          },
        },
      )).toThrow();
    }
    expect(service.rpc.calls).toEqual([
      { method: "eth_chainId", params: [] },
      { method: "eth_getBlockByNumber", params: [largeQuantity, false] },
      { method: "eth_getCode", params: [contract, blockReference] },
      {
        method: "eth_getStorageAt",
        params: [contract, eip1967StorageSlots.implementation, blockReference],
      },
      {
        method: "eth_getStorageAt",
        params: [contract, eip1967StorageSlots.beacon, blockReference],
      },
      {
        method: "eth_getStorageAt",
        params: [contract, eip1967StorageSlots.admin, blockReference],
      },
    ]);
  });

  it("returns empty runtime code as an exact Address success without dependent analysis", async () => {
    const service = createHarness([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getBlockByNumber", block()),
      rpcValue("eth_getCode", "0x"),
    ]);
    const input = {
      target: { kind: "address" as const, address: account },
      block: { kind: "number" as const, blockNumber: largeDecimal },
    };

    const result = await service.invoke(addressInspectCapability, input);
    expectSuccess(result);
    expect(result.data).toEqual({
      status: "no_runtime_code_observed",
      address: account,
      block: {
        chainId: configuredChainId,
        blockNumber: largeDecimal,
        blockHash,
        blockTimestamp: expectedBlockTimestamp,
      },
      runtimeCode: "0x",
    });
    expect(result.evidence.conclusions.map((entry) => entry.id)).toEqual([
      "address_target_bound",
      "no_runtime_code_observed",
    ]);
    expect(result.evidence.sources.map((entry) => entry.purpose).sort()).toEqual([
      "address_runtime_code",
      "address_target",
      "chain_id",
    ]);
    expect(result.evidence.sources.some((entry) =>
      entry.sourceClass === "contract_verification_service")).toBe(false);
    expect(service.contractSourceVerificationRequests()).toBe(0);
    expect(result.warnings).toEqual([]);
    expect(() => parseCapabilitySuccess(addressInspectCapability, input, result)).not.toThrow();
    expect(service.rpc.calls).toEqual([
      { method: "eth_chainId", params: [] },
      { method: "eth_getBlockByNumber", params: [largeQuantity, false] },
      { method: "eth_getCode", params: [account, blockReference] },
    ]);
    expect(service.rpc.remainingSteps).toBe(0);
    expect(service.wallet.captures()).toBe(0);
  });

  it("captures an active Address target once and binds its Wallet source", async () => {
    const wallet = connectedWallet(account);
    const service = createHarness([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getBlockByNumber", block()),
      rpcValue("eth_getCode", "0x"),
    ], wallet);
    const input = {
      target: { kind: "active_wallet" as const },
      block: { kind: "latest" as const },
    };

    const result = await service.invoke(addressInspectCapability, input);
    expectSuccess(result);
    expect(result.data).toMatchObject({
      status: "no_runtime_code_observed",
      address: account,
      runtimeCode: "0x",
    });
    expect(result.evidence.sources.map((entry) => entry.purpose).sort()).toEqual([
      "active_wallet_address",
      "address_runtime_code",
      "chain_id",
    ]);
    expect(result.evidence.sources.find((entry) =>
      entry.purpose === "active_wallet_address")?.sourceClass).toBe("wallet_session");
    expect(wallet.captures()).toBe(1);

    const otherChain = connectedWallet(account, parseEvmChainId("eip155:1"));
    const rejectedService = createHarness([], otherChain);
    const rejected = await rejectedService.invoke(addressInspectCapability, input);
    expect(rejected).toMatchObject({
      ok: false,
      error: { code: "wallet_account_unavailable" },
    });
    expect(otherChain.captures()).toBe(1);
    expect(rejectedService.rpc.calls).toEqual([]);

    const sourceLess = connectedWallet(account, configuredChainId, false);
    const sourceLessService = createHarness([], sourceLess);
    const sourceLessResult = await sourceLessService.invoke(addressInspectCapability, input);
    expect(sourceLessResult).toMatchObject({
      ok: false,
      error: { code: "runtime_state_unavailable" },
    });
    expect(sourceLess.captures()).toBe(1);
    expect(sourceLessService.rpc.calls).toEqual([]);
  });

  it("records both proxy source URIs under one source service and rejects split RPC identity", async () => {
    const targetBytecode = "0x6000" as const;
    const implementationBytecode = "0x6001" as const;
    const emptyStorageWord = `0x${"00".repeat(32)}`;
    const implementationStorageWord = `0x${"00".repeat(12)}${implementation.slice(2)}`;
    const service = createHarness([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getBlockByNumber", block()),
      rpcValue("eth_getCode", targetBytecode),
      rpcValue("eth_getStorageAt", implementationStorageWord),
      rpcValue("eth_getStorageAt", emptyStorageWord),
      rpcValue("eth_getStorageAt", emptyStorageWord),
      rpcValue("eth_getCode", implementationBytecode),
      rpcValue("eth_getStorageAt", emptyStorageWord),
      rpcValue("eth_getStorageAt", emptyStorageWord),
      rpcValue("eth_getStorageAt", emptyStorageWord),
    ]);

    const input = {
      target: { kind: "address" as const, address: contract },
      block: { kind: "number" as const, blockNumber: largeDecimal },
    };
    const result = await service.invoke(addressInspectCapability, input);
    expectSuccess(result);
    if (result.data.status !== "runtime_code_observed") {
      throw new TypeError("Expected a code-bearing Address result.");
    }
    expect(result.data.analysis).toMatchObject({
      proxy: {
        status: "resolved",
        method: "eip1967_implementation",
        implementation,
      },
      sources: [
        { role: "target", address: contract, status: "no_record_observed" },
        { role: "implementation", address: implementation, status: "no_record_observed" },
      ],
    });
    const verificationSources = result.evidence.sources.filter(
      (source) => source.sourceClass === "contract_verification_service",
    );
    expect(verificationSources).toHaveLength(2);
    expect(new Set(verificationSources.map((source) => source.owner))).toEqual(new Set(["Sourcify"]));
    expect(new Set(verificationSources.map((source) => source.reference.sourceId)))
      .toEqual(new Set(["sourcify-v2"]));
    expect(new Set(verificationSources.map((source) =>
      source.reference.kind === "public" ? source.reference.uri : null))).toEqual(new Set([
      `https://sourcify.example/contract/${contract}`,
      `https://sourcify.example/contract/${implementation}`,
    ]));
    expect(() => parseCapabilitySuccess(addressInspectCapability, input, result)).not.toThrow();
    expect(service.rpc.calls.filter(({ method, params }) =>
      method === "eth_getStorageAt" && params[0] === implementation)).toEqual([
        {
          method: "eth_getStorageAt",
          params: [implementation, eip1967StorageSlots.implementation, blockReference],
        },
        {
          method: "eth_getStorageAt",
          params: [implementation, eip1967StorageSlots.beacon, blockReference],
        },
        {
          method: "eth_getStorageAt",
          params: [implementation, eip1967StorageSlots.admin, blockReference],
        },
      ]);

    const verificationUris = verificationSources.map((source) => {
      if (source.reference.kind !== "public") {
        throw new Error("Expected a public source-verification reference.");
      }
      return source.reference.uri;
    });
    expect(() => parseCapabilitySuccess(addressInspectCapability, input, {
      ...result,
      evidence: {
        ...result.evidence,
        sources: result.evidence.sources.map((source) =>
          source.sourceClass === "contract_verification_service"
            ? { ...source, owner: "changed_owner" }
            : source),
      },
    })).toThrow("record");
    expect(() => parseCapabilitySuccess(addressInspectCapability, input, {
      ...result,
      evidence: {
        ...result.evidence,
        sources: result.evidence.sources.map((source) => {
          const index = verificationSources.indexOf(source);
          if (index < 0 || source.reference.kind !== "public") return source;
          return {
            ...source,
            reference: {
              ...source.reference,
              uri: verificationUris[verificationUris.length - 1 - index] as string,
            },
          };
        }),
      },
    })).toThrow("record");

    const rpcSources = result.evidence.sources.filter((source) => source.sourceClass === "chain_rpc");
    expect(rpcSources.length).toBeGreaterThan(1);
    const changedSource = rpcSources[0];
    expect(changedSource?.reference.kind).toBe("configured_rpc");
    if (changedSource === undefined || changedSource.reference.kind !== "configured_rpc") return;
    expect(() => parseCapabilitySuccess(addressInspectCapability, input, {
      ...result,
      evidence: {
        ...result.evidence,
        sources: result.evidence.sources.map((source) => source === changedSource
          ? {
              ...source,
              reference: {
                ...source.reference,
                publicOrigin: "https://different-rpc.example",
              },
            }
          : source),
      },
    })).toThrow("conflicting source identities");
    expect(() => parseCapabilitySuccess(addressInspectCapability, input, {
      ...result,
      evidence: {
        ...result.evidence,
        sources: result.evidence.sources.map((source) =>
          source.sourceClass === "chain_rpc" && source.reference.kind === "configured_rpc"
            ? {
                ...source,
                owner: "changed_owner",
                reference: {
                  ...source.reference,
                  publicOrigin: "https://different-rpc.example",
                },
              }
            : source),
      },
    })).toThrow("record");
    expect(service.rpc.remainingSteps).toBe(0);
  });

  it("rejects a self-referential implementation after one candidate storage inspection", async () => {
    const bytecode = "0x6000" as const;
    const emptyStorageWord = `0x${"00".repeat(32)}`;
    const selfImplementationWord = `0x${"00".repeat(12)}${contract.slice(2)}`;
    const service = createHarness([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getBlockByNumber", block()),
      rpcValue("eth_getCode", bytecode),
      rpcValue("eth_getStorageAt", selfImplementationWord),
      rpcValue("eth_getStorageAt", emptyStorageWord),
      rpcValue("eth_getStorageAt", emptyStorageWord),
      rpcValue("eth_getCode", bytecode),
      rpcValue("eth_getStorageAt", selfImplementationWord),
      rpcValue("eth_getStorageAt", emptyStorageWord),
      rpcValue("eth_getStorageAt", emptyStorageWord),
    ]);
    const input = {
      target: { kind: "address" as const, address: contract },
      block: { kind: "number" as const, blockNumber: largeDecimal },
    };
    const result = await service.invoke(addressInspectCapability, input);
    expectSuccess(result);
    if (result.data.status !== "runtime_code_observed") {
      throw new TypeError("Expected a code-bearing Address result.");
    }
    expect(result.data.analysis).toMatchObject({
      proxy: {
        status: "unresolved",
        reason: "implementation_terminality_unresolved",
        firstHop: {
          method: "eip1967_implementation",
          implementation: contract,
          implementationRuntimeCode: {
            byteLength: "2",
            codeHash: keccak256FromHex(bytecode),
          },
        },
        terminality: {
          status: "supported_proxy_marker_observed",
          method: "eip1967_implementation",
        },
      },
      sources: [{ role: "target", address: contract, status: "no_record_observed" }],
    });
    const verificationSources = result.evidence.sources.filter(
      (source) => source.sourceClass === "contract_verification_service",
    );
    expect(verificationSources).toHaveLength(1);
    expect(new Set(verificationSources.map((source) =>
      source.reference.kind === "public" ? source.reference.uri : null))).toEqual(new Set([
      `https://sourcify.example/contract/${contract}`,
    ]));
    expect(() => parseCapabilitySuccess(addressInspectCapability, input, result)).not.toThrow();
    expect(service.rpc.remainingSteps).toBe(0);
  });

  it("returns an exact pending transaction without requesting a receipt", async () => {
    const service = createHarness([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getTransactionByHash", pendingTransaction()),
    ]);

    const result = await service.invoke(transactionInspectCapability, { transactionHash });
    expectSuccess(result);
    expect(result.evidence.sources.every((source) =>
      /^[A-Za-z0-9_-]{43}$/u.test(source.recordDigest))).toBe(true);
    expect(result.data.value.raw).toBe(largeDecimal);
    expect(result.data.nonce).toBe(largeDecimal);
    expect(result.data.gasLimit.raw).toBe(largeDecimal);
    expect(result.data.fee).toMatchObject({
      kind: "dynamic",
      maxFeePerGas: { numerator: { raw: largeDecimal } },
      maxPriorityFeePerGas: { numerator: { raw: "1" } },
    });
    expect(result.data.accessList).toEqual({ kind: "entries", entries: [] });
    expect(result.data.inclusion).toEqual({ status: "pending" });
    expect(() => parseCapabilitySuccess(
      transactionInspectCapability,
      { transactionHash },
      result,
    )).not.toThrow();
    const chainIdSource = result.evidence.sources.find((source) => source.purpose === "chain_id");
    expect(chainIdSource).toBeDefined();
    if (chainIdSource === undefined) return;
    expect(() => parseCapabilitySuccess(
      transactionInspectCapability,
      { transactionHash },
      {
        ...result,
        data: {
          ...result.data,
          value: {
            ...result.data.value,
            quantityObservationId: chainIdSource.observationId,
          },
        },
      },
    )).toThrow();
    expect(() => parseCapabilitySuccess(
      transactionInspectCapability,
      { transactionHash },
      {
        ...result,
        data: {
          ...result.data,
          from: parseEvmAddress(`0x${"99".repeat(20)}`),
        },
      },
    )).toThrow("record");
    for (const source of result.evidence.sources) {
      expect(() => parseCapabilitySuccess(
        transactionInspectCapability,
        { transactionHash },
        {
          ...result,
          evidence: {
            ...result.evidence,
            sources: result.evidence.sources.map((candidate) => candidate === source
              ? { ...candidate, recordDigest: "A".repeat(43) as typeof candidate.recordDigest }
              : candidate),
          },
        },
      )).toThrow();
    }
    expect(service.rpc.calls).toEqual([
      { method: "eth_chainId", params: [] },
      { method: "eth_getTransactionByHash", params: [transactionHash] },
    ]);
  });

  it("returns not_found for a missing transaction without requesting dependent data", async () => {
    const service = createHarness([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getTransactionByHash", null),
    ]);

    const result = await service.invoke(transactionInspectCapability, { transactionHash });
    expect(result).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(service.rpc.calls).toEqual([
      { method: "eth_chainId", params: [] },
      { method: "eth_getTransactionByHash", params: [transactionHash] },
    ]);
    expect(service.rpc.remainingSteps).toBe(0);
  });

  it("fails closed on malformed or chain-mismatched transaction evidence without exposing it", async () => {
    const malformed = createHarness([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getTransactionByHash", { ...pendingTransaction(), from: "provider-secret" }),
    ]);
    const malformedResult = await malformed.invoke(transactionInspectCapability, { transactionHash });
    expect(malformedResult).toMatchObject({
      ok: false,
      error: { code: "source_inconsistent", message: "Required source evidence is inconsistent." },
    });
    expect(JSON.stringify(malformedResult)).not.toContain("provider-secret");

    const mismatch = createHarness([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getTransactionByHash", { ...pendingTransaction(), chainId: "0x1" }),
    ]);
    const mismatchResult = await mismatch.invoke(transactionInspectCapability, { transactionHash });
    expect(mismatchResult).toMatchObject({ ok: false, error: { code: "source_inconsistent" } });
  });

  it("preserves unsupported typed transaction identity while making interpretation unavailable", async () => {
    const service = createHarness([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getTransactionByHash", {
        ...pendingTransaction(),
        type: "0x3",
        chainId: "0x1237",
        accessList: [],
      }),
    ]);

    const result = await service.invoke(transactionInspectCapability, { transactionHash });
    expectSuccess(result);
    expect(result.data.type).toBe("3");
    expect(result.data.fee).toEqual({ kind: "unsupported", type: "3" });
    expect(result.warnings.map(({ code }) => code)).toContain("unsupported_transaction_type");
  });

  it.each([["0x2", "105000"], ["0x3", null]] as const)("reports a supported receipt total and withholds an unsupported total for %s", async (type, expected) => {
    const network = readRuntimeConfiguration({LITTLEJOHN_MCP_ETHEREUM_RPC_URL: "https://ethereum.example"}).ethereumRpc!;
    const service = createHarness([
      rpcValue("eth_chainId", "0x1"),
      rpcValue("eth_getTransactionByHash", {...includedTransaction(), type, chainId: "0x1", accessList: [],
        gasPrice: "0x5", maxFeePerGas: "0x6", maxPriorityFeePerGas: "0x1"}),
      rpcValue("eth_getTransactionReceipt", {...includedReceipt(), type, effectiveGasPrice: "0x5",
        ...(type === "0x3" ? {blobGasUsed: "0x20000", blobGasPrice: "0x2"} : {})}),
      rpcValue("eth_getBlockByHash", block("0x10")),
    ], disconnectedWallet(), network);
    const result = await service.invoke(transactionInspectCapability, {transactionHash, chainId: network.chain.chainId});
    expectSuccess(result);
    expect(result.data.inclusion).toMatchObject({status: "included", receipt: {
      totalNetworkFee: expected === null ? null : {raw: expected, asset: {kind: "native", chainId: network.chain.chainId}},
    }});
  });

  it.each([
    ["robinhood", "0x0", "0x3", "63000"],
    ["robinhood", "0x1", "0x3", "63000"],
    ["robinhood", "0x2", "0x3", "63000"],
    ["robinhood", "0x2", "0x0", "0"],
    ["robinhood", "0x2", "0x9", "189000"],
    ["robinhood", "0x0", "0xa", null],
    ["robinhood", "0x2", "0xa", null],
    ["ethereum", "0x0", "0x9", "189000"],
    ["ethereum", "0x2", "0x5", "105000"],
    ["ethereum", "0x0", "0x3", null],
    ["ethereum", "0x2", "0x3", null],
    ["ethereum", "0x2", "0xa", null],
  ] as const)("compares %s type %s fee terms with receipt price %s", async (chain, type, effectiveGasPrice, total) => {
    const tx = {...includedTransaction(), type, gasPrice: "0x9",
      ...(type === "0x0" ? {} : {accessList: []}),
      ...(type === "0x2" ? {maxFeePerGas: "0x9", maxPriorityFeePerGas: "0x5"} : {})};
    const result = await inspectIncluded(chain, tx, {...includedReceipt(), type, effectiveGasPrice});
    if (total === null) {
      expect(result).toMatchObject({ok: false, error: {code: "source_inconsistent"}});
      return;
    }
    expectSuccess(result);
    expect(result.data.fee).toMatchObject(type === "0x2"
      ? {kind: "dynamic", maxFeePerGas: {numerator: {raw: "9"}}, maxPriorityFeePerGas: {numerator: {raw: "5"}}}
      : {kind: "legacy", gasPrice: {numerator: {raw: "9"}}});
    expect(result.data.inclusion).toMatchObject({status: "included", receipt: {
      gasUsed: {raw: "21000"}, effectiveGasPrice: {numerator: {raw: BigInt(effectiveGasPrice).toString()}},
      totalNetworkFee: {raw: total},
    }});
  });

  it.each([
    ["0x0", contract, true],
    ["0x0", null, true],
    ["0x1", contract, true],
    ["0x1", null, false],
  ] as const)("binds CREATE status %s and reported address %s independently", async (status, contractAddress, admitted) => {
    const result = await inspectIncluded("robinhood", {...includedTransaction(), to: null, gasPrice: "0x1"},
      {...includedReceipt(), to: null, status, contractAddress, effectiveGasPrice: "0x1", logs: []});
    if (!admitted) {
      expect(result).toMatchObject({ok: false, error: {code: "source_inconsistent"}});
      return;
    }
    expectSuccess(result);
    expect(result.data.inclusion).toMatchObject({status: "included", receipt: {
      status: status === "0x0" ? "reverted" : "success",
      createdContract: contractAddress === null ? {kind: "none"} : {kind: "address", address: contractAddress},
      totalNetworkFee: {raw: "21000"},
    }});
  });

  it("binds an included receipt and canonical ERC-20 event to one exact block", async () => {
    const service = createHarness([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getTransactionByHash", includedTransaction()),
      rpcValue("eth_getTransactionReceipt", includedReceipt()),
      rpcValue("eth_getBlockByHash", block("0x10")),
    ]);

    const result = await service.invoke(transactionInspectCapability, { transactionHash });
    expectSuccess(result);
    expect(result.data.inclusion.status).toBe("included");
    if (result.data.inclusion.status !== "included") throw new TypeError("Expected included transaction.");
    expect(result.data.chainId).toBe(configuredChainId);
    expect(result.data.value.asset.chainId).toBe(configuredChainId);
    expect(result.data.inclusion.block.chainId).toBe(configuredChainId);
    expect(result.data.inclusion.receipt.effectiveGasPrice.numerator.asset.chainId)
      .toBe(configuredChainId);
    expect(result.data.inclusion.block).toMatchObject({ blockNumber: "16", blockHash });
    expect(result.data.inclusion.receipt.cumulativeGasUsed.raw).toBe(largeDecimal);
    expect(result.data.inclusion.receipt.effectiveGasPrice.numerator.raw).toBe(largeDecimal);
    expect(result.data.inclusion.receipt.logs).toHaveLength(1);
    expect(result.data.inclusion.receipt.logs[0]?.decodedEvent).toMatchObject({
      kind: "erc20_transfer",
      token,
      from: transferFrom,
      to: transferTo,
      amount: {
        asset: { kind: "erc20", chainId: configuredChainId, address: token },
        raw: largeDecimal,
        decimals: {
          status: "not_observed",
          scopeExclusionId: "transaction_event_decimals_not_observed",
        },
      },
    });
    expect(service.rpc.calls).toEqual([
      { method: "eth_chainId", params: [] },
      { method: "eth_getTransactionByHash", params: [transactionHash] },
      { method: "eth_getTransactionReceipt", params: [transactionHash] },
      { method: "eth_getBlockByHash", params: [blockHash, false] },
    ]);
  });

  it("keeps an explicit-address token failure partial and does not invent a decimals observation", async () => {
    const wallet = disconnectedWallet();
    const service = createHarness([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getBlockByNumber", block()),
      rpcFailure("eth_call", "chain_response_unavailable"),
    ], wallet);

    const result = await service.invoke(accountBalanceCapability, {
      account: { kind: "address", address: account },
      includeNative: false,
      tokens: [token],
      block: { kind: "latest" },
    });
    expectSuccess(result);
    expect(wallet.captures()).toBe(0);
    expect(result.data.tokens).toEqual([{
      asset: { kind: "erc20", chainId: configuredChainId, address: token },
      result: { status: "unavailable", errorCode: "chain_response_unavailable" },
    }]);
    expect(result.evidence.coverage.status).toBe("partial");
    expect(result.evidence.coverage.notApplicable).toEqual(["native_balance_observed"]);
    expect(result.evidence.coverage.unavailable).toEqual([`token_balance:${token}`]);
    expect(result.warnings.map(({ code }) => code)).toContain("partial_result");
    expect(result.evidence.sources.some(({ purpose }) => purpose === "token_decimals")).toBe(false);
    expect(service.rpc.calls).toEqual([
      { method: "eth_chainId", params: [] },
      { method: "eth_getBlockByNumber", params: ["latest", false] },
      {
        method: "eth_call",
        params: [{ to: token, data: encoder.balanceOf(account) }, blockReference],
      },
    ]);
  });

  it("preserves a raw token balance when its decimals call is unavailable", async () => {
    const service = createHarness([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getBlockByNumber", block()),
      rpcValue("eth_call", abiWord(BigInt(largeDecimal))),
      rpcFailure("eth_call", "source_unavailable"),
    ]);

    const result = await service.invoke(accountBalanceCapability, {
      account: { kind: "address", address: account },
      includeNative: false,
      tokens: [token],
      block: { kind: "latest" },
    });
    expectSuccess(result);
    const tokenResult = result.data.tokens[0]?.result;
    expect(tokenResult?.status).toBe("available");
    if (tokenResult?.status !== "available") throw new TypeError("Expected available raw token balance.");
    expect(tokenResult.amount.raw).toBe(largeDecimal);
    expect(tokenResult.amount.decimals).toMatchObject({ status: "unavailable", reason: "missing" });
    expect(result.warnings.map(({ code }) => code)).toContain("decimals_unavailable");
    expect(result.evidence.sources.some(({ purpose }) => purpose === "token_decimals")).toBe(true);
    expect(service.rpc.calls).toEqual([
      { method: "eth_chainId", params: [] },
      { method: "eth_getBlockByNumber", params: ["latest", false] },
      {
        method: "eth_call",
        params: [{ to: token, data: encoder.balanceOf(account) }, blockReference],
      },
      {
        method: "eth_call",
        params: [{ to: token, data: encoder.decimals() }, blockReference],
      },
    ]);
  });

  it("preserves a raw token balance when decimals are malformed", async () => {
    const service = createHarness([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getBlockByNumber", block()),
      rpcValue("eth_call", abiWord(BigInt(largeDecimal))),
      rpcValue("eth_call", abiWord(256n)),
    ]);

    const result = await service.invoke(accountBalanceCapability, {
      account: { kind: "address", address: account },
      includeNative: false,
      tokens: [token],
      block: { kind: "latest" },
    });
    expectSuccess(result);
    const tokenResult = result.data.tokens[0]?.result;
    expect(tokenResult?.status).toBe("available");
    if (tokenResult?.status !== "available") throw new TypeError("Expected available raw token balance.");
    expect(tokenResult.amount.raw).toBe(largeDecimal);
    expect(tokenResult.amount.decimals).toMatchObject({ status: "unavailable", reason: "missing" });
    expect(result.warnings.map(({ code }) => code)).toContain("decimals_unavailable");
  });

  it("binds an available token balance and observed decimals to the same asset and block", async () => {
    const service = createHarness([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getBlockByNumber", block()),
      rpcValue("eth_call", abiWord(BigInt(largeDecimal))),
      rpcValue("eth_call", abiWord(6n)),
    ]);

    const input = {
      account: { kind: "address", address: account },
      includeNative: false as const,
      tokens: [token],
      block: { kind: "latest" as const },
    };
    const result = await service.invoke(accountBalanceCapability, input);
    expectSuccess(result);
    const tokenResult = result.data.tokens[0]?.result;
    expect(tokenResult?.status).toBe("available");
    if (tokenResult?.status !== "available") throw new TypeError("Expected available token balance.");
    expect(tokenResult.amount).toMatchObject({
      asset: { kind: "erc20", chainId: configuredChainId, address: token },
      raw: largeDecimal,
      decimals: { status: "available", value: "6" },
    });
    expect(() => parseCapabilitySuccess(accountBalanceCapability, input, result)).not.toThrow();
    const blockSource = result.evidence.sources.find((source) => source.purpose === "balance_block");
    expect(blockSource).toBeDefined();
    if (blockSource === undefined) return;
    expect(() => parseCapabilitySuccess(accountBalanceCapability, input, {
      ...result,
      data: {
        ...result.data,
        tokens: result.data.tokens.map((entry) => entry.result.status === "available"
          ? {
              ...entry,
              result: {
                ...entry.result,
                amount: {
                  ...entry.result.amount,
                  quantityObservationId: blockSource.observationId,
                },
              },
            }
          : entry),
      },
    })).toThrow();
  });

  it("keeps canonical token order when concurrent reads complete out of order", async () => {
    let releaseFirst!: () => void;
    const firstCanFinish = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const service = createHarness([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getBlockByNumber", block()),
      {
        method: "eth_call",
        run: async () => {
          await firstCanFinish;
          return abiWord(1n);
        },
      },
      {
        method: "eth_call",
        run: () => {
          releaseFirst();
          return abiWord(2n);
        },
      },
      rpcValue("eth_call", abiWord(18n)),
      rpcValue("eth_call", abiWord(6n)),
    ]);

    const result = await service.invoke(accountBalanceCapability, {
      account: { kind: "address", address: account },
      includeNative: false,
      tokens: [secondToken, token],
      block: { kind: "latest" },
    });
    expectSuccess(result);
    expect(result.data.tokens.map(({ asset }) => asset.address)).toEqual([token, secondToken]);
    expect(result.data.tokens.map(({ result: tokenResult }) =>
      tokenResult.status === "available" ? tokenResult.amount.raw : tokenResult.status
    )).toEqual(["1", "2"]);
    expect(result.evidence.coverage).toEqual({
      status: "complete",
      established: [
        "account_bound",
        `token_balance:${token}`,
        `token_balance:${secondToken}`,
      ],
      notApplicable: ["native_balance_observed"],
      unavailable: [],
    });
    const stateReferences = service.rpc.calls
      .filter(({ method }) => method === "eth_call")
      .map(({ params }) => (params as readonly unknown[])[1]);
    expect(stateReferences[0]).toEqual(blockReference);
    expect(stateReferences.every((reference) => reference === stateReferences[0])).toBe(true);
  });

  it("captures an active wallet exactly once and rejects a disconnected wallet before RPC", async () => {
    const wallet = connectedWallet(account);
    const service = createHarness([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getBlockByNumber", block()),
      rpcValue("eth_getBalance", largeQuantity),
    ], wallet);

    const result = await service.invoke(accountBalanceCapability, {
      account: { kind: "active_wallet" },
      includeNative: true,
      tokens: [],
      block: { kind: "latest" },
    });
    expectSuccess(result);
    expect(wallet.captures()).toBe(1);
    expect(result.data.account).toBe(account);
    expect(result.data.native).toMatchObject({ status: "available", amount: { raw: largeDecimal } });
    expect(service.rpc.calls).toEqual([
      { method: "eth_chainId", params: [] },
      { method: "eth_getBlockByNumber", params: ["latest", false] },
      { method: "eth_getBalance", params: [account, blockReference] },
    ]);
    expect(result.evidence.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sourceClass: "wallet_session",
        reference: expect.objectContaining({
          kind: "wallet_session",
          sourceId: `wallet-session:${"A".repeat(43)}`,
        }),
      }),
    ]));

    const noNativeWallet = connectedWallet(account);
    const noNativeService = createHarness([
      rpcValue("eth_chainId", "0x1237"),
      rpcValue("eth_getBlockByNumber", block()),
      rpcValue("eth_call", abiWord(1n)),
      rpcValue("eth_call", abiWord(18n)),
    ], noNativeWallet);
    const noNative = await noNativeService.invoke(accountBalanceCapability, {
      account: { kind: "active_wallet" },
      includeNative: false,
      tokens: [token],
      block: { kind: "latest" },
    });
    expectSuccess(noNative);
    expect(noNativeWallet.captures()).toBe(1);
    expect(noNative.evidence.coverage).toEqual({
      status: "complete",
      established: ["account_bound", `token_balance:${token}`],
      notApplicable: ["native_balance_observed"],
      unavailable: [],
    });
    expect(noNative.evidence.conclusions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "native_balance_observed",
        status: "not_applicable",
        reason: "not_requested",
      }),
    ]));
    expect(noNative.evidence.sources.map(({ sourceClass }) => sourceClass))
      .toEqual(expect.arrayContaining(["validated_input", "wallet_session"]));
    expect(noNative.warnings.map(({ code }) => code).includes("partial_result")).toBe(false);
    expect(noNativeService.rpc.calls).toEqual([
      { method: "eth_chainId", params: [] },
      { method: "eth_getBlockByNumber", params: ["latest", false] },
      {
        method: "eth_call",
        params: [{ to: token, data: encoder.balanceOf(account) }, blockReference],
      },
      {
        method: "eth_call",
        params: [{ to: token, data: encoder.decimals() }, blockReference],
      },
    ]);

    const disconnected = disconnectedWallet();
    const rejectedService = createHarness([], disconnected);
    const rejected = await rejectedService.invoke(accountBalanceCapability, {
      account: { kind: "active_wallet" },
      includeNative: true,
      tokens: [],
      block: { kind: "latest" },
    });
    expect(rejected).toMatchObject({ ok: false, error: { code: "wallet_not_connected" } });
    expect(disconnected.captures()).toBe(1);
    expect(rejectedService.rpc.calls).toEqual([]);

    const otherChain = connectedWallet(account, parseEvmChainId("eip155:1"));
    const mismatchedService = createHarness([], otherChain);
    const mismatched = await mismatchedService.invoke(accountBalanceCapability, {
      account: { kind: "active_wallet" },
      includeNative: true,
      tokens: [],
      block: { kind: "latest" },
    });
    expect(mismatched).toMatchObject({
      ok: false,
      error: { code: "wallet_account_unavailable" },
    });
    expect(otherChain.captures()).toBe(1);
    expect(mismatchedService.rpc.calls).toEqual([]);

    const sourceLess = connectedWallet(account, configuredChainId, false);
    const sourceLessService = createHarness([], sourceLess);
    const sourceLessResult = await sourceLessService.invoke(accountBalanceCapability, {
      account: { kind: "active_wallet" },
      includeNative: true,
      tokens: [],
      block: { kind: "latest" },
    });
    expect(sourceLessResult).toMatchObject({
      ok: false,
      error: { code: "runtime_state_unavailable" },
    });
    expect(sourceLess.captures()).toBe(1);
    expect(sourceLessService.rpc.calls).toEqual([]);
  });

  it("returns request_aborted and does not continue after caller cancellation", async () => {
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const waitingStep: RpcStep = Object.freeze({
      method: "eth_chainId",
      run: (_params: readonly unknown[], signal: AbortSignal) => {
        markStarted();
        return new Promise<never>((_resolve, reject) => {
          const abort = (): void => reject(new ChainRpcError("request_aborted"));
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      },
    });
    const service = createHarness([waitingStep]);
    const controller = new AbortController();

    const pending = service.invoke(chainStatusCapability, {}, controller.signal);
    await started;
    controller.abort();
    const result = await pending;

    expect(result).toMatchObject({ ok: false, error: { code: "request_aborted" } });
    expect(service.rpc.calls).toEqual([{ method: "eth_chainId", params: [] }]);
    expect(service.rpc.remainingSteps).toBe(0);
  });
});
