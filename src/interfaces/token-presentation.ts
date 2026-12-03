import type { TokenSelection, TokenSelectionReview } from "../token-catalog/client.js";
import { robinhoodStatusText, networkText, presentationCopy as copy, coverageText, tokenTextIssue, visibilityText } from "./presentation-copy.js";

type TokenReviewField = readonly [label: string, value: string];

export const selectionAccountFields = (account: TokenSelection["account"]): readonly TokenReviewField[] => [
  [copy.label.account, account.address], [copy.label.network, networkText(account.chainId)],
];

export const selectionTokenFields = (asset: TokenSelection["asset"], included: boolean): readonly TokenReviewField[] => [
  [copy.label.token, asset.address], [copy.title.tokenVisibility, visibilityText(included)],
];

export const selectionTargetFields = (
  account: TokenSelection["account"], asset: TokenSelection["asset"], included: boolean,
): readonly TokenReviewField[] => [...selectionAccountFields(account), ...selectionTokenFields(asset, included)];

// Complete human decision facts, separate from the canonical Review used by
// action admission. App and CLI compose these same groups in this order.
export const tokenReviewPresentation = (review: TokenSelectionReview) => Object.freeze({
  targetFields: selectionTargetFields(review.target.account, review.target.asset, review.precondition.previousSelection?.included === true),
  effect: copy.scope.tokenVisibility,
  metadataLimitations: review.kind === "add" ? (["name", "symbol"] as const).flatMap(field => {
    const text = review.decision[field];
    return text.status === "unavailable" ? [tokenTextIssue(field, text.reason)] : [];
  }) : [],
  metadataFields: review.kind === "add" ? [
    ...(["name", "symbol"] as const).map((field): TokenReviewField => {
      const text = review.decision[field];
      return [copy.label[field], text.status === "available" ? text.value : copy.label.unavailable];
    }),
    ...(review.fixedEvidence.officialEvidence === null ? [] : [[copy.label.robinhoodAssetStatus, robinhoodStatusText(review.fixedEvidence.officialEvidence.status)] as TokenReviewField]),
    ...(review.decision.officialClassification === "not_applicable" ? [] : [[copy.label.officialListing, review.decision.officialClassification === "official"
      ? copy.classification.robinhood_stock_token : copy.classification.custom_erc20] as TokenReviewField]),
  ] : [],
  classificationLimitation: review.kind === "add" && review.decision.officialClassification !== "not_applicable" ? copy.scope.officialClassification : null,
  warnings: review.kind === "add" ? review.decision.warningCodes.map(code => code === "decimals_unavailable"
    ? copy.scope.amountUnavailable : coverageText("partial")) : [],
});
