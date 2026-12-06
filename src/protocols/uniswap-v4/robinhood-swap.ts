import {nativeV4Currency} from "./identity.js";
import {readAccountNonce} from "../../chain/transaction-reads.js";
import {checkReviewedBalance, checkReviewedQuote} from "../../review/revalidation.js";
import { estimateExchangeGasLimit, readTransactionContractFacts } from "../../review/contract-reads.js";
import { assertReplacementNonce, readPendingReplacement } from "../../review/pending-transaction.js";
import {TokenAmountInputError} from "../../evm/amounts.js";
import {canonicalJsonStringify, captureCanonicalJson, parseUnsignedDecimal, utf8ByteLength} from "../../core/index.js";
import {admitDynamicFeeTransactionRequest, dynamicFeeRequestCommitment, dynamicFeeTransactionCallSchema, type DynamicFeeTransactionRequest} from "../../evm/transaction-request.js";
import {productUsdgAsset} from "../../registry/client.js";
import {createErc20CallEncoder, decodeAbiUint256Result, decodeAbiBooleanResult, type PinnedEvmReadPort, type RequiredErc8056Observation} from "../../chain/index.js";
import {isActiveOfficialAsset, findOfficialAssetMember, projectOfficialAssetSnapshotEvidence} from "../../registry/index.js";
import {getUniswapV4PoolCandidate, uniswapV4ContractAddresses} from "./client.js";
import {uniswapV4ContractRoles} from "./contract-profile.js";
import {exchangeLimits} from "../../review/limits.js";
import {assertHigherReplacementFees, parseExchangeRequest, resolveExchangeIntent} from "../../review/exchange.js";
import {UniswapV4UnsupportedIntentError} from "./evm.js";
import {ExchangeError} from "../../review/errors.js";
import {canFundRobinhoodSwap, exchangeObservationStateSchema, exchangeSemanticCommitment, exchangeQuoteSatisfiesConditions, requiredExchangeTransactionKind} from "../../review/observation.js";
import {recordExchangeEvidence} from "../../review/evidence-recording.js";
import type { ExchangeActionContext, ExchangeBlockReader } from "../../review/preparation.js";
import type { RobinhoodExchangeDependencies } from "./robinhood-execution.js";

