import {createEvmCapabilitySuccessSchema} from "../evm/capability.js";
import { z } from "zod";
import {captureCanonicalJson, canonicalJsonStringify, getCapabilityDefinitionSnapshot, parseCapabilitySuccess, operationIdSchema, utcTimestampSchema, type CapabilitySuccess} from "../core/client.js";
import {defineEvmReadCapability} from "../evm/capability.js";
import {ethereumMainnetId,productChainId} from "../registry/client.js";
import {evmAddressSchema, type EvmAddress} from "../evm/identities.js";
import {ethereumExchangeRequestSchema, exchangeCommandSchema, feeReplacementRequestSchema} from "./exchange.js";
import { exchangeObservationSchema, type ExchangeObservation } from "./observation.js";
import { feeReplacementObservationSchema, type FeeReplacementObservation } from "./replacement-contract.js";
import { exchangeObservationCapabilityId, exchangeObservationEvidence } from "./evidence.js";
import { ethereumExchangeObservationSchema, type EthereumTransactionObservation } from "./ethereum-observation.js";
import { ethereumExchangeEvidence } from "./evidence.js";
import { exchangeFailureCodes } from "./errors.js";

export const exchangeObservationInputSchema = z.object({
  request: exchangeCommandSchema, operationId: operationIdSchema,
  createdAt: utcTimestampSchema, actionExpiresAt: utcTimestampSchema,
}).strict();
export type ExchangeObservationInput = z.infer<typeof exchangeObservationInputSchema>;
const observedAccount = z.object({kind:z.literal("address"),address:evmAddressSchema}).strict();
const ethereumObservationInputSchema = exchangeObservationInputSchema.omit({actionExpiresAt:true}).extend({
  request:z.union([
    ethereumExchangeRequestSchema.extend({account:observedAccount}),
    feeReplacementRequestSchema.extend({chainId:z.literal(ethereumMainnetId),account:observedAccount}),
  ]),
}).strict();
type EthereumObservationInput = z.infer<typeof ethereumObservationInputSchema>;

export function admitEthereumObservationInput(input: ExchangeObservationInput, address: EvmAddress): EthereumObservationInput {
  if (input.request.account.kind === "address" && input.request.account.address !== address) {
    throw new TypeError("Ethereum observation account differs from the request.");
  }
  return ethereumObservationInputSchema.parse({
    operationId:input.operationId, createdAt:input.createdAt,
    request:{...input.request,account:{kind:"address",address}},
  });
}
type RobinhoodTransactionObservation = ExchangeObservation | FeeReplacementObservation;
export type TransactionObservation = RobinhoodTransactionObservation | EthereumTransactionObservation;
const robinhoodObservationSchema = z.union([exchangeObservationSchema, feeReplacementObservationSchema]);
const transactionObservationSchema = z.union([robinhoodObservationSchema, ethereumExchangeObservationSchema]);
export type TransactionObservationInput = z.input<typeof transactionObservationSchema>;

function validateExchangeTime(data: TransactionObservation, context: {evaluatedAt: TransactionObservation["createdAt"]}): void | "review_expired" {
  if (data.createdAt > context.evaluatedAt) throw new TypeError("Exchange observation precedes its creation.");
  if (context.evaluatedAt >= data.actionExpiresAt) return "review_expired";
}

