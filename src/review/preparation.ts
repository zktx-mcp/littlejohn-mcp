import {
  bindCapability, CapabilityBindingRegistry, CapabilityRegistry, canonicalJsonStringify, captureCanonicalJson,
  deepFreezeValue, parseCapabilityData, type ApplicationFailure, type CanonicalClock, type CapabilityInvocationAuthority,
  type Hash32, type InvocationBoundaryPorts, type ObservationWriter,
} from "../core/index.js";
import {admitDynamicFeeTransactionRequest, dynamicFeeRequestCommitment, type DynamicFeeTransactionRequest} from "../evm/transaction-request.js";
import type { EvmChainId } from "../evm/identities.js";
import type { WalletSessionSource } from "../runtime/source-identity.js";
import type { ActiveWalletReadPort } from "../wallet/coordinator.js";
import type { WalletBoundAccountReference } from "../wallet/bound-account-contract.js";
import type { UniswapV4ExpectedEffect } from "../protocols/uniswap-v4/effects.js";
import {ethereumMainnetId} from "../registry/client.js";
import type { ReceiptDeployment } from "../receipt-activity/inspection.js";
import { compareCanonicalBlocks } from "../chain/block-order.js";
import {BlockIdentities} from "../chain/block-identities.js";
import { normalizePinnedEvmReadFailure, readConfiguredCanonicalBlock, type CanonicalBlock, type ChainInvocationContext, type ChainInvocationPort, type PinnedEvmReadPort } from "../chain/index.js";
import { isContractAnalysisTargetNotFoundError } from "../intelligence/contract-analysis.js";
import { exchangeRequestAction } from "./exchange.js";
import { ethereumObservationExpectedEffect } from "./ethereum-observation.js";
import { createExchangeFailure, ExchangeError, exchangeErrorRegistry, exchangeFailureCode } from "./errors.js";
import type { ExchangeReviewMaterial } from "./material-port.js";
import {
  admitEthereumObservationInput, ethereumExchangeObservationCapability, exchangeObservationCapability, exchangeObservationResultSchema, type ExchangeObservationInput, type TransactionObservationInput,
  type ExchangeObservationResult, type TransactionObservation,
} from "./observation-contract.js";
import { createReviewedRequestReference } from "./request-reference.js";
import { assertReviewedExchangeFacts } from "./revalidation.js";
import { exceedsExchangeReviewLimit } from "./contracts.js";
import { captureTransactionSession } from "./session.js";

export interface ExchangeActionContext extends Pick<Awaited<ReturnType<typeof captureTransactionSession>>, "initial" | "connection" | "session"> {
  readonly input: ExchangeObservationInput;
  readonly headers: BlockIdentities;
  readonly signal: AbortSignal;
  readonly reviewedExpiresAt?: ExchangeObservationInput["actionExpiresAt"];
  readonly reviewedGasLimit?: DynamicFeeTransactionRequest["gasLimit"];
}

export type ExchangeBlockReader = (context: ChainInvocationContext, block: CanonicalBlock, reviewedAtBlock: TransactionObservation | undefined) => Promise<Readonly<{
  data: TransactionObservationInput;
  request: DynamicFeeTransactionRequest;
  recordEvidence(data: TransactionObservation, writer: ObservationWriter): void;
}>>;

// Market admission can fail before any chain read. Review pins the block for the selected action.
export type ExchangeAction = (context: ExchangeActionContext) => ExchangeBlockReader | Promise<ExchangeBlockReader>;

export interface ExchangeDeployment extends ReceiptDeployment {
  readonly actions: Readonly<Partial<Record<"swap" | "replace_fees", ExchangeAction>>>;
}

export interface ExchangeNetwork {
  readonly chainInvocations: ChainInvocationPort;
  readonly reads: Pick<PinnedEvmReadPort, "resolveBlock">;
  readonly chainId: EvmChainId;
  readonly invocationAuthority: CapabilityInvocationAuthority;
  createInvocationPorts(session: WalletSessionSource): InvocationBoundaryPorts;
  readonly deployment: ExchangeDeployment;
}

export interface ExchangeSessionPorts {
  readonly clock: CanonicalClock;
  readonly activeWallet: ActiveWalletReadPort;
}

export interface PreparedExchange {
  readonly ok: true;
  readonly review: ExchangeObservationResult;
  readonly privateRequest: DynamicFeeTransactionRequest;
  readonly expectedEffect: UniswapV4ExpectedEffect;
}

