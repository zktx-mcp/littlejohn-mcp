import { tokenInspectCapability } from "../../src/token-catalog/contracts.js";
import {parseEvmAddressInput} from "../../src/evm/address-input.js";
import {parseEvmChainId} from "../../src/evm/identities.js";
import { tokenCatalogErrorRegistry } from "../../src/token-catalog/errors.js";
import { TokenCatalogOperationError } from "../../src/token-catalog/operation-error.js";
import type {
  AccountTokenSelectionReadPort,
  TokenCatalogInspectionPort,
  TokenCatalogManagementApplicationPort,
  TokenCatalogQueryApplicationPort,
} from "../../src/token-catalog/ports.js";
import { bindForHarness, createCapabilityHarness } from "../core/capability-harness.js";

const failure = (code: string) => new TokenCatalogOperationError(code).failure;
const account = Object.freeze({
  chainId: parseEvmChainId("eip155:4663"),
  address: parseEvmAddressInput(`0x${"11".repeat(20)}`),
});

export interface TokenCatalogInterfaceHarnessPorts {
  readonly accountTokenSelectionRead: AccountTokenSelectionReadPort;
  readonly tokenInspection: TokenCatalogInspectionPort;
  readonly tokenCatalogQueries: TokenCatalogQueryApplicationPort;
  readonly tokenCatalogManagement: TokenCatalogManagementApplicationPort;
}

export const tokenCatalogInterfaceHarnessPorts = (): TokenCatalogInterfaceHarnessPorts => {
  const tokenInspection = bindForHarness(
    tokenInspectCapability,
    createCapabilityHarness(),
    async () => ({ status: "failure", code: "internal_error", issues: [] }),
    tokenCatalogErrorRegistry,
  );
  return Object.freeze({
    tokenInspection,
    accountTokenSelectionRead: Object.freeze({
      isAccountRetained: () => false,
      getState: () => undefined,
      getForAccount: () => undefined,
      listIncludedForAccount: () => Object.freeze({ selections: [], nextCursor: null }),
    }),
    tokenCatalogQueries: Object.freeze({
      getSelection: async () => failure("token_selection_not_found"),
      listSelections: async () => Object.freeze({ account, selections: [], nextCursor: null }),
    }),
    tokenCatalogManagement: Object.freeze({
      prepareReview: async (): Promise<never> => {throw new Error("No prepared Review is expected.");},
      getReviewSource: (): never => {throw new Error("No saved Review is expected.");},
      discardPreparedReview() {},
      review: async () => failure("internal_error"),
      decide: async () => failure("internal_error"),
      readStoredOperation: () => {throw new TokenCatalogOperationError("token_operation_not_found");},
      getOperation: () => failure("token_operation_not_found"),
    }),
  });
};
