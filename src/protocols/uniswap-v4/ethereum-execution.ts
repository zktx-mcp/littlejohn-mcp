import type {BlockIdentities} from "../../chain/block-identities.js";
import {readAccountNonce} from "../../chain/transaction-reads.js";
import {checkReviewedBalance, checkReviewedQuote} from "../../review/revalidation.js";
import {canonicalJsonStringify, captureCanonicalJson, parseHash32, parseUnsignedDecimal, utf8ByteLength} from "../../core/index.js";
import type {CanonicalClock, ObservationAuthority, ObservationWriter} from "../../core/index.js";
import {createErc20CallEncoder, decodeAbiBooleanResult, decodeAbiUint256Result, type EvmAbiCodec, type PinnedEvmReadPort} from "../../chain/index.js";
import type {TransactionChainReadPort} from "../../chain/transaction-reads.js";
import {evmAddressSchema, type EvmAddress} from "../../evm/identities.js";
import {admitDynamicFeeTransactionRequest, dynamicFeeRequestCommitment, dynamicFeeTransactionCallSchema} from "../../evm/transaction-request.js";
import {ethereumMainnetId, ethereumUsdc, ethereumUsdcDecimals, nativeAssetUnitDefinition} from "../../registry/client.js";
import {estimateExchangeGasLimit} from "../../review/contract-reads.js";
import {recordEthereumExchangeEvidence} from "../../review/evidence-recording.js";
import {canFundEthereumSwap, ethereumExchangeObservationSchema, ethereumExchangeSemanticCommitment, ethereumRequiredTransactionKind, ethereumExchangeStateSchema, ethereumExecutionFactsSchema, type EthereumTransactionObservation} from "../../review/ethereum-observation.js";
import {ExchangeError} from "../../review/errors.js";
import {assertHigherReplacementFees, ethereumExchangeRequestSchema, feeReplacementRequestSchema, resolveEthereumExchangeIntent} from "../../review/exchange.js";
import {exchangeLimits} from "../../review/limits.js";
import {exchangeQuoteSatisfiesConditions} from "../../review/observation.js";
import {assertReplacementNonce, readPendingReplacement, replacementReviewExpiry} from "../../review/pending-transaction.js";
import type {TransactionObservation} from "../../review/observation-contract.js";
import type {ExchangeAction, ExchangeDeployment} from "../../review/preparation.js";
import {TokenAmountInputError} from "../../evm/amounts.js";
import {ethereumEthUsdcPool, ethereumV4Execution} from "./deployment.js";
import {createEthereumV4Evm} from "./ethereum-evm.js";
import {nativeV4Currency} from "./identity.js";

interface EthereumExchangeDependencies {
  readonly clock: CanonicalClock;
  readonly reads: PinnedEvmReadPort;
  readonly transactions: TransactionChainReadPort;
  readonly nativeUnitAuthority: ObservationAuthority;
  readonly codec: EvmAbiCodec;
}
const deployment=ethereumV4Execution;
const pool=ethereumEthUsdcPool;
const usdc=ethereumUsdc.address;
const tokenControlAbi=[
  {type:"function",name:"paused",stateMutability:"view",inputs:[],outputs:[{type:"bool"}]},
  {type:"function",name:"isBlacklisted",stateMutability:"view",inputs:[{type:"address"}],outputs:[{type:"bool"}]},
] as const;
const runtimeTargets={
  router:deployment.router,permit2:deployment.permit2,quoter:deployment.quoter,poolManager:deployment.poolManager,
  stateView:deployment.stateView,usdc,usdcImplementation:deployment.usdcImplementation,
} as const;
const higherFees = (...fees: Parameters<typeof assertHigherReplacementFees>) => {
  try { assertHigherReplacementFees(...fees); }
  catch { throw new ExchangeError("exchange_replacement_unavailable"); }
};
const slotAddress = (word: string) => {
  if (!/^0x0{24}[a-f0-9]{40}$/u.test(word)) throw new ExchangeError("source_inconsistent");
  return evmAddressSchema.parse("0x"+word.slice(-40));
};

