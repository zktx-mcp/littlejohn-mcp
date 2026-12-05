import type {ContractVersion} from "./primitives.js";
import type { ZodType } from "zod";

import { captureCanonicalJson } from "./canonical-json.js";
import {
  ApplicationErrorRegistry,
  applicationFailureSchemaFor,
  assertApplicationErrorRegistry,
  createApplicationFailure,
  fieldIssuesFromInputError,
  type ApplicationFailure,
} from "./errors.js";
import { deepFreezeValue } from "./immutability.js";

declare const applicationContractType: unique symbol;

export interface ApplicationContract<PublicInput, InternalContext, Success, Version extends ContractVersion = ContractVersion> {
  readonly [applicationContractType]: {
    readonly publicInput: PublicInput;
    readonly internalContext: InternalContext;
    readonly success: Success;
  };
  readonly contractVersion: Version;
  readonly errorRegistry: ApplicationErrorRegistry;
  readonly inputSchema: ZodType<PublicInput>;
  readonly successSchema: ZodType<Success>;
  readonly failureCodes: readonly string[];
  parseInput(value: unknown): PublicInput;
  parseNormalizedInput(value: unknown): PublicInput;
  parsePublicSuccess(publicInput: unknown, value: unknown): Success;
  parseBoundSuccess(publicInput: unknown, internalContext: unknown, value: unknown): Success;
  parseFailure(value: unknown): ApplicationFailure;
  normalizeFailure(value: unknown): ApplicationFailure;
}

export type ApplicationContractPublicInput<Contract> =
  Contract extends ApplicationContract<infer Input, unknown, unknown> ? Input : never;
export type ApplicationContractInternalContext<Contract> =
  Contract extends ApplicationContract<unknown, infer Context, unknown> ? Context : never;
export type ApplicationContractSuccess<Contract> =
  Contract extends ApplicationContract<unknown, unknown, infer Success> ? Success : never;

export type ApplicationInputAdmission<Input> =
  | Readonly<{ readonly ok: true; readonly value: Input }>
  | Readonly<{ readonly ok: false; readonly failure: ApplicationFailure }>;

type ApplicationInputOwner = Readonly<{
  parseInput(value: unknown): unknown;
}> & (
  | Readonly<{ errorRegistry: ApplicationErrorRegistry }>
  | Readonly<{ applicationContract: Readonly<{ errorRegistry: ApplicationErrorRegistry }> }>
);

export const admitApplicationInput = <Owner extends ApplicationInputOwner>(
  contract: Owner,
  value: unknown,
): ApplicationInputAdmission<ReturnType<Owner["parseInput"]>> => {
  try {
    const parsed = contract.parseInput(value) as ReturnType<Owner["parseInput"]>;
    return Object.freeze({ ok: true, value: parsed });
  } catch (error) {
    const errorRegistry = "errorRegistry" in contract
      ? contract.errorRegistry
      : contract.applicationContract.errorRegistry;
    return Object.freeze({
      ok: false,
      failure: createApplicationFailure(
        errorRegistry,
        "invalid_input",
        fieldIssuesFromInputError(error),
      ),
    });
  }
};

export const defineApplicationContract = <PublicInput, InternalContext, Success, Version extends ContractVersion = "1">(options: Readonly<{
  contractVersion: Version;
  inputSchema: ZodType<PublicInput>;
  correlationInputSchema?: ZodType<PublicInput>;
  successSchema: ZodType<Success>;
  internalContextSchema: ZodType<InternalContext>;
  errorRegistry: ApplicationErrorRegistry;
  failureCodes: readonly string[];
  validatePublicSuccess?: (publicInput: PublicInput, success: Success) => void;
  validateBoundSuccess?: (
    publicInput: PublicInput,
    internalContext: InternalContext,
    success: Success,
  ) => void;
}>): ApplicationContract<PublicInput, InternalContext, Success, Version> => {
  assertApplicationErrorRegistry(options.errorRegistry);
  const failureCodes = Object.freeze([...options.failureCodes].sort());
  if (
    failureCodes.length === 0 ||
    new Set(failureCodes).size !== failureCodes.length ||
    !failureCodes.includes("invalid_input") ||
    !failureCodes.includes("internal_error")
  ) {
    throw new TypeError("Application contract failure codes are invalid.");
  }
  for (const code of failureCodes) options.errorRegistry.get(code);
  const failureSchema = applicationFailureSchemaFor(options.errorRegistry, failureCodes);
  const normalizedInputSchema = options.correlationInputSchema ?? options.inputSchema;

  const parseNormalizedInput = (value: unknown): PublicInput =>
    deepFreezeValue(normalizedInputSchema.parse(captureCanonicalJson(value)));

  const parsePublic = (publicInputValue: unknown, value: unknown): Readonly<{
    publicInput: PublicInput;
    success: Success;
  }> => {
    const publicInput = parseNormalizedInput(publicInputValue);
    const success = options.successSchema.parse(captureCanonicalJson(value));
    options.validatePublicSuccess?.(publicInput, success);
    return Object.freeze({ publicInput, success });
  };

  return Object.freeze({
    contractVersion: options.contractVersion,
    errorRegistry: options.errorRegistry,
    inputSchema: options.inputSchema,
    successSchema: options.successSchema,
    failureCodes,
    parseInput(value: unknown): PublicInput {
      return deepFreezeValue(options.inputSchema.parse(captureCanonicalJson(value)));
    },
    parseNormalizedInput,
    parsePublicSuccess(publicInputValue: unknown, value: unknown): Success {
      return deepFreezeValue(parsePublic(publicInputValue, value).success);
    },
    parseBoundSuccess(publicInputValue: unknown, internalContextValue: unknown, value: unknown): Success {
      const parsed = parsePublic(publicInputValue, value);
      const internalContext = options.internalContextSchema.parse(captureCanonicalJson(internalContextValue));
      options.validateBoundSuccess?.(parsed.publicInput, internalContext, parsed.success);
      return deepFreezeValue(parsed.success);
    },
    parseFailure(value: unknown): ApplicationFailure {
      return deepFreezeValue(failureSchema.parse(captureCanonicalJson(value)));
    },
    normalizeFailure(value: unknown): ApplicationFailure {
      try {
        return deepFreezeValue(failureSchema.parse(captureCanonicalJson(value)));
      } catch {
        return createApplicationFailure(options.errorRegistry, "internal_error");
      }
    },
  }) as ApplicationContract<PublicInput, InternalContext, Success, Version>;
};
