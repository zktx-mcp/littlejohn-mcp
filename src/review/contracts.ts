import { z } from "zod";
import {
  applicationFailureSchemaFor, canonicalJsonStringify, captureCanonicalJson,
  deepFreezeValue, jsonObject, operationIdSchema, utcTimestampSchema, utf8ByteLength,
} from "../core/client.js";
import { describeUniswapV4ExpectedEffect, uniswapV4ExpectedEffectSchema, type UniswapV4ExpectedEffect } from "../protocols/uniswap-v4/effects.js";
import { exchangeCommandSchema } from "./exchange.js";
import { ethereumObservationExpectedEffect } from "./ethereum-observation.js";
import { ExchangeError, exchangeErrorRegistry, exchangeFailureCodes } from "./errors.js";
import { requestReviewLimits } from "./request-limits.js";
import { requestInitiatedBySchema } from "./direct-decision.js";
import { exchangeObservationResultSchema, type ExchangeObservationResult } from "./observation-contract.js";

const failure = applicationFailureSchemaFor(exchangeErrorRegistry, exchangeFailureCodes);
export const readyExchangeReviewSchema = jsonObject({
  state: z.literal("ready_for_wallet_review"),
  observation: exchangeObservationResultSchema,
  expectedEffect: uniswapV4ExpectedEffectSchema,
}).strict().superRefine((value, context) => {
  const data = value.observation.data;
  const expected = "deployment" in data ? ethereumObservationExpectedEffect(data)
    : "replacement" in data ? data.conditions : describeUniswapV4ExpectedEffect(data.intent, data.kind);
  if (expected === undefined || canonicalJsonStringify(captureCanonicalJson(value.expectedEffect)) !== canonicalJsonStringify(captureCanonicalJson(expected))) {
    context.addIssue({ code: "custom", message: "Review effects differ from the committed native transaction." });
  }
});
export type ReadyExchangeReview = z.infer<typeof readyExchangeReviewSchema>;

export const exceedsExchangeReviewLimit = (value: unknown) =>
  utf8ByteLength(canonicalJsonStringify(captureCanonicalJson(value))) > requestReviewLimits.reviewUtf8Bytes;

export const exchangeReviewSchema = z.discriminatedUnion("state", [
  readyExchangeReviewSchema,
  jsonObject({
    state: z.literal("blocked"), operationId: operationIdSchema,
    createdAt: utcTimestampSchema, request: exchangeCommandSchema, failure,
  }).strict(),
  jsonObject({
    state: z.literal("refresh_required"), operationId: operationIdSchema, failure,
  }).strict(),
]).superRefine((value, context) => {
  if (exceedsExchangeReviewLimit(value)) {
    context.addIssue({ code: "custom", message: "The complete exchange Review exceeds its byte limit." });
  }
});
export type ExchangeReview = z.infer<typeof exchangeReviewSchema>;

export const createReadyExchangeReview = (observation: ExchangeObservationResult, expectedEffect: UniswapV4ExpectedEffect): ReadyExchangeReview => {
  const review = readyExchangeReviewSchema.parse({
    state: "ready_for_wallet_review", observation,
    expectedEffect,
  });
  // The largest direct-decision envelope also bounds the nested Review.
  const decision = {review, initiatedBy: "mcp_app"} satisfies ExchangeDirectDecision;
  if (exceedsExchangeReviewLimit(decision)) throw new ExchangeError("exchange_capacity_exceeded");
  return deepFreezeValue(review);
};

export const exchangeDirectDecisionSchema = jsonObject({
  review: readyExchangeReviewSchema,
  initiatedBy: requestInitiatedBySchema,
}).strict().superRefine((value, context) => {
  if (exceedsExchangeReviewLimit(value)) {
    context.addIssue({ code: "custom", message: "The complete exchange direct decision exceeds its byte limit." });
  }
});
export type ExchangeDirectDecision = z.infer<typeof exchangeDirectDecisionSchema>;
