import {dynamicFeeRequestCommitment} from "../evm/transaction-request.js";
import {type EvmAccountIdentity} from "../evm/identities.js";
import {type Hash32, type UtcTimestamp} from "../core/index.js";
import { dynamicFeeRequestFromTransaction } from "../chain/transaction-reads.js";
import type { BlockIdentities } from "../chain/block-identities.js";
import type { ChainInvocationContext } from "../chain/invocation-lifecycle.js";
import type { CanonicalClock } from "../core/index.js";
import type { TransactionChainReadPort } from "../chain/transaction-reads.js";
import type { UniswapV4Evm } from "../protocols/uniswap-v4/evm.js";
import { pendingReplacementSchema } from "./pending-contract.js";
import { ExchangeError } from "./errors.js";

export const readPendingReplacement = async (
  dependencies: Readonly<{clock: CanonicalClock; transactions: TransactionChainReadPort; evm: Pick<UniswapV4Evm, "decodeCall">}>,
  context: ChainInvocationContext,
  hash: Hash32,
  account: EvmAccountIdentity,
  headers: BlockIdentities,
  reviewedExpiresAt?: UtcTimestamp,
) => {
  const observed = await dependencies.transactions.readTransaction(context, hash, headers);
  if (observed.status !== "pending" || observed.transaction.chainScope !== account.chainId ||
      observed.transaction.from !== account.address) throw new ExchangeError("exchange_replacement_unavailable");
  try {
    const request = dynamicFeeRequestFromTransaction(observed.transaction);
    const conditions = dependencies.evm.decodeCall(request, account.address);
    const deadline = conditions.kind === "swap" ? conditions.deadline :
      conditions.kind === "permit2_approval" ? conditions.expiration : null;
    const now = dependencies.clock.now();
    if (context.signal.aborted) throw new ExchangeError("request_aborted");
    if (reviewedExpiresAt !== undefined && now >= reviewedExpiresAt) throw new ExchangeError("review_expired");
    if (deadline !== null && now >= deadline) throw new ExchangeError("exchange_replacement_unavailable");
    const reference = pendingReplacementSchema.parse({
      transactionHash: hash, walletRequestCommitment: dynamicFeeRequestCommitment(request),
      nonce: request.nonce, gasLimit: request.gasLimit,
      fees: { maxFeePerGas: request.maxFeePerGas, maxPriorityFeePerGas: request.maxPriorityFeePerGas },
    });
    return Object.freeze({ request, reference, conditions, deadline });
  } catch (error) {
    if (error instanceof ExchangeError) throw error;
    throw new ExchangeError("exchange_replacement_unavailable");
  }
};

export function assertReplacementNonce(confirmed: string, original: string): void {
  if (confirmed !== original) throw new ExchangeError("exchange_replacement_unavailable");
}

export const replacementReviewExpiry = (reviewExpiry: UtcTimestamp, originalExpiry: UtcTimestamp | null): UtcTimestamp =>
  originalExpiry !== null && originalExpiry < reviewExpiry ? originalExpiry : reviewExpiry;
