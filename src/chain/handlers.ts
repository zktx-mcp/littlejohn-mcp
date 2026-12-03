import type { CapabilityExecutionOwnerPort, CapabilitySuccess } from "../core/index.js";
import {ObservationAuthorityRegistry, parseUnsignedDecimal, bindCapability, captureCanonicalJson, type ApplicationFailure, type BoundEvidenceObservationTarget, type CanonicalJson, type HandlerInvocationContext, type InvocationBoundaryPorts, type ObservationWriter, type ObservationAuthority, type ObservationClaim, type StaticScopeExclusion, type UnsignedDecimal} from "../core/index.js";
import {accountBalanceEvidence, accountNativeDecimalsExclusion, accountTokenEvidenceIdentity} from "../account-assets/balance-evidence.js";
import {accountBalanceCapability} from "../account-assets/balance-capability.js";
import {chainStatusEvidence, addressInspectEvidence, receiptLogAmountRole, transactionEventDecimalsExclusion, transactionInspectEvidence, transactionNativeDecimalsExclusion} from "./evidence.js";
import {chainStatusCapability, addressInspectCapability, transactionInspectCapability, type AddressInspectData, type AddressInspectInput, type ChainStatusData, type ChainStatusInput, type TransactionInspectData, type TransactionInspectInput} from "./read-contracts.js";
import {type AccountBalanceData, type AccountBalanceInput} from "../account-assets/balance-contract.js";
import {type AddressTarget} from "../evm/address-target.js";
import {type CanonicalAmount, type NativeGasRate} from "../evm/amounts.js";
import {type ChainAnchor} from "../evm/primitives.js";
import {type EvmAddress, type EvmChainId} from "../evm/identities.js";
import {
  analyzeContract,
  isContractAnalysisTargetNotFoundError,
  recordContractAnalysisEvidence,
} from "../intelligence/contract-analysis.js";
import type { ContractSourceVerificationPort } from "../intelligence/ports.js";
import type {
  ChainOwnerApplicationContext,
  ChainReadCapabilityPort,
} from "../runtime/application-context.js";
import {
  requireAvailableAddressTarget,
  type AddressTargetResolution,
  type AddressTargetResolverPort,
} from "./address-target.js";
import {
  admitChainReadFailure,
  chainErrorRegistry,
  ChainOperationError,
  type ChainErrorCode,
} from "./errors.js";
import {
  createContractAnalysisCallEncoder,
  type ContractAnalysisCallEncoder,
  type Erc20CallEncoder,
} from "./evm-standard.js";
import { createContractAnalysisChainReadPort } from "./contract-analysis.js";
import {
  normalizeAbiDecimals,
  normalizeAbiUint256,
  normalizeIncludedTransaction,
  normalizeRpcBlockAnchor,
  normalizeRpcRuntimeCode,
  normalizeRpcTransaction,
  rpcQuantityToUnsignedDecimal,
  type NormalizedAccessList,
  type NormalizedRpcReceipt,
  type NormalizedRpcTransaction,
} from "./normalization.js";
import { rpcConcurrencyLimit } from "./limits.js";
import {
  isRpcExecutionRevertedError,
  type RpcCanonicalBlockReference,
  type RpcRequester,
} from "./rpc.js";
import {
  readConfiguredCanonicalBlock,
  resolveConfiguredCanonicalBlock,
} from "./canonical-block.js";
import {
  recordConfiguredChainProof,
  validateConfiguredChain,
} from "./configured-chain.js";
import {
  type ChainInvocationContext,
  type ChainInvocationLifecycle,
} from "./invocation-lifecycle.js";

interface ChainInvocationPorts extends InvocationBoundaryPorts {
  readonly addressTarget:
    | { readonly status: "not_required" }
    | AddressTargetResolution;
}

interface HandlerDependencies {
  readonly rpc: RpcRequester;
  readonly encoder: Erc20CallEncoder;
  readonly contractAnalysisEncoder: ContractAnalysisCallEncoder;
  readonly contractSourceVerification: ContractSourceVerificationPort;
  readonly rpcSource: ObservationAuthority;
  readonly chainId: EvmChainId;
  readonly nativeAsset: Readonly<{ readonly kind: "native"; readonly chainId: EvmChainId }>;
}

const asFailure = (failure: ApplicationFailure) => {
  return {
    status: "failure" as const,
    code: failure.error.code,
    issues: failure.error.issues,
  };
};

const normalizeSourceValue = <Value>(operation: () => Value): Value => {
  try { return operation(); }
  catch { throw new ChainOperationError("source_inconsistent"); }
};

const asCanonicalJson = (value: unknown): CanonicalJson => captureCanonicalJson(value);