export const exchangeObservationCapability = defineEvmReadCapability<ExchangeObservationInput, RobinhoodTransactionObservation>({
  capabilityId: exchangeObservationCapabilityId, contractVersion: "1",
  inputSchema: exchangeObservationInputSchema, dataSchema: robinhoodObservationSchema,
  failureCodes: exchangeFailureCodes, evidence: exchangeObservationEvidence,
  validateDataContext: validateExchangeTime,
  validateIntrinsicData(data, context) {
    robinhoodObservationSchema.parse(data);
    for (const exclusion of exchangeObservationEvidence.staticScopeExclusions) context.assertDeclaredScopeExclusion(exclusion);
  },
  validateRequest(input, data) {
    if ((input.request.chainId ?? productChainId) !== data.intent.account.chainId) throw new TypeError("Exchange request chain mismatch.");
    if ("kind" in input.request) {
      if (!("replacement" in data) || input.operationId !== data.operationId || input.createdAt !== data.createdAt ||
          input.actionExpiresAt < data.actionExpiresAt || input.request.transactionHash !== data.intent.transactionHash ||
          canonicalJsonStringify(captureCanonicalJson(input.request.fees)) !== canonicalJsonStringify(captureCanonicalJson(data.intent.fees)) ||
          (input.request.account.kind === "address" && input.request.account.address !== data.intent.account.address)) {
        throw new TypeError("Fee replacement observation differs from its requested subject.");
      }
      return;
    }
    if ("replacement" in data || !("stockTokenAddress" in input.request)) throw new TypeError("Exchange observation changed its action.");
    if (input.operationId !== data.operationId || input.createdAt !== data.createdAt || input.actionExpiresAt !== data.actionExpiresAt ||
        input.request.stockTokenAddress !== data.intent.stockTokenAddress || input.request.direction !== data.intent.direction ||
        input.request.poolId !== data.intent.poolId || input.request.deadline !== data.intent.deadline ||
        input.request.replaces !== data.intent.replaces ||
        (input.request.gasLimit === undefined ? data.gasLimitSource !== "estimate" : data.gasLimitSource !== "user" || input.request.gasLimit !== data.gasLimit) ||
        input.request.conditions.basis !== data.intent.basis || input.request.conditions.inputRelation !== data.intent.inputRelation ||
        input.request.conditions.outputRelation !== data.intent.outputRelation || input.request.conditions.inputAmount !== data.intent.input.human ||
        input.request.conditions.outputAmount !== data.intent.output.human ||
        canonicalJsonStringify(captureCanonicalJson(input.request.fees)) !== canonicalJsonStringify(captureCanonicalJson(data.intent.fees)) ||
        (input.request.account.kind === "address" && input.request.account.address !== data.intent.account.address)) {
      throw new TypeError("Exchange observation differs from its requested subject.");
    }
  },
  validateSuccess(data, context) {
    if (data.block.chainId !== context.chainId) throw new TypeError("Exchange observation chain differs from its invocation.");
  },
});
const robinhoodObservationResultSchema = createEvmCapabilitySuccessSchema(
  getCapabilityDefinitionSnapshot(exchangeObservationCapability).capabilityId,
  "1",
  robinhoodObservationSchema,
).superRefine((value, context) => {
  const data = value.data;
  const intent = data.intent;
  // Reopening validates the complete retained observation and its evidence.
  // The original requested input is compared separately at production.
  const input = {
    operationId: data.operationId, createdAt: data.createdAt, actionExpiresAt: data.actionExpiresAt,
    request: "replacement" in data ? { kind: "replace_fees", account: { kind: "address", address: data.intent.account.address },
      transactionHash: data.intent.transactionHash, fees: data.intent.fees } : {
      account: { kind: "address", address: intent.account.address },
      stockTokenAddress: data.intent.stockTokenAddress, direction: data.intent.direction,
      poolId: data.intent.poolId, deadline: data.intent.deadline, fees: data.intent.fees,
      ...(data.intent.replaces === undefined ? {} : { replaces: data.intent.replaces }),
      ...(data.gasLimitSource === "user" ? { gasLimit: data.gasLimit } : {}),
      conditions: {
        basis: data.intent.basis, inputRelation: data.intent.inputRelation, outputRelation: data.intent.outputRelation,
        inputAmount: data.intent.input.human, outputAmount: data.intent.output.human,
      },
    },
  };
  try { parseCapabilitySuccess(exchangeObservationCapability, input, value); }
  catch { context.addIssue({ code: "custom", message: "Exchange Review evidence is inconsistent." }); }
});

