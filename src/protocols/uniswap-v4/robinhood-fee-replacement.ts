import {nativeV4Currency} from "./identity.js";
import {readAccountNonce} from "../../chain/transaction-reads.js";
import {checkReviewedBalance} from "../../review/revalidation.js";
import {admitDynamicFeeTransactionRequest, dynamicFeeRequestCommitment} from "../../evm/transaction-request.js";
import {productUsdgAsset} from "../../registry/client.js";
import {createErc20CallEncoder, decodeAbiBooleanResult, decodeAbiUint256Result} from "../../chain/index.js";
import {isActiveOfficialAsset, findOfficialAssetMember, projectOfficialAssetSnapshotEvidence} from "../../registry/index.js";
import {uniswapV4ContractAddresses} from "./client.js";
import {uniswapV4ConditionContracts} from "./contract-profile.js";
import {estimateExchangeGasLimit, readTransactionContractFacts} from "../../review/contract-reads.js";
import {assertReplacementNonce, readPendingReplacement, replacementReviewExpiry} from "../../review/pending-transaction.js";
import {assertHigherReplacementFees, feeReplacementRequestSchema} from "../../review/exchange.js";
import {replacementSemanticCommitment, type FeeReplacementObservation} from "../../review/replacement-contract.js";
import {ExchangeError} from "../../review/errors.js";
import {recordExchangeEvidence} from "../../review/evidence-recording.js";
import type { ExchangeActionContext, ExchangeBlockReader } from "../../review/preparation.js";
import type { RobinhoodExchangeDependencies } from "./robinhood-execution.js";

export function readRobinhoodFeeReplacement(dependencies: RobinhoodExchangeDependencies,
  {input, headers, reviewedExpiresAt, signal, initial, connection, session}: ExchangeActionContext): ExchangeBlockReader {
  const request = feeReplacementRequestSchema.parse(input.request);
  const account = initial.account;
  return async (chainContext, block, reviewedAtBlock) => {
    const {reads, transactions, evm} = dependencies;
    const pending = await readPendingReplacement(dependencies, chainContext, request.transactionHash, account, headers, reviewedExpiresAt);
    const actionExpiresAt = replacementReviewExpiry(input.actionExpiresAt, pending.deadline);
    const nonce = await readAccountNonce(transactions, chainContext, block, account.address, headers);
    assertReplacementNonce(nonce.confirmed, pending.request.nonce);
    try { assertHigherReplacementFees(pending.reference.fees, request.fees); }
    catch { throw new ExchangeError("exchange_replacement_unavailable"); }
    const conditions = pending.conditions;
    const token = conditions.kind === "swap" ? conditions.tokenIn : conditions.token;
    const tokenUnits = [];
    for (const tokenAddress of conditions.kind === "swap" ? [conditions.tokenIn, conditions.tokenOut] : [conditions.token]) {
      const decimals = await reads.readTokenDecimals(chainContext, block, tokenAddress);
      if (decimals.status !== "observed") throw new ExchangeError("exchange_contract_unavailable");
      tokenUnits.push({ asset: { kind: "erc20" as const, chainId: account.chainId, address: tokenAddress }, decimals: decimals.value, block: block.anchor });
    }
    const stockToken = conditions.kind === "swap"
      ? conditions.tokenIn === productUsdgAsset.address ? conditions.tokenOut : conditions.tokenIn
      : token === productUsdgAsset.address ? null : token;
    let official: FeeReplacementObservation["official"] = null;
    if (stockToken !== null) {
      const current = await dependencies.officialAssets.synchronize(signal);
      if (current.status === "unavailable") throw new ExchangeError(current.reason);
      const member = findOfficialAssetMember(current.snapshot, stockToken);
      if (!isActiveOfficialAsset(member)) throw new ExchangeError("exchange_asset_not_active");
      const verified = await dependencies.officialAssetReads.verifyAtBlock(member, block, chainContext);
      if (verified.status !== "verified") throw new ExchangeError("exchange_contract_unavailable");
      official = { member, snapshot: projectOfficialAssetSnapshotEvidence(current.snapshot), verification: verified.verification };
    }
    const encoder = await createErc20CallEncoder();
    const call = async (to: typeof token, data: ReturnType<typeof encoder.balanceOf>) => {
      const observed = await reads.call(chainContext, block, { to, data });
      if (observed.status !== "observed") throw new ExchangeError("exchange_conditions_unmet");
      return observed.value;
    };
    const inputBalance = decodeAbiUint256Result(await call(token, encoder.balanceOf(account.address)));
    checkReviewedBalance(reviewedAtBlock, token, inputBalance);
    const nativeBalance = await transactions.balance(chainContext, block, account.address);
    checkReviewedBalance(reviewedAtBlock, nativeV4Currency, nativeBalance);
    const erc20Allowance = decodeAbiUint256Result(await call(token, evm.erc20Allowance(account.address)));
    const permit2 = evm.decodePermitAllowance(await call(uniswapV4ContractAddresses.permit2, evm.permitAllowance(account.address, token)));
    const selected = await readTransactionContractFacts(reads, chainContext, block, uniswapV4ConditionContracts(conditions));
    const unsigned = admitDynamicFeeTransactionRequest({ ...pending.request, ...request.fees });
    const { gasLimit, ...callWithoutGas } = unsigned;
    await estimateExchangeGasLimit(transactions, chainContext, block, callWithoutGas, nativeBalance, gasLimit);
    const simulation = await transactions.simulate(chainContext, block, unsigned);
    if (simulation.status !== "returned" || (conditions.kind === "erc20_approval" && !decodeAbiBooleanResult(simulation.data))) {
      throw new ExchangeError("exchange_conditions_unmet");
    }
    if (dependencies.clock.now() >= actionExpiresAt) throw new ExchangeError("review_expired");
    const fields = {
      operationId: input.operationId, createdAt: input.createdAt, actionExpiresAt,
      intent: { kind: "replace_fees" as const, account, transactionHash: request.transactionHash, fees: request.fees },
      kind: conditions.kind, conditions, block: block.anchor,
      connection: { permission: initial.permission, account, expiresAt: connection.expiresAt, method: "eth_sendTransaction" as const,
        source: { kind: "wallet_session" as const, sourceId: session.sourceId, topicDigest: session.topicDigest } },
      official, state: { inputBalance, nativeBalance, confirmedNonce: nonce.confirmed, pendingNonce: nonce.pending, erc20Allowance, permit2 },
      contracts: selected.map(({ role, facts }) => ({ role, facts })),
      replacement: pending.reference, tokenUnits, gasLimit, walletRequestCommitment: dynamicFeeRequestCommitment(unsigned), simulation: "returned" as const,
    };
    return {
      data: {...fields, semanticCommitment: replacementSemanticCommitment(fields)},
      request: unsigned,
      recordEvidence: (data, writer) => recordExchangeEvidence(data, writer, dependencies, session, selected),
    };
  };
}