const requireInvocationAddressTarget = (
  target: ChainInvocationPorts["addressTarget"],
) => {
  if (target.status === "not_required") {
    throw new TypeError("Address target is unavailable.");
  }
  return requireAvailableAddressTarget(target);
};

const accessListData = (accessList: NormalizedAccessList): TransactionInspectData["accessList"] =>
  accessList.kind === "none"
    ? { kind: "none" }
    : {
        kind: "entries",
        entries: accessList.entries.map((entry) => ({
          address: entry.address,
          storageKeys: [...entry.storageKeys],
        })),
      };

const runHandler = async (
  lifecycle: ChainInvocationLifecycle,
  callerSignal: AbortSignal,
  operation: (context: ChainInvocationContext) => Promise<unknown>,
): Promise<unknown> => {
  try {
    return await lifecycle.run(callerSignal, operation);
  } catch (error) {
    const failure = admitChainReadFailure(error, callerSignal);
    if (failure !== undefined) return asFailure(failure);
    throw error;
  }
};

export interface ChainReadService {
  readonly chainReads: ChainReadCapabilityPort;
}

const recordChainId = async (
  dependencies: HandlerDependencies,
  signal: AbortSignal,
  observations: ObservationWriter,
  target: BoundEvidenceObservationTarget<
    typeof chainStatusEvidence.configuredChain.target
  >,
): Promise<void> => {
  await validateConfiguredChain({
    rpc: dependencies.rpc,
    chainId: dependencies.chainId,
    rpcSource: dependencies.rpcSource,
    signal,
    observations,
    target,
  });
};

const resolveBlock = async (
  dependencies: HandlerDependencies,
  selector: AddressInspectInput["block"] | AccountBalanceInput["block"],
  context: ChainInvocationContext,
  observations: ObservationWriter,
  configuredChainTarget: BoundEvidenceObservationTarget<
    typeof addressInspectEvidence.configuredChain.target
  >,
): Promise<{
  readonly anchor: ChainAnchor;
  readonly stateReference: RpcCanonicalBlockReference;
}> => {
  const block = await resolveConfiguredCanonicalBlock({
    rpc: dependencies.rpc,
    chainId: dependencies.chainId,
    selector,
    context,
  });
  const state = readConfiguredCanonicalBlock({
    context,
    block,
    chainId: dependencies.chainId,
  });
  recordConfiguredChainProof({
    proof: state.configuredChainProof,
    rpcSource: dependencies.rpcSource,
    observations,
    target: configuredChainTarget,
  });
  return state;
};

const nativeAmount = (
  raw: UnsignedDecimal,
  observationId: CanonicalAmount["quantityObservationId"],
  exclusion: StaticScopeExclusion,
  chainId: EvmChainId,
): CanonicalAmount => Object.freeze({
  asset: Object.freeze({ kind: "native" as const, chainId }),
  raw,
  decimals: Object.freeze({ status: "not_observed", scopeExclusionId: exclusion.id }),
  quantityObservationId: observationId,
});

const gasRate = (
  raw: UnsignedDecimal,
  observationId: CanonicalAmount["quantityObservationId"],
  chainId: EvmChainId,
): NativeGasRate => Object.freeze({
  numerator: nativeAmount(raw, observationId, transactionNativeDecimalsExclusion, chainId),
  denominator: Object.freeze({ unit: "gas", raw: "1" }),
  observationId,
});

const amountSourceValue = (raw: UnsignedDecimal, exclusion: StaticScopeExclusion, chainId: EvmChainId) => ({
  asset: { kind: "native" as const, chainId },
  raw,
  decimals: { status: "not_observed" as const, scopeExclusionId: exclusion.id },
});

const gasRateSourceValue = (raw: UnsignedDecimal, chainId: EvmChainId) => ({
  numerator: amountSourceValue(raw, transactionNativeDecimalsExclusion, chainId),
  denominator: { unit: "gas" as const, raw: "1" as const },
});

const transactionFeeSourceValue = (transaction: NormalizedRpcTransaction, chainId: EvmChainId) => {
  if (transaction.fee.kind === "legacy") {
    return { kind: "legacy" as const, gasPrice: gasRateSourceValue(transaction.fee.gasPrice, chainId) };
  }
  if (transaction.fee.kind === "dynamic") {
    return {
      kind: "dynamic" as const,
      maxFeePerGas: gasRateSourceValue(transaction.fee.maxFeePerGas, chainId),
      maxPriorityFeePerGas: gasRateSourceValue(transaction.fee.maxPriorityFeePerGas, chainId),
    };
  }
  return { kind: "unsupported" as const, type: transaction.fee.type };
};

