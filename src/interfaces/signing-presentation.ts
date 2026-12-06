import { presentationCopy as copy, statusCopy, networkText, networkBindingText, exactDataText, cardTimeText } from "./presentation-copy.js";
import { signingReviewSchema, type SigningOutcome } from "../review/signing-contracts.js";
import { personalSigningHex } from "../review/signing-payload.js";

export const signingReviewPresentation = (input: unknown, layout: "text" | "card" = "text") => {
  const review = signingReviewSchema.parse(input);
  const card = layout === "card";
  const personal = review.payload.kind === "personal" ? review.payload : null;
  const message = card && personal !== null ? personal.encoding === "hex" ? personalSigningHex(personal)
    : personal.value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\p{Cf}\p{Default_Ignorable_Code_Point}]/gu,
      character => exactDataText(character).slice(1, -1)) : null;
  const fields: readonly (readonly [string, string])[] = [[copy.label.account, review.account.address], [copy.label.network, networkText(review.account.chainId)],
    [copy.label.signingMethod, copy.method[review.method]], [copy.label.availableUntil, card ? cardTimeText(review.actionExpiresAt) : review.actionExpiresAt],
    [card ? "Signed data" : copy.label.networkBinding, review.payload.kind === "personal" || !Object.hasOwn(review.payload.domain, "chainId")
      ? copy.scope.noNetworkBinding : networkBindingText(networkText(review.account.chainId))],
    [card ? "Action" : copy.label.dataLimits, card ? "Signature only. No transaction is sent." : copy.scope.signing],
    ...(message === null ? [[copy.label.dataToSign, exactDataText(review.payload)] as const] : []),
  ];
  const bytes = personal === null ? null : [copy.label.messageBytes, personalSigningHex(personal)] as const;
  return {fields, bytes, message, exactPayload: message === null ? null : exactDataText(review.payload), expiresAt: review.actionExpiresAt};
};
export const signingReviewText = (input: unknown): string => {
  const {fields, bytes} = signingReviewPresentation(input);
  return [copy.title.signature, ...[...fields, ...(bytes === null ? [] : [bytes])].map(([label, value]) => `${label}: ${value}`)].join("\n");
};
export const signingStatusText = (status: SigningOutcome["status"]): string =>
  (status === "wallet_rejected" ? statusCopy.rejected : statusCopy[status]).message;
export const signingOutcomeText = (outcome: SigningOutcome): string => signingStatusText(outcome.status);