type ReviewHeader = Pick<ReturnType<typeof readConfiguredCanonicalBlock>, "anchor" | "parentHash">;

function assertConsistentHeaders(first: ReviewHeader, second: ReviewHeader) {
  if (first.anchor.chainId !== second.anchor.chainId) throw new ExchangeError("source_inconsistent");
  if (first.anchor.blockHash === second.anchor.blockHash) {
    if (compareCanonicalBlocks(first.anchor, second.anchor) !== 0 ||
        (first.parentHash !== null && second.parentHash !== null && first.parentHash !== second.parentHash)) {
      throw new ExchangeError("source_inconsistent");
    }
  }
  const heights = new Map<Hash32, bigint>();
  const recordHeight = (hash: Hash32, height: bigint) => {
    const seen = heights.get(hash);
    if (seen !== undefined && seen !== height) throw new ExchangeError("source_inconsistent");
    heights.set(hash, height);
  };
  for (const [header, other] of [[first, second], [second, first]] as const) {
    const {anchor, parentHash} = header;
    const height = BigInt(anchor.blockNumber);
    recordHeight(anchor.blockHash, height);
    if (height > 0n && parentHash !== null) {
      recordHeight(parentHash, height - 1n);
      if (parentHash === other.anchor.blockHash && compareCanonicalBlocks(anchor, other.anchor) !== 1) {
        throw new ExchangeError("source_inconsistent");
      }
    }
  }
}

function assertUsableReviewHead(numbered: ReviewHeader, latest: ReviewHeader) {
  assertConsistentHeaders(numbered, latest);
  const previousHeight = BigInt(numbered.anchor.blockNumber);
  const latestHeight = BigInt(latest.anchor.blockNumber);
  if (latestHeight < previousHeight) throw new ExchangeError("state_conflict");
  if (latestHeight === previousHeight) {
    if (latest.anchor.blockHash !== numbered.anchor.blockHash) throw new ExchangeError("state_conflict");
    return;
  }
  if (latestHeight === previousHeight + 1n) {
    if (latest.parentHash === null) throw new ExchangeError("source_inconsistent");
    if (latest.parentHash !== numbered.anchor.blockHash) throw new ExchangeError("state_conflict");
  } else if (compareCanonicalBlocks(latest.anchor, numbered.anchor) !== 1) {
    throw new ExchangeError("source_inconsistent");
  }
}

async function resolveReviewBlock(network: ExchangeNetwork, context: ChainInvocationContext, headers: BlockIdentities, original?: CanonicalBlock["anchor"]) {
  let numbered: ReviewHeader | undefined;
  if (original) {
    const block = await network.reads.resolveBlock(context, {kind: "number", blockNumber: original.blockNumber});
    numbered = readConfiguredCanonicalBlock({context, chainId: network.chainId, block});
    headers.observe(numbered.anchor);
    if (numbered.anchor.blockNumber !== original.blockNumber) throw new ExchangeError("source_inconsistent");
    assertConsistentHeaders({anchor: original, parentHash: null}, numbered);
    if (numbered.anchor.blockHash !== original.blockHash) throw new ExchangeError("state_conflict");
  }
  const block = await network.reads.resolveBlock(context, {kind: "latest"});
  headers.observe(block.anchor);
  if (numbered) {
    assertUsableReviewHead(numbered, readConfiguredCanonicalBlock({context, chainId: network.chainId, block}));
  }
  return block;
}

