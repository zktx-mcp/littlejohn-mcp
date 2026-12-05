import {assertCapabilityInvocationAuthority} from "../core/index.js";
import {evmChainIdSchema, type EvmChainId} from "../evm/identities.js";
import {ReceiptActivityError} from "../receipt-activity/errors.js";
import type {ReceiptInspectionDependencies} from "../receipt-activity/inspection.js";
import type {AdmitReviewDiscard} from "./material-port.js";
import { createRequestReviewMaterialStore } from "../runtime/request-review-material.js";
import type { ReviewPresentationSource } from "../runtime/presentation-snapshot.js";
import { toActivityTransactionRecord, type TransactionLedgerStore } from "../receipt-activity/contracts.js";
import { ReceiptActivity, readActivityPage } from "../receipt-activity/application.js";
import { receiptApplicationContracts, type ReceiptActivityPort } from "../receipt-activity/application-contracts.js";
import type { WalletRequestPort } from "../wallet/request-contract.js";
import { ExchangeCoordinator, type ExchangeExecutionScope } from "./coordinator.js";
import { exchangeApplicationContracts, type ExchangeApplicationPort } from "./application-contracts.js";
import type { ExchangeDeployment, ExchangeNetwork, ExchangeSessionPorts } from "./preparation.js";
import type { SigningCodec } from "../chain/signing-port.js";
import { SigningCoordinator } from "./signing-coordinator.js";
import { signingApplicationContracts, type SigningApplicationPort } from "./signing-application-contracts.js";

export interface ReviewApplication {
  readonly exchange: ExchangeApplicationPort;
  readonly signing: SigningApplicationPort;
  readonly activity: ReceiptActivityPort;
  readonly presentations: ReviewPresentationSource;
  readonly admitReviewDiscard: AdmitReviewDiscard;
  close(): Promise<void>;
}

export interface ReviewNetwork extends Omit<ReceiptInspectionDependencies, "deployment"> {
  readonly execution?: {
    readonly deployment: ExchangeDeployment;
    readonly createInvocationPorts: ExchangeNetwork["createInvocationPorts"];
  };
}

export const createReviewApplication = (input: Readonly<ExchangeSessionPorts & {
  networks: readonly ReviewNetwork[];
  signingCodec: SigningCodec;
  walletRequests: WalletRequestPort;
  ledger: TransactionLedgerStore;
}>): ReviewApplication => {
  const materials = createRequestReviewMaterialStore(input.clock);
  const receiptNetworks = new Map<EvmChainId, ReceiptActivity>();
  const executions = new Map<EvmChainId, ExchangeExecutionScope>();
  for (const {execution, ...network} of input.networks) {
    const chainId = evmChainIdSchema.parse(assertCapabilityInvocationAuthority(network.chain.invocationAuthority).chainId);
    if (receiptNetworks.has(chainId) || (execution && execution.deployment.chainId !== chainId)) {
      throw new TypeError("Duplicate or mismatched exchange network.");
    }
    const receipts = new ReceiptActivity({...network, ...(execution && {deployment: execution.deployment})}, input.ledger);
    receiptNetworks.set(chainId, receipts);
    if (execution) executions.set(chainId, {...execution, chainId, invocationAuthority: network.chain.invocationAuthority,
      chainInvocations: network.chain.chainInvocations, reads: network.chain.reads, receipts});
  }
  const activityFor = (chainId: EvmChainId) => {
    const activity = receiptNetworks.get(chainId);
    if (!activity) throw new ReceiptActivityError("invalid_input");
    return activity;
  };
  const coordinator = new ExchangeCoordinator({clock: input.clock, activeWallet: input.activeWallet, networks: executions,
    materials, wallet: input.walletRequests});
  const signing = new SigningCoordinator({ clock: input.clock, activeWallet: input.activeWallet,
    codec: input.signingCodec, materials, wallet: input.walletRequests });
  let closeWork: Promise<void> | undefined;
  return Object.freeze({
    signing: Object.freeze({
      start: async (value, signal) => {
        const command = signingApplicationContracts.start.parseInput(value);
        return signingApplicationContracts.start.parsePublicSuccess(command, await signing.start(command, signal));
      },
      get: (operationId) => signingApplicationContracts.get.parsePublicSuccess({ operationId }, { operationId, review: signing.get(operationId) }),
      cancel: (operationId) => signingApplicationContracts.cancel.parsePublicSuccess({ operationId }, signing.cancel(operationId)),
      confirm: (value, signal) => signing.confirm(value, signal),
      prepareConfirm: (value, signal) => signing.prepareConfirm(value, signal),
    } satisfies SigningApplicationPort),
    exchange: Object.freeze({
      start: async (value, signal) => {
        const request = exchangeApplicationContracts.start.parseInput(value);
        return exchangeApplicationContracts.start.parsePublicSuccess(request, await coordinator.start(request, signal));
      },
      get: (operationId) => exchangeApplicationContracts.get.parsePublicSuccess({ operationId }, coordinator.get(operationId)),
      cancel: (operationId) => exchangeApplicationContracts.cancel.parsePublicSuccess({ operationId }, coordinator.cancel(operationId)),
      confirm: (value, signal) => coordinator.confirm(value, signal),
      prepareConfirm: (value, signal) => coordinator.prepareConfirm(value, signal),
    } satisfies ExchangeApplicationPort),
    activity: Object.freeze({
      get: (value) => {
        const request = receiptApplicationContracts.get.parseInput(value);
        if (closeWork) throw new ReceiptActivityError("runtime_state_unavailable");
        const record = input.ledger.read(request.account, request.transactionHash);
        return receiptApplicationContracts.get.parsePublicSuccess(request, record && toActivityTransactionRecord(record));
      },
      list: (value) => {
        const request = receiptApplicationContracts.list.parseInput(value);
        if (closeWork) throw new ReceiptActivityError("runtime_state_unavailable");
        const result = readActivityPage(input.ledger, request.account, request.cursor?.after ?? null);
        return receiptApplicationContracts.list.parsePublicSuccess(request, { ...result,
          records: result.records.map(toActivityTransactionRecord),
          nextCursor: result.nextCursor === null ? null : { account: request.account, after: result.nextCursor } });
      },
      inspect: async (value, signal) => {
        const request = receiptApplicationContracts.inspect.parseInput(value);
        const receipts = activityFor(request.account.chainId);
        const result = await receipts.inspect(request.account, request.transactionHash, signal);
        return receiptApplicationContracts.inspect.parsePublicSuccess(request, { ...request,
          status: result.status, observation: result.observation,
          recorded: receipts.get(request.account, request.transactionHash) !== null,
          failure: result.status === "unavailable" ? result.failure : null,
        });
      },
    } satisfies ReceiptActivityPort),
    admitReviewDiscard: materials.admitReviewDiscard,
    presentations: Object.freeze({ readPresentation: (operationId: string) => materials.readPresentation(operationId) }),
    close(): Promise<void> {
      if (closeWork !== undefined) return closeWork;
      closeWork = (async () => {
        let failure: unknown;
        try { await signing.close(); } catch (error) { failure = error; }
        try { await coordinator.close(); } catch (error) { failure ??= error; }
        for (const activity of receiptNetworks.values()) {
          try { await activity.close(); } catch (error) { failure ??= error; }
        }
        if (failure !== undefined) throw failure;
      })();
      return closeWork;
    },
  });
};