export const ethereumExchangeObservationCapability = defineEvmReadCapability<EthereumObservationInput, EthereumTransactionObservation>({
  capabilityId: exchangeObservationCapabilityId, contractVersion: "3",
  inputSchema: ethereumObservationInputSchema, dataSchema: ethereumExchangeObservationSchema,
  failureCodes: exchangeFailureCodes, evidence: ethereumExchangeEvidence,
  validateDataContext: validateExchangeTime,
  validateIntrinsicData(data, context) {
    ethereumExchangeObservationSchema.parse(data);
    for (const exclusion of ethereumExchangeEvidence.staticScopeExclusions) context.assertDeclaredScopeExclusion(exclusion);
  },
  validateRequest({request, operationId, createdAt}, data) {
    const same = (a: unknown,b: unknown) => canonicalJsonStringify(captureCanonicalJson(a))===canonicalJsonStringify(captureCanonicalJson(b));
    if (operationId!==data.operationId || createdAt!==data.createdAt || request.account.address!==data.intent.account.address ||
        !same(request.fees,data.intent.fees)) throw new TypeError("Ethereum Review differs from the original request.");
    if ("replacement" in data) {
      if (!("kind" in request) || request.transactionHash!==data.intent.transactionHash) {
        throw new TypeError("Ethereum replacement differs from the original request.");
      }
    } else if ("kind" in request || request.poolId!==data.intent.poolId || request.direction!==data.intent.direction ||
        request.deadline!==data.intent.deadline || request.replaces!==data.intent.replaces ||
        (request.gasLimit===undefined ? data.gasLimitSource!=="estimate" : data.gasLimitSource!=="user" || request.gasLimit!==data.gasLimit) ||
        request.conditions.basis!==data.intent.basis || request.conditions.inputRelation!==data.intent.inputRelation ||
        request.conditions.outputRelation!==data.intent.outputRelation || request.conditions.inputAmount!==data.intent.input.human ||
        request.conditions.outputAmount!==data.intent.output.human) throw new TypeError("Ethereum swap differs from the original request.");
  },
  validateSuccess(data, context) {
    if (context.chainId!==ethereumMainnetId || data.block.chainId!==context.chainId) throw new TypeError("Ethereum invocation chain mismatch.");
  },
});
const ethereumObservationContract = getCapabilityDefinitionSnapshot(ethereumExchangeObservationCapability);
const ethereumObservationResultSchema = createEvmCapabilitySuccessSchema(
  ethereumObservationContract.capabilityId, ethereumObservationContract.contractVersion, ethereumExchangeObservationSchema,
).superRefine((value,context)=>{
  const data=value.data;
  const account={kind:"address" as const,address:data.intent.account.address};
  const request="replacement" in data ? {kind:"replace_fees" as const, chainId:ethereumMainnetId,account,
    transactionHash:data.intent.transactionHash,fees:data.intent.fees} : {
    chainId:ethereumMainnetId,account,direction:data.intent.direction,poolId:data.intent.poolId,deadline:data.intent.deadline,fees:data.intent.fees,
    ...(data.intent.replaces===undefined ? {} : {replaces:data.intent.replaces}),
    ...(data.gasLimitSource==="user" ? {gasLimit:data.gasLimit}:{}),
    conditions:{basis:data.intent.basis,inputRelation:data.intent.inputRelation,outputRelation:data.intent.outputRelation,
      inputAmount:data.intent.input.human,outputAmount:data.intent.output.human},
  };
  try { parseCapabilitySuccess(ethereumExchangeObservationCapability,{request,operationId:data.operationId,
    createdAt:data.createdAt},value); }
  catch { context.addIssue({code:"custom",message:"Ethereum exchange evidence is inconsistent."}); }
});
export const exchangeObservationResultSchema = z.union([robinhoodObservationResultSchema,ethereumObservationResultSchema]);
export type ExchangeObservationResult = CapabilitySuccess<TransactionObservation>;
export function validateExchangeObservation(input: ExchangeObservationInput,result: ExchangeObservationResult) {
  if (result.data.block.chainId===ethereumMainnetId) {
    parseCapabilitySuccess(ethereumExchangeObservationCapability,admitEthereumObservationInput(input,result.data.intent.account.address),result);
  }
  else parseCapabilitySuccess(exchangeObservationCapability,input,result);
}