const transactionClaims = (
  transaction: NormalizedRpcTransaction,
  chainId: EvmChainId,
  target: BoundEvidenceObservationTarget<
    typeof transactionInspectEvidence.targets.transaction
  >,
  anchor?: ChainAnchor,
): readonly ObservationClaim[] => {
  const anchorFields = anchor === undefined ? {} : { chainAnchor: anchor };
  const claims: ObservationClaim[] = [{
    role: target.roles.transaction,
    value: asCanonicalJson({
      transactionHash: transaction.transactionHash,
      chainId: transaction.chainScope,
      from: transaction.from,
      recipient: transaction.recipient,
      value: amountSourceValue(
        transaction.value,
        transactionNativeDecimalsExclusion,
        chainId,
      ),
      input: transaction.input,
      nonce: transaction.nonce,
      gasLimit: { raw: transaction.gasLimit },
      type: transaction.type,
      accessList: accessListData(transaction.accessList),
      fee: transactionFeeSourceValue(transaction, chainId),
      inclusion: transaction.position.status === "pending"
        ? { status: "pending" as const }
        : {
            status: "included" as const,
            blockNumber: transaction.position.blockNumber,
            blockHash: transaction.position.blockHash,
            transactionIndex: transaction.position.transactionIndex,
          },
    }),
    ...anchorFields,
  }, {
    role: target.roles.value,
    value: transaction.value,
    asset: { kind: "native", chainId },
    ...anchorFields,
  }, {
    role: target.roles.gasLimit,
    value: transaction.gasLimit,
    ...anchorFields,
  }];
  if (transaction.fee.kind === "legacy") {
    claims.push({
      role: target.roles.gasPrice,
      value: transaction.fee.gasPrice,
      asset: { kind: "native", chainId },
      ...anchorFields,
    });
  } else if (transaction.fee.kind === "dynamic") {
    claims.push({
      role: target.roles.maxFeePerGas,
      value: transaction.fee.maxFeePerGas,
      asset: { kind: "native", chainId },
      ...anchorFields,
    }, {
      role: target.roles.maxPriorityFeePerGas,
      value: transaction.fee.maxPriorityFeePerGas,
      asset: { kind: "native", chainId },
      ...anchorFields,
    });
  }
  return Object.freeze(claims);
};

const transactionData = (
  transaction: NormalizedRpcTransaction,
  observationId: CanonicalAmount["quantityObservationId"],
  inclusion: TransactionInspectData["inclusion"],
  chainId: EvmChainId,
): TransactionInspectData => ({
  transactionHash: transaction.transactionHash,
  chainId: transaction.chainScope,
  from: transaction.from,
  recipient: transaction.recipient,
  value: nativeAmount(
    transaction.value,
    observationId,
    transactionNativeDecimalsExclusion,
    chainId,
  ),
  input: transaction.input,
  nonce: transaction.nonce,
  gasLimit: Object.freeze({ raw: transaction.gasLimit, observationId }),
  type: transaction.type,
  accessList: accessListData(transaction.accessList),
  fee: transaction.fee.kind === "legacy"
    ? { kind: "legacy", gasPrice: gasRate(transaction.fee.gasPrice, observationId, chainId) }
    : transaction.fee.kind === "dynamic"
      ? {
          kind: "dynamic",
          maxFeePerGas: gasRate(transaction.fee.maxFeePerGas, observationId, chainId),
          maxPriorityFeePerGas: gasRate(transaction.fee.maxPriorityFeePerGas, observationId, chainId),
        }
      : { kind: "unsupported", type: transaction.fee.type },
  inclusion,
});

const decodedEventSourceValue = (
  log: NormalizedRpcReceipt["logs"][number],
  chainId: EvmChainId,
): CanonicalJson => {
  const event = log.decodedEvent;
  if (event.kind === "not_decoded") return { kind: "not_decoded" };
  const amount = {
    asset: { kind: "erc20" as const, chainId, address: log.address },
    raw: event.amountRaw,
    decimals: {
      status: "not_observed" as const,
      scopeExclusionId: transactionEventDecimalsExclusion.id,
    },
  };
  return event.kind === "erc20_transfer"
    ? asCanonicalJson({ kind: event.kind, token: event.token, from: event.from, to: event.to, amount })
    : asCanonicalJson({
        kind: event.kind,
        token: event.token,
        owner: event.owner,
        spender: event.spender,
        amount,
      });
};

const receiptSourceValue = (
  receipt: NormalizedRpcReceipt,
  chainId: EvmChainId,
): CanonicalJson => asCanonicalJson({
  status: receipt.status,
  cumulativeGasUsed: { raw: receipt.cumulativeGasUsed },
  gasUsed: { raw: receipt.gasUsed },
  effectiveGasPrice: gasRateSourceValue(receipt.effectiveGasPrice, chainId),
  createdContract: receipt.createdContract,
  logs: receipt.logs.map((log) => ({
    address: log.address,
    topics: [...log.topics],
    data: log.data,
    logIndex: log.logIndex,
    transactionIndex: log.transactionIndex,
    decodedEvent: decodedEventSourceValue(log, chainId),
  })),
});

