import type {EvmAccountIdentity} from "../../../evm/identities.js";
import { receiptApplicationContracts } from "../../../receipt-activity/application-contracts.js";
import { operationToolInputEvidence } from "../contracts.js";
import { admitToolReply, applicationIssue } from "./tool-result.js";
import { admitExchangeConfirmationResult } from "../../../review/application-contracts.js";
import { activityToolContracts } from "../../exchange-tool-contracts.js";
import { exchangeReviewSections, transactionRecordSections, walletReceiptLookupText } from "../../exchange-presentation.js";
import type { PresentationViewApp } from "./lifecycle.js";
import { replaceOperationRegion, presentTerminalResult, renderWalletTransactionOutcome, renderTransactionSections, renderReadFailure } from "./renderers.js";

export const mountTransactionResult = (
  app: PresentationViewApp, account: EvmAccountIdentity, operationId: string, value: unknown,
  article: HTMLElement, signal: AbortSignal,
): Promise<void> => {
  const result = admitExchangeConfirmationResult(operationId, value);
  if (result.kind === "wallet_result") {
    const node = renderWalletTransactionOutcome(result.outcome);
    if (result.outcome.status === "delivery_unknown") replaceOperationRegion(article, node);
    else presentTerminalResult(article, node);
  } else presentTerminalResult(article, renderTransactionSections(exchangeReviewSections(result.review, "card")));
  if (result.kind === "wallet_result" && result.outcome.status === "hash_returned" && result.outcome.recording === "recorded") {
    const {transactionHash, lookup} = result.outcome;
    const input = { account, transactionHash };
    return (async () => {
      try {
        const read = await app.callServerTool({ name: activityToolContracts.get.mcp.name, arguments: input }, { signal });
        if (signal.aborted) return;
        const admitted = admitToolReply(read, { hostName: app.getHostVersion()?.name, toolName: activityToolContracts.get.mcp.name,
          inputEvidence: operationToolInputEvidence(input) }, {
          success: (value) => receiptApplicationContracts.get.parsePublicSuccess(input, value),
          failure: (value) => applicationIssue(receiptApplicationContracts.get.parseFailure(value)),
        });
        if (!admitted.ok) {
          // Keep the received Wallet/hash result; this failure belongs only to its detail read.
          article.querySelector(".operation-region")?.append(renderReadFailure("details", admitted.issue));
          return;
        }
        if (admitted.value === null) {
          article.querySelector(".operation-region")?.append(renderReadFailure("details", undefined));
          return;
        }
        const sections = transactionRecordSections(admitted.value, "card");
        presentTerminalResult(article, renderTransactionSections(lookup === "failed"
          ? [...sections, {title: "Initial chain lookup", lines: [walletReceiptLookupText(lookup)]}]
          : sections));
      } catch {
        if (!signal.aborted) article.querySelector(".operation-region")?.append(renderReadFailure("details", undefined));
      }
    })();
  }
  return Promise.resolve();
};