export function createEthereumExchangeDeployment(deps: EthereumExchangeDependencies): ExchangeDeployment {
  const {reads,transactions,codec}=deps;
  const evm=createEthereumV4Evm(codec);
  const pendingDependencies={clock:deps.clock,transactions,evm};
  async function observeAtBlock(
    context: Parameters<PinnedEvmReadPort["call"]>[0], block: Parameters<PinnedEvmReadPort["call"]>[1],
    account: EvmAddress, tokens: {input:EvmAddress;output?:EvmAddress}, swap: boolean, headers: BlockIdentities, reviewedAtBlock: TransactionObservation | undefined,
    originalNonce?: string,
  ) {
    const call = async (to:EvmAddress,data:ReturnType<EvmAbiCodec["encodeParameters"]>) => {
      const result=await reads.call(context,block,{to,data});
      if (result.status!=="observed") throw new ExchangeError("exchange_conditions_unmet");
      return result.value;
    };
    const runtimeIdentities = [];
    for (const [role,address] of Object.entries(runtimeTargets)) {
      const observed=await reads.readRuntimeCode(context,block,address);
      const expected=deployment.codes[role as keyof typeof runtimeTargets];
      if (!observed || observed.identity.codeHash!==expected.codeHash || observed.identity.byteLength!==expected.byteLength) {
        throw new ExchangeError("exchange_contract_unavailable");
      }
      runtimeIdentities.push([role,observed.identity]);
    }
    // This proxy uses the qualified ZeppelinOS slots for this specific deployment.
    if (!reads.readStorageWord) throw new ExchangeError("exchange_contract_unavailable");
    const implementation=slotAddress(await reads.readStorageWord(context,block,usdc,parseHash32(deployment.usdcImplementationSlot)));
    const administrator=slotAddress(await reads.readStorageWord(context,block,usdc,parseHash32(deployment.usdcAdminSlot)));
    if (implementation!==deployment.usdcImplementation || administrator===nativeV4Currency ||
        administrator===usdc || administrator===implementation) throw new ExchangeError("exchange_contract_unavailable");

    const decimals=await reads.readTokenDecimals(context,block,usdc);
    if (decimals.status!=="observed" || decimals.value!==String(ethereumUsdcDecimals) ||
        decodeAbiBooleanResult(await call(usdc,codec.encodeFunction(tokenControlAbi,"paused",[]))) ||
        decodeAbiBooleanResult(await call(usdc,codec.encodeFunction(tokenControlAbi,"isBlacklisted",[account])))) {
      throw new ExchangeError("exchange_contract_unavailable");
    }
    const encoder=await createErc20CallEncoder();
    const nativeBalance=await transactions.balance(context,block,account);
    checkReviewedBalance(reviewedAtBlock, nativeV4Currency, nativeBalance);
    const nonce=await readAccountNonce(transactions, context, block, account, headers);
    if (originalNonce !== undefined) assertReplacementNonce(nonce.confirmed, originalNonce);
    const balance=(token:EvmAddress) => token===nativeV4Currency ? nativeBalance
      : call(token,encoder.balanceOf(account)).then(decodeAbiUint256Result);
    const inputBalance=await balance(tokens.input);
    if (tokens.input !== nativeV4Currency) checkReviewedBalance(reviewedAtBlock, tokens.input, inputBalance);
    const outputBalance=tokens.output===undefined ? undefined : await balance(tokens.output);
    return {
      call,
      deploymentFacts:ethereumExecutionFactsSchema.parse({...Object.fromEntries(runtimeIdentities),implementation,administrator,decimals:decimals.value,
        paused:false,accountBlacklisted:false}),
      state:ethereumExchangeStateSchema.parse({inputBalance,...(outputBalance !== undefined && {outputBalance}),nativeBalance,confirmedNonce:nonce.confirmed,pendingNonce:nonce.pending,
        ...(tokens.input===nativeV4Currency ? {} : {
          erc20Allowance:decodeAbiUint256Result(await call(usdc,evm.erc20Allowance(account))),
          permit2:evm.decodePermitAllowance(await call(deployment.permit2,evm.permitAllowance(account,usdc))),
        }),
        ...(swap ? {slot0:evm.decodeSlot0(await call(deployment.stateView,evm.slot0()))} : {}),
      }),
    };
  }

  const finish = (
    fields: Omit<Extract<EthereumTransactionObservation,{pool:unknown}>,"semanticCommitment">
      | Omit<Extract<EthereumTransactionObservation,{replacement:unknown}>,"semanticCommitment">,
    request: ReturnType<typeof admitDynamicFeeTransactionRequest>, session: Parameters<ExchangeAction>[0]["session"],
  ) => {
    const data=ethereumExchangeObservationSchema.parse({...fields, semanticCommitment:ethereumExchangeSemanticCommitment(fields)});
    if (utf8ByteLength(canonicalJsonStringify(captureCanonicalJson(request)))>exchangeLimits.privateRequestUtf8Bytes) {
      throw new ExchangeError("exchange_capacity_exceeded");
    }
    return {data,request,recordEvidence:(
      admitted: TransactionObservation,
      writer: ObservationWriter,
    ) => {
      if (!("deployment" in admitted)) throw new TypeError("Ethereum execution evidence has another owner.");
      recordEthereumExchangeEvidence(admitted,writer,{
        execution:reads.observationAuthority,pending:transactions.observationAuthority,wallet:session.observationAuthority,
        unit:deps.nativeUnitAuthority,
      });
    }};
  };

  const validateSimulation = async (
    context: Parameters<PinnedEvmReadPort["call"]>[0],block: Parameters<PinnedEvmReadPort["call"]>[1],
    request: ReturnType<typeof admitDynamicFeeTransactionRequest>, kind: "swap" | "erc20_approval" | "permit2_approval",
  ) => {
    const result=await transactions.simulate(context,block,request);
    if (result.status!=="returned" || (kind==="erc20_approval" && !decodeAbiBooleanResult(result.data))) {
      throw new ExchangeError("exchange_conditions_unmet");
    }
  };

  return {
    chainId:ethereumMainnetId,poolManager:deployment.poolManager,permit2:deployment.permit2,router:deployment.router,
    nativePoolId:parseHash32(pool.poolId),decode:evm.decode,allowances:evm,
    actions:{
      swap({input, headers, reviewedExpiresAt, initial, connection, session, reviewedGasLimit}) {
        const request=ethereumExchangeRequestSchema.parse(input.request);
        if (request.poolId!==pool.poolId) throw new ExchangeError("exchange_pool_unsupported");
        const account=initial.account;
        const intent=(() => {
          try {
            const parsed=resolveEthereumExchangeIntent(request,account);
            evm.quote(parsed);
            return parsed;
          } catch (error) {
            if (error instanceof TokenAmountInputError) throw new ExchangeError("invalid_input");
            throw new ExchangeError("exchange_conditions_unmet");
          }
        })();
        return async (context,block,reviewedAtBlock) => {
          const observed=await observeAtBlock(context,block,account.address,{input:intent.input.token,output:intent.output.token},true,headers,reviewedAtBlock);
          const {state}=observed;
          if (!state.slot0 || state.slot0.sqrtPriceX96==="0") throw new ExchangeError("exchange_conditions_unmet");
          const predecessor=request.replaces===undefined ? undefined : await readPendingReplacement(pendingDependencies,context,request.replaces,account,headers,reviewedExpiresAt);
          if (predecessor===undefined && state.confirmedNonce!==state.pendingNonce) {
            throw new ExchangeError("exchange_conditions_unmet");
          }
          if (predecessor) {
            assertReplacementNonce(state.confirmedNonce, predecessor.request.nonce);
            higherFees(predecessor.reference.fees,intent.fees);
          }
          const quoted=evm.decodeQuote(await observed.call(deployment.quoter,evm.quote(intent)));
          const quote={amount:parseUnsignedDecimal(quoted.amount),quoteGasEstimate:parseUnsignedDecimal(quoted.quoteGasEstimate)};
          checkReviewedQuote(reviewedAtBlock, intent, quote.amount);
          if (!exchangeQuoteSatisfiesConditions(intent,quote) ||
              !canFundEthereumSwap(intent,state.inputBalance)) throw new ExchangeError("exchange_conditions_unmet");
          const kind=ethereumRequiredTransactionKind(intent,state);
          const native=evm.createCall(intent,kind);
          const proposed=dynamicFeeTransactionCallSchema.parse({type:"2",accessList:[],chainId:account.chainId,from:account.address,
            to:native.to,value:native.value,data:native.data,nonce:state.confirmedNonce,...intent.fees});
          const gasLimit=await estimateExchangeGasLimit(transactions,context,block,proposed,state.nativeBalance,reviewedGasLimit??request.gasLimit);
          const unsigned=admitDynamicFeeTransactionRequest({...proposed,gasLimit});
          await validateSimulation(context,block,unsigned,kind);
          return finish({
            operationId:input.operationId,createdAt:input.createdAt,actionExpiresAt:input.actionExpiresAt,intent,kind,block:block.anchor,
            connection:{permission:initial.permission,account,expiresAt:connection.expiresAt,method:"eth_sendTransaction",
              source:{kind:"wallet_session",sourceId:session.sourceId,topicDigest:session.topicDigest}},
            official:null,deployment:observed.deploymentFacts,nativeValue:unsigned.value,state,quote,pool:pool.poolKey,
            gasLimit:unsigned.gasLimit,gasLimitSource:request.gasLimit===undefined?"estimate":"user",
            walletRequestCommitment:dynamicFeeRequestCommitment(unsigned),simulation:"returned",
            ...(predecessor===undefined?{}:{predecessor:predecessor.reference}),
          },unsigned,session);
        };
      },
      replace_fees({input,headers,reviewedExpiresAt,initial,connection,session}) {
        const request=feeReplacementRequestSchema.parse(input.request);
        const account=initial.account;
        return async (context,block,reviewedAtBlock) => {
          const pending=await readPendingReplacement(pendingDependencies,context,request.transactionHash,account,headers,reviewedExpiresAt);
          const actionExpiresAt = replacementReviewExpiry(input.actionExpiresAt, pending.deadline);
          const {conditions}=pending;
          higherFees(pending.reference.fees,request.fees);
          const tokens=conditions.kind==="swap" ? {input:conditions.tokenIn,output:conditions.tokenOut} : {input:conditions.token};
          const observed=await observeAtBlock(context,block,account.address,tokens,conditions.kind==="swap",headers,reviewedAtBlock,pending.request.nonce);
          if (conditions.kind==="swap" && observed.state.slot0?.sqrtPriceX96==="0") throw new ExchangeError("exchange_replacement_unavailable");
          const unsigned=admitDynamicFeeTransactionRequest({...pending.request,...request.fees});
          const {gasLimit,...call}=unsigned;
          await estimateExchangeGasLimit(transactions,context,block,call,observed.state.nativeBalance,gasLimit);
          await validateSimulation(context,block,unsigned,conditions.kind);
          if (deps.clock.now()>=actionExpiresAt) throw new ExchangeError("review_expired");
          return finish({
            operationId:input.operationId,createdAt:input.createdAt,actionExpiresAt,
            intent:{kind:"replace_fees",account,transactionHash:request.transactionHash,fees:request.fees},
            block:block.anchor,kind:conditions.kind,conditions,
            connection:{permission:initial.permission,account,expiresAt:connection.expiresAt,method:"eth_sendTransaction",
              source:{kind:"wallet_session",sourceId:session.sourceId,topicDigest:session.topicDigest}},
            official:null,deployment:observed.deploymentFacts,nativeValue:unsigned.value,state:observed.state,
            replacement:pending.reference,
            tokenUnits:[tokens.input,...(tokens.output?[tokens.output]:[])].map(address=>({
              asset:{kind:address===nativeV4Currency?"native":"erc20",chainId:ethereumMainnetId,address},
              decimals:address===nativeV4Currency?nativeAssetUnitDefinition.decimals:String(ethereumUsdcDecimals),block:block.anchor,
            })),
            gasLimit,walletRequestCommitment:dynamicFeeRequestCommitment(unsigned),simulation:"returned",
          },unsigned,session);
        };
      },
    },
  };
}