const receiptClaims = (
  receipt: NormalizedRpcReceipt,
  block: ChainAnchor,
  chainId: EvmChainId,
  observations: ObservationWriter,
  target: BoundEvidenceObservationTarget<
    typeof transactionInspectEvidence.targets.receipt
  >,
): readonly ObservationClaim[] => {
  const claims: ObservationClaim[] = [{
    role: target.roles.receipt,
    value: receiptSourceValue(receipt, chainId),
    chainAnchor: block,
  }, {
    role: target.roles.cumulativeGasUsed,
    value: receipt.cumulativeGasUsed,
    chainAnchor: block,
  }, {
    role: target.roles.gasUsed,
    value: receipt.gasUsed,
    chainAnchor: block,
  }, {
    role: target.roles.effectiveGasPrice,
    value: receipt.effectiveGasPrice,
    asset: { kind: "native", chainId },
    chainAnchor: block,
  }];
  receipt.logs.forEach((log, index) => {
    if (log.decodedEvent.kind !== "not_decoded") {
      claims.push({
        role: observations.bindRole(receiptLogAmountRole(index)),
        value: log.decodedEvent.amountRaw,
        asset: { kind: "erc20", chainId, address: log.address },
        chainAnchor: block,
      });
    }
  });
  return Object.freeze(claims);
};

const receiptData = (
  {receipt, transaction}: Pick<ReturnType<typeof normalizeIncludedTransaction>, "receipt" | "transaction">,
  observationId: CanonicalAmount["quantityObservationId"],
  chainId: EvmChainId,
): Extract<TransactionInspectData["inclusion"], { status: "included" }>["receipt"] => ({
  status: receipt.status,
  cumulativeGasUsed: { raw: receipt.cumulativeGasUsed, observationId },
  gasUsed: { raw: receipt.gasUsed, observationId },
  effectiveGasPrice: gasRate(receipt.effectiveGasPrice, observationId, chainId),
  totalNetworkFee: transaction.fee.kind === "unsupported" ? null : nativeAmount(
    parseUnsignedDecimal((BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)).toString()),
    observationId, transactionNativeDecimalsExclusion, chainId,
  ),
  createdContract: receipt.createdContract,
  logs: receipt.logs.map((log) => ({
    address: log.address,
    topics: [...log.topics],
    data: log.data,
    logIndex: log.logIndex,
    transactionIndex: log.transactionIndex,
    decodedEvent: log.decodedEvent.kind === "not_decoded"
      ? { kind: "not_decoded" }
      : log.decodedEvent.kind === "erc20_transfer"
        ? {
            kind: log.decodedEvent.kind,
            token: log.decodedEvent.token,
            from: log.decodedEvent.from,
            to: log.decodedEvent.to,
            amount: {
              asset: { kind: "erc20", chainId, address: log.address },
              raw: log.decodedEvent.amountRaw,
              decimals: {
                status: "not_observed",
                scopeExclusionId: transactionEventDecimalsExclusion.id,
              },
              quantityObservationId: observationId,
            },
          }
        : {
            kind: log.decodedEvent.kind,
            token: log.decodedEvent.token,
            owner: log.decodedEvent.owner,
            spender: log.decodedEvent.spender,
            amount: {
              asset: { kind: "erc20", chainId, address: log.address },
              raw: log.decodedEvent.amountRaw,
              decimals: {
                status: "not_observed",
                scopeExclusionId: transactionEventDecimalsExclusion.id,
              },
              quantityObservationId: observationId,
            },
          },
  })),
});

const partialTokenFailureCodes = Object.freeze([
  "chain_response_unavailable",
  "source_unavailable",
  "source_inconsistent",
] as const satisfies readonly ChainErrorCode[]);

type PartialTokenFailureCode = typeof partialTokenFailureCodes[number];

interface TokenReadResult {
  readonly asset: {
    readonly kind: "erc20";
    readonly chainId: EvmChainId;
    readonly address: EvmAddress;
  };
  readonly balance:
    | { readonly status: "available"; readonly raw: UnsignedDecimal }
    | { readonly status: "unavailable"; readonly errorCode: PartialTokenFailureCode };
  readonly decimals:
    | { readonly status: "available"; readonly value: UnsignedDecimal }
    | { readonly status: "unavailable" };
}

const isPartialTokenFailureCode = (code: string): code is PartialTokenFailureCode =>
  partialTokenFailureCodes.some((candidate) => candidate === code);