export async function readRobinhoodSwap(dependencies: RobinhoodExchangeDependencies,
  {input, headers, reviewedExpiresAt, signal, initial, connection, session, reviewedGasLimit}: ExchangeActionContext): Promise<ExchangeBlockReader> {
  const request = parseExchangeRequest(input.request);
  const pool = (() => {
    try { return getUniswapV4PoolCandidate(request.poolId); }
    catch { throw new ExchangeError("exchange_pool_unsupported"); }
  })();
  if (pool.stockTokenAddress !== request.stockTokenAddress) throw new ExchangeError("exchange_pool_unsupported");
  const official = await dependencies.officialAssets.synchronize(signal);
  if (official.status === "unavailable") throw new ExchangeError(official.reason);
  const member = findOfficialAssetMember(official.snapshot, request.stockTokenAddress);
  if (!isActiveOfficialAsset(member)) throw new ExchangeError("exchange_asset_not_active");
  return async (chainContext, block, reviewedAtBlock) => {
    const {reads, transactions, evm} = dependencies;
    try {
      const verified = await dependencies.officialAssetReads.verifyAtBlock(member, block, chainContext);
      if (verified.status !== "verified") throw new ExchangeError("exchange_contract_unavailable");
      const tokenIn = request.direction === "buy" ? productUsdgAsset.address : member.contractAddress;
      const tokenOut = request.direction === "buy" ? member.contractAddress : productUsdgAsset.address;
      const inputDecimals = await reads.readTokenDecimals(chainContext, block, tokenIn);
      const outputDecimals = await reads.readTokenDecimals(chainContext, block, tokenOut);
      if (inputDecimals.status !== "observed" || outputDecimals.status !== "observed") throw new ExchangeError("exchange_contract_unavailable");
      const account = initial.account;
      const intent = resolveExchangeIntent({ request, account, inputDecimals: inputDecimals.value, outputDecimals: outputDecimals.value });
      const displayScaling: [RequiredErc8056Observation, RequiredErc8056Observation] = [
        await reads.readTokenDisplayScaling(chainContext, block, tokenIn),
        await reads.readTokenDisplayScaling(chainContext, block, tokenOut),
      ];
      const call = async (to: typeof tokenIn, data: Parameters<PinnedEvmReadPort["call"]>[2]["data"]) => {
        const result = await reads.call(chainContext, block, { to, data });
        if (result.status !== "observed") throw new ExchangeError("exchange_conditions_unmet");
        return result.value;
      };
      const encoder = await createErc20CallEncoder();
      const inputBalance = decodeAbiUint256Result(await call(tokenIn, encoder.balanceOf(account.address)));
      checkReviewedBalance(reviewedAtBlock, tokenIn, inputBalance);
      const outputBalance = decodeAbiUint256Result(await call(tokenOut, encoder.balanceOf(account.address)));
      const nativeBalance = await transactions.balance(chainContext, block, account.address);
      checkReviewedBalance(reviewedAtBlock, nativeV4Currency, nativeBalance);
      const nonce = await readAccountNonce(transactions, chainContext, block, account.address, headers);
      const predecessor = request.replaces === undefined ? undefined :
        await readPendingReplacement(dependencies, chainContext, request.replaces, account, headers, reviewedExpiresAt);
      if (predecessor === undefined && nonce.confirmed !== nonce.pending) {
        throw new ExchangeError("exchange_conditions_unmet");
      }
      if (predecessor !== undefined) {
        assertReplacementNonce(nonce.confirmed, predecessor.request.nonce);
        try { assertHigherReplacementFees(predecessor.reference.fees, request.fees); }
        catch { throw new ExchangeError("exchange_replacement_unavailable"); }
      }
      const erc20Allowance = decodeAbiUint256Result(await call(tokenIn, evm.erc20Allowance(account.address)));
      const permit2 = evm.decodePermitAllowance(await call(uniswapV4ContractAddresses.permit2, evm.permitAllowance(account.address, tokenIn)));
      const slot0 = evm.decodeSlot0(await call(uniswapV4ContractAddresses.stateView, evm.slot0(pool.poolId)));
      if (slot0.sqrtPriceX96 === "0") throw new ExchangeError("exchange_conditions_unmet");
      const quoted = evm.decodeQuote(await call(uniswapV4ContractAddresses.quoter, evm.quote(intent)));
      const quote = {amount:parseUnsignedDecimal(quoted.amount), quoteGasEstimate:parseUnsignedDecimal(quoted.quoteGasEstimate)};
      checkReviewedQuote(reviewedAtBlock, intent, quote.amount);
      if (!exchangeQuoteSatisfiesConditions(intent, quote) || !canFundRobinhoodSwap(intent, quote, inputBalance)) {
        throw new ExchangeError("exchange_conditions_unmet");
      }
      const addresses = {
        input_token: tokenIn, output_token: tokenOut,
        permit2: uniswapV4ContractAddresses.permit2, pool_manager: uniswapV4ContractAddresses.poolManager,
        quoter: uniswapV4ContractAddresses.quoter, router: uniswapV4ContractAddresses.router,
        state_view: uniswapV4ContractAddresses.stateView,
      };
      const selectedContracts = await readTransactionContractFacts(reads, chainContext, block,
        uniswapV4ContractRoles.map((role) => ({ role, target: addresses[role] })));
      const state = exchangeObservationStateSchema.parse({ inputBalance, outputBalance, nativeBalance, confirmedNonce: nonce.confirmed, pendingNonce: nonce.pending, erc20Allowance, permit2, slot0 });
      const kind = requiredExchangeTransactionKind(intent, state);
      const native = kind === "swap" ? evm.createSwap(intent) : evm.approval(intent, kind);
      const proposed = dynamicFeeTransactionCallSchema.parse({
        type: "2", accessList: [], chainId: account.chainId, from: account.address,
        to: native.to, value: native.value, data: native.data, nonce: nonce.confirmed, ...intent.fees,
      });
      const gasLimit = await estimateExchangeGasLimit(transactions, chainContext, block, proposed, nativeBalance,
        reviewedGasLimit ?? request.gasLimit);
      const unsigned = admitDynamicFeeTransactionRequest({ ...proposed, gasLimit });
      if (utf8ByteLength(canonicalJsonStringify(captureCanonicalJson(unsigned))) > exchangeLimits.privateRequestUtf8Bytes) {
        throw new ExchangeError("exchange_capacity_exceeded");
      }
      const simulation = await transactions.simulate(chainContext, block, unsigned);
      if (simulation.status !== "returned" || (kind === "erc20_approval" && !decodeAbiBooleanResult(simulation.data))) {
        throw new ExchangeError("exchange_conditions_unmet");
      }
      const fields = {
        operationId: input.operationId, createdAt: input.createdAt, actionExpiresAt: input.actionExpiresAt,
        intent, kind, block: block.anchor,
        connection: {
          permission: initial.permission, account, expiresAt: connection.expiresAt, method: "eth_sendTransaction" as const,
          source: { kind: "wallet_session" as const, sourceId: session.sourceId, topicDigest: session.topicDigest },
        },
        official: { member, snapshot: projectOfficialAssetSnapshotEvidence(official.snapshot), verification: verified.verification },
        pool: pool.poolKey, displayScaling, state, quote, gasLimit, gasLimitSource: request.gasLimit === undefined ? "estimate" as const : "user" as const,
        contracts: selectedContracts.map(({ role, facts }) => ({ role, facts })),
        walletRequestCommitment: dynamicFeeRequestCommitment(unsigned), simulation: "returned" as const,
        ...(predecessor === undefined ? {} : { predecessor: predecessor.reference }),
      };
      return {
        data: {...fields, semanticCommitment: exchangeSemanticCommitment(fields)},
        request: unsigned,
        recordEvidence: (data, writer) => recordExchangeEvidence(data, writer, dependencies, session, selectedContracts),
      };
    } catch (error) {
      if (error instanceof TokenAmountInputError) throw new ExchangeError("invalid_input");
      if (error instanceof UniswapV4UnsupportedIntentError) throw new ExchangeError("exchange_conditions_unmet");
      throw error;
    }
  };
}
