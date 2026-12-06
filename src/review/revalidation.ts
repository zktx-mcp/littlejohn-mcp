import {canonicalJsonStringify, captureCanonicalJson} from "../core/index.js";
import type {UniswapV4ExpectedEffect} from "../protocols/uniswap-v4/effects.js";
import {nativeV4Currency} from "../protocols/uniswap-v4/identity.js";
import type {ResolvedExchangeIntent, EthereumExchangeIntent} from "./exchange.js";
import type {ReadyExchangeReview} from "./contracts.js";
import {ExchangeError} from "./errors.js";
import type {TransactionObservation} from "./observation-contract.js";

export function checkReviewedBalance(prior: TransactionObservation | undefined, asset: string, amount: string): void {
  if (!prior) return;
  const input = "replacement" in prior
    ? prior.conditions.kind === "swap" ? prior.conditions.tokenIn : prior.conditions.token
    : prior.intent.input.token;
  if ((asset === nativeV4Currency && prior.state.nativeBalance !== amount) ||
      (asset === input && prior.state.inputBalance !== amount)) throw new ExchangeError("source_inconsistent");
}

export function checkReviewedQuote(prior: TransactionObservation | undefined,
  intent: ResolvedExchangeIntent | EthereumExchangeIntent, amount: string): void {
  if (!prior || "replacement" in prior) return;
  const original = prior.intent;
  const side = intent.basis === "sent" ? "input" : "output";
  if (original.poolId === intent.poolId && original.input.token === intent.input.token &&
      original.basis === intent.basis && original[side].raw === intent[side].raw && prior.quote.amount !== amount) {
    throw new ExchangeError("source_inconsistent");
  }
}

// A newer canonical observation can satisfy the same decision. The analysis digest
// includes its block; compare the actual code, sources and controls across the two reads.
function fixedFacts(data: TransactionObservation) {
  return {
    intent: data.intent,
    kind: data.kind,
    connection: data.connection,
    nonce: data.state.confirmedNonce,
    erc20Allowance: data.state.erc20Allowance ?? null,
    permit2: data.state.permit2 ?? null,
    ...("deployment" in data ? {deployment:data.deployment,nativeValue:data.nativeValue} : {}),
    contracts: ("contracts" in data ? data.contracts : []).map(({role, facts}) => {
      const {block, sourceAnalysisDigest, ...identityAndControls} = facts;
      return {role, facts: identityAndControls};
    }),
    walletRequestCommitment: data.walletRequestCommitment,
    ...("replacement" in data ? {
      replacement: data.replacement,
      conditions: data.conditions,
      tokenUnits: data.tokenUnits.map(({asset, decimals}) => ({asset, decimals})),
    } : {
      officialMember: data.official?.member ?? null,
      predecessor: data.predecessor ?? null,
    }),
  };
}

export function assertReviewedExchangeFacts(original: ReadyExchangeReview, current: TransactionObservation, expectedEffect: UniswapV4ExpectedEffect): void {
  const encode = (data: TransactionObservation, effect: UniswapV4ExpectedEffect) =>
    canonicalJsonStringify(captureCanonicalJson({facts: fixedFacts(data), effect}));
  if (encode(original.observation.data, original.expectedEffect) !== encode(current, expectedEffect)) {
    throw new ExchangeError("state_conflict");
  }
}