// Only the admitted observation is public. The exact request stays local to this invocation.
export async function observeExchange(
  sessionPorts: ExchangeSessionPorts,
  network: ExchangeNetwork,
  input: ExchangeObservationInput,
  signal: AbortSignal,
  permission: WalletBoundAccountReference,
  headers = new BlockIdentities(network.chainId),
  previous?: ExchangeReviewMaterial,
): Promise<PreparedExchange | ApplicationFailure> {
  const selectAction = network.deployment.actions[exchangeRequestAction(input.request)];
  if (!selectAction || (input.request.chainId !== undefined && input.request.chainId !== network.chainId)) {
    return createExchangeFailure("exchange_chain_action_unsupported");
  }
  if (permission.account.chainId !== network.chainId) return createExchangeFailure("wallet_session_unusable");
  try {
    const captured = await captureTransactionSession(sessionPorts, network.chainId, input.request.account, input.actionExpiresAt, signal, permission);
    let prepared: Pick<PreparedExchange, "privateRequest" | "expectedEffect"> | undefined;
    const capability = network.chainId === ethereumMainnetId ? ethereumExchangeObservationCapability : exchangeObservationCapability;
    const observationInput = network.chainId === ethereumMainnetId ? admitEthereumObservationInput(input,captured.initial.account.address) : input;
    const binding = bindCapability({
      definition: capability, errorRegistry: exchangeErrorRegistry,
      invocationAuthority: network.invocationAuthority, createInvocationPorts: () => network.createInvocationPorts(captured.session),
      handler: async (admitted, context, observations) => {
        try {
          await captured.assertLive();
          const readAtBlock = await selectAction({headers, input: "actionExpiresAt" in admitted ? admitted : input, signal: context.signal, initial: captured.initial,
            connection: captured.connection, session: captured.session, ...(previous && {reviewedGasLimit: previous.request.gasLimit, reviewedExpiresAt: previous.review.observation.data.actionExpiresAt})});
          const data = await network.chainInvocations.run(context.signal, async chainContext => {
            const block = await resolveReviewBlock(network, chainContext, headers, previous?.review.observation.data.block);
            const prior = previous?.review.observation.data;
            const reviewedAtBlock = prior?.block.blockHash === block.anchor.blockHash ? prior : undefined;
            const result = await readAtBlock(chainContext, block, reviewedAtBlock);
            const current = parseCapabilityData(capability,result.data);
            const request = admitDynamicFeeTransactionRequest(result.request);
            if (compareCanonicalBlocks(current.block, block.anchor) !== 0) throw new ExchangeError("source_inconsistent");
            if (request.chainId !== network.chainId || request.from !== permission.account.address ||
                dynamicFeeRequestCommitment(request) !== current.walletRequestCommitment) {
              throw new ExchangeError("state_conflict");
            }
            const {conditions: expectedEffect} = network.deployment.decode(request, permission.account.address);
            if ("deployment" in current && (current.actionExpiresAt > input.actionExpiresAt ||
                request.value !== current.nativeValue || request.nonce !== current.state.confirmedNonce ||
                request.gasLimit !== current.gasLimit || request.maxFeePerGas !== current.intent.fees.maxFeePerGas ||
                request.maxPriorityFeePerGas !== current.intent.fees.maxPriorityFeePerGas ||
                canonicalJsonStringify(captureCanonicalJson(expectedEffect)) !==
                  canonicalJsonStringify(captureCanonicalJson(ethereumObservationExpectedEffect(current))))) {
              throw new ExchangeError("state_conflict");
            }
            if (previous) assertReviewedExchangeFacts(previous.review, current, expectedEffect);
            await captured.assertLive(current.actionExpiresAt);
            result.recordEvidence(current, observations);
            prepared = {privateRequest: request, expectedEffect};
            return current;
          });
          return {status: "success" as const, data};
        } catch (error) {
          const code = exchangeFailureCode(error) ?? (isContractAnalysisTargetNotFoundError(error) ? "exchange_contract_unavailable" : undefined) ??
            normalizePinnedEvmReadFailure(error, context.signal);
          if (code !== undefined) return {status: "failure" as const, code, issues: []};
          throw error;
        }
      },
    });
    const result = await new CapabilityBindingRegistry(new CapabilityRegistry([capability]), [binding])
      .invoke(capability, observationInput, {signal});
    if (!result.ok) return result;
    await captured.assertLive(result.data.actionExpiresAt);
    const review = exchangeObservationResultSchema.parse(result);
    // Revalidation consumes the fresh observation. Initial publication bounds the complete decision.
    if (previous && exceedsExchangeReviewLimit(review)) {
      return createExchangeFailure("exchange_capacity_exceeded");
    }
    if (!prepared) throw new TypeError("The exchange observation has no matching private request.");
    return {ok: true, review: deepFreezeValue(review), ...prepared};
  } catch (error) {
    const code = exchangeFailureCode(error);
    if (code !== undefined) return createExchangeFailure(code);
    throw error;
  }
}

export async function revalidateExchange(
  sessionPorts: ExchangeSessionPorts, network: ExchangeNetwork, material: ExchangeReviewMaterial, signal: AbortSignal, headers: BlockIdentities,
): Promise<ApplicationFailure | null> {
  createReviewedRequestReference(material.review, material.request);
  const {operationId, createdAt, actionExpiresAt, connection} = material.review.observation.data;
  const result = await observeExchange(sessionPorts, network,
    {request: material.command, operationId, createdAt, actionExpiresAt}, signal, connection.permission, headers, material);
  return result.ok ? null : result;
}