const partialTokenError = (
  error: unknown,
  signal: AbortSignal,
): PartialTokenFailureCode | undefined => {
  if (isRpcExecutionRevertedError(error)) return "source_unavailable";
  const code = admitChainReadFailure(error, signal)?.error.code;
  return code !== undefined && isPartialTokenFailureCode(code) ? code : undefined;
};

const readToken = async (
  dependencies: HandlerDependencies,
  token: EvmAddress,
  account: EvmAddress,
  block: RpcCanonicalBlockReference,
  signal: AbortSignal,
): Promise<TokenReadResult> => {
  const asset = Object.freeze({ kind: "erc20" as const, chainId: dependencies.chainId, address: token });
  let raw: UnsignedDecimal;
  try {
    const result = await dependencies.rpc.request("eth_call", [{
      to: token,
      data: dependencies.encoder.balanceOf(account),
    }, block], signal);
    raw = normalizeSourceValue(() => normalizeAbiUint256(result));
  } catch (error) {
    const errorCode = partialTokenError(error, signal);
    if (errorCode === undefined) throw error;
    return Object.freeze({
      asset,
      balance: Object.freeze({ status: "unavailable" as const, errorCode }),
      decimals: Object.freeze({ status: "unavailable" as const }),
    });
  }

  try {
    const result = await dependencies.rpc.request("eth_call", [{
      to: token,
      data: dependencies.encoder.decimals(),
    }, block], signal);
    return Object.freeze({
      asset,
      balance: Object.freeze({ status: "available" as const, raw }),
      decimals: Object.freeze({ status: "available" as const, value: normalizeSourceValue(() => normalizeAbiDecimals(result)) }),
    });
  } catch (error) {
    const errorCode = partialTokenError(error, signal);
    if (errorCode === undefined) throw error;
    return Object.freeze({
      asset,
      balance: Object.freeze({ status: "available" as const, raw }),
      decimals: Object.freeze({ status: "unavailable" as const }),
    });
  }
};

const readTokensBounded = async (
  dependencies: HandlerDependencies,
  tokens: readonly EvmAddress[],
  account: EvmAddress,
  block: RpcCanonicalBlockReference,
  signal: AbortSignal,
): Promise<readonly TokenReadResult[]> => {
  const output: Array<TokenReadResult | undefined> = new Array(tokens.length);
  let next = 0;
  let fatal: unknown;
  const stop = new AbortController();
  const workerSignal = AbortSignal.any([signal, stop.signal]);
  const worker = async (): Promise<void> => {
    while (fatal === undefined) {
      const index = next;
      next += 1;
      const token = tokens[index];
      if (token === undefined) return;
      try { output[index] = await readToken(dependencies, token, account, block, workerSignal); }
      catch (error) {
        fatal ??= error;
        stop.abort();
      }
    }
  };
  const workers = Array.from({ length: Math.min(tokens.length, rpcConcurrencyLimit) }, () => worker());
  await Promise.allSettled(workers);
  if (fatal !== undefined) throw fatal;
  if (output.some((entry) => entry === undefined)) throw new TypeError("Token read scheduling is incomplete.");
  return Object.freeze(output as TokenReadResult[]);
};

