import { getRuntimeOperationFailure, StoredRowReadError } from "../../runtime/errors.js";
import { getWalletOperationFailure } from "../../wallet/operation-error.js";
import { getTokenCatalogOperationFailure } from "../../token-catalog/operation-error.js";
import { createApplicationFailure, type ApplicationFailure } from "../../core/index.js";
import { cardErrorDefinitions, cardErrorRegistry } from "./card-contract.js";
import { exchangeInterfaceErrorMappings } from "../../review/error-mappings.js";
import { tokenCatalogInterfaceErrorMappingDefinitions } from "../../token-catalog/client.js";
import {stockTokenPricesInterfaceErrorMappingDefinitions} from "../../stock-token-prices/error-definitions.js";

export const cardInterfaceErrorMappings = exchangeInterfaceErrorMappings.extend(cardErrorRegistry, [...tokenCatalogInterfaceErrorMappingDefinitions,
  ...stockTokenPricesInterfaceErrorMappingDefinitions, ...cardErrorDefinitions.map((value) => ({
  code: value.code, httpStatus: 409 as const, problemTitle: value.message, cliExitCode: 2 as const,
}))]);
export class CardError extends Error {
  readonly failure: ApplicationFailure;
  constructor(code: string) {
    const failure = createApplicationFailure(cardErrorRegistry, code);
    super(failure.error.message);
    this.name = "CardError";
    this.failure = failure;
  }
}

export class CardReadUnavailable extends CardError {
  constructor() { super("runtime_state_unavailable"); }
}

export const cardStoredReadError = (error: unknown): CardError => {
  if (error instanceof CardError) return error;
  const failure = getRuntimeOperationFailure(error) ?? getWalletOperationFailure(error) ?? getTokenCatalogOperationFailure(error);
  if (error instanceof Error && error.cause instanceof StoredRowReadError) {
    return error.cause.reason === "inconsistent" ? new CardError("presentation_inconsistent") : new CardReadUnavailable();
  }
  if (failure?.error.code === "runtime_busy") return new CardReadUnavailable();
  return new CardError(failure?.error.code ?? "internal_error");
};