export const createChainReadService = (input: {
  readonly context: ChainOwnerApplicationContext<object>;
  readonly rpc: RpcRequester;
  readonly encoder: Erc20CallEncoder;
  readonly lifecycle: ChainInvocationLifecycle;
  readonly addressTargets: AddressTargetResolverPort;
}): ChainReadService => {
  const rpcSource = input.context.chain.sourceAuthority.observationAuthority;
  const chainId = input.context.chain.configuration.chain.chainId;
  const nativeAsset = Object.freeze({ kind: "native" as const, chainId });
  const dependencies: HandlerDependencies = Object.freeze({
    rpc: input.rpc,
    encoder: input.encoder,
    contractAnalysisEncoder: createContractAnalysisCallEncoder(),
    contractSourceVerification: input.context.chain.contractSourceVerification,
    rpcSource,
    chainId,
    nativeAsset,
  });
  const executionOwner: CapabilityExecutionOwnerPort = Object.freeze({
    async execute<Result extends CapabilitySuccess<unknown> | ApplicationFailure>(callerSignal: AbortSignal, operation: (signal: AbortSignal) => Promise<Result>): Promise<Result> {
      try { return await input.lifecycle.run(callerSignal, (context) => operation(context.signal)); }
      catch (error) {
        const failure = admitChainReadFailure(error, callerSignal);
        if (failure !== undefined) return failure as Result;
        throw error;
      }
    },
  });
  const basePorts = input.context.chain.capabilityAuthority.invocationPorts;
  const execute = (
    callerSignal: AbortSignal,
    operation: (context: ChainInvocationContext) => Promise<unknown>,
  ): Promise<unknown> => runHandler(input.lifecycle, callerSignal, operation);
  const notRequiredPorts = (): ChainInvocationPorts => Object.freeze({
    observations: basePorts.observations,
    addressTarget: Object.freeze({ status: "not_required" as const }),
  });

  const addressTargetPorts = async (target: AddressTarget, signal: AbortSignal): Promise<ChainInvocationPorts> => {
    const resolution = await input.addressTargets.resolve(target, signal);
    if (resolution.status === "unavailable" || !resolution.active) {
      return Object.freeze({
        observations: basePorts.observations,
        addressTarget: resolution,
      });
    }
    return Object.freeze({
      observations: new ObservationAuthorityRegistry(
        input.context.chain.capabilityAuthority.clock,
        [rpcSource, resolution.sessionSource.observationAuthority],
      ),
      addressTarget: resolution,
    });
  };

  const chainStatus = bindCapability({
    definition: chainStatusCapability,
    errorRegistry: chainErrorRegistry,
    executionOwner,
    invocationAuthority: input.context.chain.capabilityAuthority.invocationAuthority,
    createInvocationPorts: (_request: ChainStatusInput) => notRequiredPorts(),
    handler: async (_request, context: HandlerInvocationContext<ChainInvocationPorts>, observations) =>
      execute(context.signal, async (chainInvocation) => {
        const signal = chainInvocation.signal;
        const configuredChain = observations.bind(
          chainStatusEvidence.configuredChain.target,
        );
        const latestBlockTarget = observations.bind(
          chainStatusEvidence.targets.latestBlock,
        );
        await recordChainId(dependencies, signal, observations, configuredChain);
        const rawBlock = await dependencies.rpc.request("eth_getBlockByNumber", ["latest", false], signal);
        if (rawBlock === null) throw new ChainOperationError("source_inconsistent");
        const latestBlock = normalizeSourceValue(() => normalizeRpcBlockAnchor(rawBlock, chainId));
        observations.record(latestBlockTarget.slot, {
          source: rpcSource,
          claims: [{
            role: latestBlockTarget.roles.block,
            value: latestBlock,
            chainAnchor: latestBlock,
          }],
        });
        const data: ChainStatusData = {
          chainId,
          latestBlock,
        };
        return { status: "success", data };
      }),
  });

  const addressInspect = bindCapability({
    definition: addressInspectCapability,
    errorRegistry: chainErrorRegistry,
    executionOwner,
    invocationAuthority: input.context.chain.capabilityAuthority.invocationAuthority,
    createInvocationPorts: (request: AddressInspectInput, signal) => addressTargetPorts(request.target, signal),
    handler: async (request, context: HandlerInvocationContext<ChainInvocationPorts>, observations) =>
      execute(context.signal, async (chainInvocation) => {
        const signal = chainInvocation.signal;
        const targetPort = requireInvocationAddressTarget(context.ports.addressTarget);
        const configuredChain = observations.bind(
          addressInspectEvidence.configuredChain.target,
        );
        const runtimeCodeTarget = observations.bind(addressInspectEvidence.targets.runtimeCode);
        const walletTarget = request.target.kind === "active_wallet"
          ? observations.bind(addressInspectEvidence.targets.activeWallet)
          : undefined;
        const block = await resolveBlock(
          dependencies,
          request.block,
          chainInvocation,
          observations,
          configuredChain,
        );
        const chain = createContractAnalysisChainReadPort({
          rpc: dependencies.rpc,
          encoder: dependencies.contractAnalysisEncoder,
          chainId: dependencies.chainId,
          block: block.anchor,
          stateReference: block.stateReference,
          signal,
        });
        let execution;
        try {
          execution = await analyzeContract({
            target: targetPort.account.address,
            chain,
            sourceVerification: dependencies.contractSourceVerification,
            signal,
          });
        } catch (error) {
          if (isContractAnalysisTargetNotFoundError(error)) {
            const data: AddressInspectData = {
              status: "no_runtime_code_observed",
              address: targetPort.account.address,
              block: block.anchor,
              runtimeCode: "0x",
            };
            if (walletTarget !== undefined) {
              observations.record(walletTarget.slot, {
                source: context.ports.observations.get("wallet_session"),
                claims: [{ role: walletTarget.roles.address, value: targetPort.account.address }],
              });
            }
            observations.record(runtimeCodeTarget.slot, {
              source: rpcSource,
              claims: [{
                role: runtimeCodeTarget.roles.runtimeCode,
                value: asCanonicalJson({
                  address: data.address,
                  block: data.block,
                  runtimeCode: data.runtimeCode,
                }),
                chainAnchor: data.block,
              }],
            });
            return { status: "success", data };
          }
          throw error;
        }
        const analysis = recordContractAnalysisEvidence({
          target: {
            chainId: dependencies.chainId,
            address: targetPort.account.address,
            block: block.anchor,
            runtimeCode: execution.targetRuntimeCode.identity,
          },
          sourceVerification: dependencies.contractSourceVerification,
          execution,
          fragment: addressInspectEvidence.analysis,
          observations,
          chainAuthority: rpcSource,
        });
        const data: AddressInspectData = {
          status: "runtime_code_observed",
          address: targetPort.account.address,
          block: block.anchor,
          analysis,
          runtimeCode: execution.targetRuntimeCode.bytecode,
        };
        if (walletTarget !== undefined) {
          observations.record(walletTarget.slot, {
            source: context.ports.observations.get("wallet_session"),
            claims: [{ role: walletTarget.roles.address, value: targetPort.account.address }],
          });
        }
        observations.record(runtimeCodeTarget.slot, {
          source: rpcSource,
          claims: [{
            role: runtimeCodeTarget.roles.runtimeCode,
            value: asCanonicalJson({
              address: data.address,
              block: data.block,
              runtimeCode: data.runtimeCode,
            }),
            chainAnchor: data.block,
          }],
        });
        return { status: "success", data };
      }),
  });

  const transactionInspect = bindCapability({
    definition: transactionInspectCapability,
    errorRegistry: chainErrorRegistry,
    executionOwner,
    invocationAuthority: input.context.chain.capabilityAuthority.invocationAuthority,
    createInvocationPorts: (_request: TransactionInspectInput) => notRequiredPorts(),
    handler: async (request, context: HandlerInvocationContext<ChainInvocationPorts>, observations) =>
      execute(context.signal, async (chainInvocation) => {
        const signal = chainInvocation.signal;
        const configuredChain = observations.bind(
          transactionInspectEvidence.configuredChain.target,
        );
        const transactionTarget = observations.bind(
          transactionInspectEvidence.targets.transaction,
        );
        const receiptTarget = observations.bind(
          transactionInspectEvidence.targets.receipt,
        );
        const blockTarget = observations.bind(transactionInspectEvidence.targets.block);
        await recordChainId(dependencies, signal, observations, configuredChain);
        const transactionRaw = await dependencies.rpc.request(
          "eth_getTransactionByHash",
          [request.transactionHash],
          signal,
        );
        if (transactionRaw === null) throw new ChainOperationError("not_found");
        const normalized = normalizeSourceValue(() => normalizeRpcTransaction(transactionRaw, chainId));
        if (normalized.transactionHash !== request.transactionHash) {
          throw new ChainOperationError("source_inconsistent");
        }
        if (normalized.position.status === "pending") {
          const transactionObservationId = observations.record(transactionTarget.slot, {
            source: rpcSource,
            claims: transactionClaims(normalized, chainId, transactionTarget),
          });
          const data = transactionData(normalized, transactionObservationId, { status: "pending" }, chainId);
          return { status: "success", data };
        }
        const receiptRaw = await dependencies.rpc.request(
          "eth_getTransactionReceipt",
          [request.transactionHash],
          signal,
        );
        if (receiptRaw === null) throw new ChainOperationError("source_inconsistent");
        const blockRaw = await dependencies.rpc.request(
          "eth_getBlockByHash",
          [normalized.position.blockHash, false],
          signal,
        );
        if (blockRaw === null) throw new ChainOperationError("source_inconsistent");
        const included = normalizeSourceValue(() => normalizeIncludedTransaction(
          transactionRaw,
          receiptRaw,
          blockRaw,
          chainId,
        ));
        const transactionObservationId = observations.record(transactionTarget.slot, {
          source: rpcSource,
          claims: transactionClaims(
            included.transaction,
            chainId,
            transactionTarget,
            included.block,
          ),
        });
        const receiptObservationId = observations.record(receiptTarget.slot, {
          source: rpcSource,
          claims: receiptClaims(
            included.receipt,
            included.block,
            chainId,
            observations,
            receiptTarget,
          ),
        });
        observations.record(blockTarget.slot, {
          source: rpcSource,
          claims: [{
            role: blockTarget.roles.block,
            value: included.block,
            chainAnchor: included.block,
          }],
        });
        const receipt = receiptData(included, receiptObservationId, chainId);
        const inclusion = {
          status: "included" as const,
          block: included.block,
          transactionIndex: included.transaction.position.transactionIndex,
          receipt,
        };
        const data = transactionData(included.transaction, transactionObservationId, inclusion, chainId);
        return { status: "success", data };
      }),
  });

  const accountBalance = bindCapability({
    definition: accountBalanceCapability,
    errorRegistry: chainErrorRegistry,
    executionOwner,
    invocationAuthority: input.context.chain.capabilityAuthority.invocationAuthority,
    createInvocationPorts: (request: AccountBalanceInput, signal) => addressTargetPorts(request.account, signal),
    handler: async (request, context: HandlerInvocationContext<ChainInvocationPorts>, observations) =>
      execute(context.signal, async (chainInvocation) => {
        const signal = chainInvocation.signal;
        const accountPort = requireInvocationAddressTarget(context.ports.addressTarget);
        const configuredChain = observations.bind(
          accountBalanceEvidence.configuredChain.target,
        );
        const blockTarget = observations.bind(accountBalanceEvidence.targets.block);
        const walletTarget = request.account.kind === "active_wallet"
          ? observations.bind(accountBalanceEvidence.targets.walletAccount)
          : undefined;
        const block = await resolveBlock(
          dependencies,
          request.block,
          chainInvocation,
          observations,
          configuredChain,
        );
        if (accountPort.active) {
          if (walletTarget === undefined) {
            throw new TypeError("Active account evidence target is unavailable.");
          }
          observations.record(walletTarget.slot, {
            source: context.ports.observations.get("wallet_session"),
            claims: [{
              role: walletTarget.roles.account,
              value: accountPort.account.address,
            }],
          });
        }
        observations.record(blockTarget.slot, {
          source: rpcSource,
          claims: [{
            role: blockTarget.roles.block,
            value: block.anchor,
            chainAnchor: block.anchor,
          }],
        });

        let native: AccountBalanceData["native"] = { status: "not_requested" };
        if (request.includeNative) {
          const nativeBalanceTarget = observations.bind(
            accountBalanceEvidence.targets.nativeBalance,
          );
          const rawBalance = await dependencies.rpc.request(
            "eth_getBalance",
            [accountPort.account.address, block.stateReference],
            signal,
          );
          const raw = normalizeSourceValue(() => rpcQuantityToUnsignedDecimal(rawBalance));
          const observationId = observations.record(nativeBalanceTarget.slot, {
            source: rpcSource,
            claims: [{
              role: nativeBalanceTarget.roles.balance,
              value: raw,
              asset: dependencies.nativeAsset,
              chainAnchor: block.anchor,
            }],
          });
          native = {
            status: "available",
            amount: nativeAmount(raw, observationId, accountNativeDecimalsExclusion, chainId),
          };
        }

        const tokenReads = await readTokensBounded(
          dependencies,
          request.tokens,
          accountPort.account.address,
          block.stateReference,
          signal,
        );
        const tokens: AccountBalanceData["tokens"] = tokenReads.map((token) => {
          const identity = accountTokenEvidenceIdentity(request, token.asset.address);
          const balanceTarget = observations.bind(identity.balanceTarget);
          const decimalsTarget = observations.bind(identity.decimalsTarget);
          if (token.balance.status === "unavailable") {
            const unavailable = { status: "unavailable" as const, errorCode: token.balance.errorCode };
            observations.record(balanceTarget.slot, {
              source: rpcSource,
              claims: [{
                role: balanceTarget.roles.balance,
                value: asCanonicalJson(unavailable),
                asset: token.asset,
                chainAnchor: block.anchor,
              }],
            });
            return { asset: token.asset, result: unavailable };
          }
          const balanceObservationId = observations.record(balanceTarget.slot, {
            source: rpcSource,
            claims: [{
              role: balanceTarget.roles.balance,
              value: token.balance.raw,
              asset: token.asset,
              chainAnchor: block.anchor,
            }],
          });
          const decimalsObservationId = observations.record(decimalsTarget.slot, {
            source: rpcSource,
            claims: [{
              role: decimalsTarget.roles.decimals,
              value: token.decimals.status === "available" ? token.decimals.value : null,
              asset: token.asset,
              chainAnchor: block.anchor,
            }],
          });
          const amount: CanonicalAmount = {
            asset: token.asset,
            raw: token.balance.raw,
            decimals: token.decimals.status === "available"
              ? { status: "available", value: token.decimals.value, observationId: decimalsObservationId }
              : { status: "unavailable", reason: "missing", observationIds: [decimalsObservationId] },
            quantityObservationId: balanceObservationId,
          };
          return { asset: token.asset, result: { status: "available", amount } };
        });
        const data: AccountBalanceData = {
          account: accountPort.account.address,
          block: block.anchor,
          native,
          tokens,
        };
        return { status: "success", data };
      }),
  });

  const chainReads = Object.freeze({ accountBalance, addressInspect, chainStatus, transactionInspect });
  return Object.freeze({ chainReads });
};
