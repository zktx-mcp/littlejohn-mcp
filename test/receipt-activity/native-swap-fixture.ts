import {exchangeQuoteSatisfiesConditions} from "../../src/review/observation.js";
import {expect} from "vitest";
import {createCapabilityInvocationAuthority, createObservationAuthority, ObservationAuthorityRegistry,
  parseUnsignedDecimal, parseHash32, parseUtcTimestamp, sourceReferenceSchema} from "../../src/core/index.js";
import {dynamicFeeRequestCommitment, admitDynamicFeeTransactionRequest} from "../../src/evm/transaction-request.js";
import {parseEvmAddress} from "../../src/evm/identities.js";
import {keccak256FromUtf8} from "../../src/evm/keccak256.js";
import {normalizeIncludedTransaction} from "../../src/chain/normalization.js";
import {serializeDynamicFeeRequest} from "../../src/chain/transaction-reads.js";
import {ethereumMainnetId, ethereumUsdc, nativeAssetUnitFor} from "../../src/registry/client.js";
import {ethereumEthUsdcPool, uniswapV4ContractAddresses, uniswapV4SwapTopic} from "../../src/protocols/uniswap-v4/client.js";
import {nativeV4Currency} from "../../src/protocols/uniswap-v4/identity.js";
import {ReceiptActivity} from "../../src/receipt-activity/application.js";
import type {NativeTransferSource, ReceiptDeployment, ReceiptInspectionDependencies} from "../../src/receipt-activity/inspection.js";
import {createReceiptFixture, reserveFixtureSend} from "./fixture.js";

export const router = parseEvmAddress("0x" + "aa".repeat(20));
const other = parseEvmAddress("0x" + "bb".repeat(20));
export const manager = ethereumEthUsdcPool.poolManager;
const topic = (address: string) => "0x" + address.slice(2).padStart(64, "0");

export interface NativeReceiptCase {
  readonly name: string;
  readonly direction: "input" | "output";
  readonly settlement: number;
  readonly final: number;
  readonly wrongRecipient?: boolean;
  readonly allowanceUnavailable?: boolean;
  readonly missing?: boolean;
  readonly eventNative?: number;
  readonly reverseTransfers?: boolean;
  readonly direct?: boolean;
  readonly exactNative?: boolean;
  readonly gas?: number;
  readonly result: "matched" | "mismatched" | "unavailable";
}

export async function createNativeReceiptFixture(sample: NativeReceiptCase, options: {wallet?:boolean; otherRecipient?:boolean; reverted?:boolean} = {}) {
    const fixture = await createReceiptFixture();
    let activity: ReceiptActivity | undefined;
    try {
      const {codec, deps, hash} = fixture;
      const account = {...fixture.reference.account, chainId: ethereumMainnetId};
      const input = sample.direction === "input";
      // This test deployment's call carries the reviewed raw USDC amount and ETH
      // cap/minimum. It is not a qualified Ethereum Universal Router deployment.
      const abi = [{type: "bool"}, {type:"bool"}, {type: "uint256"}, {type: "uint256"}, {type: "address"}, {type:"bool"}, {type:"uint256"}] as const;
      const basis = input === (sample.exactNative ?? false) ? "sent" : "received";
      const conditions = {basis, inputRelation:basis === "sent" ? "equal" as const : "at_most" as const,
        outputRelation:basis === "received" ? "equal" as const : "at_least" as const,
        input:{raw:parseUnsignedDecimal(input ? "10" : "20")}, output:{raw:parseUnsignedDecimal(input ? "20" : "6")}} as const;
      const quote = {amount:parseUnsignedDecimal(input ? (basis === "received" ? "10" : "20") : (basis === "sent" ? "7" : "20")),
        quoteGasEstimate:parseUnsignedDecimal("15000")};
      expect(exchangeQuoteSatisfiesConditions(conditions, quote)).toBe(true);
      const encode = (recipient: string) => codec.encodeParameters(abi,[input,basis === "sent",20n,input ? 10n : 6n,recipient,sample.direct ?? false,1800000000n]);
      const data = encode(options.otherRecipient ? other : account.address);
      const request = admitDynamicFeeTransactionRequest({...fixture.original.privateRequest, chainId: ethereumMainnetId,
        from: account.address, to: router, value: input ? "10" : "0", data});
      const reference = {...fixture.reference, account, walletRequestCommitment: dynamicFeeRequestCommitment({...request,data:encode(account.address)})};
      const wire = serializeDynamicFeeRequest(request);
      const position = {blockNumber: fixture.block.number, blockHash: fixture.block.hash, transactionIndex: "0x0", transactionHash: hash, removed: false};
      const logs = [
        {...position, logIndex: "0x0", address: ethereumUsdc.address,
          topics: [keccak256FromUtf8("Transfer(address,address,uint256)"), topic(input ? manager : account.address),
            topic(input ? account.address : manager)], data: codec.encodeParameters([{type:"uint256"}], [20n])},
        {...position, logIndex: "0x1", address: manager, topics: [uniswapV4SwapTopic, ethereumEthUsdcPool.poolId, topic(router)],
          data: codec.encodeParameters(["int128","int128","uint160","uint128","int24","uint24"].map(type => ({type})),
            [BigInt(sample.eventNative ?? sample.settlement) * (input ? -1n : 1n), input ? 20n : -20n, 1n << 96n, 100n, 0, 500])},
      ];
      const used = "0x" + (sample.gas ?? 21000).toString(16);
      const included = normalizeIncludedTransaction({...fixture.tx,...wire,input:data}, {...fixture.receipt,
        to:router,from:account.address,gasUsed:used,cumulativeGasUsed:used,status:options.reverted ? "0x0" : "0x1",logs:options.reverted ? [] : logs}, fixture.block, ethereumMainnetId);
      const nativeUnit = createObservationAuthority({clock:deps.clock,sourceClass:"official_document",owner:"Native asset definition",
        reference:sourceReferenceSchema.parse({kind:"public",sourceId:"native-ether-definition",uri:nativeAssetUnitFor(ethereumMainnetId)!.chainSource})});
      const rpc = deps.transactions.observationAuthority;
      const deployment: ReceiptDeployment = {
        chainId: ethereumMainnetId, poolManager: manager, nativePoolId: parseHash32(ethereumEthUsdcPool.poolId), allowances: deps.evm,
        router, permit2: uniswapV4ContractAddresses.permit2,
        decode(observed) {
          const [isInput, sentBasis, usdc, eth, who, direct, deadline] = codec.decodeParameters(abi, observed.data);
          const recipient = parseEvmAddress(String(who).toLowerCase());
          return {conditions: {kind:"swap", router, poolId:parseHash32(ethereumEthUsdcPool.poolId), payer:observed.from, recipient,
            tokenIn:isInput ? nativeV4Currency : ethereumUsdc.address, tokenOut:isInput ? ethereumUsdc.address : nativeV4Currency,
            basis:sentBasis ? "sent" : "received", deadline:parseUtcTimestamp(new Date(Number(deadline)*1000).toISOString()),
            input:{relation:sentBasis ? "equal" : "at_most", amount:parseUnsignedDecimal(String(isInput ? eth : usdc))},
            output:{relation:sentBasis ? "at_least" : "equal", amount:parseUnsignedDecimal(String(isInput ? usdc : eth))}},
            terms:isInput ? {kind:"prepaid",refundRecipient:recipient} : {kind:"payout",route:direct ? "direct" : "via_router"}};
        },
      };
      const profile: NativeTransferSource = {
        observationAuthority: rpc,
        async readTransfers(_context, observed) {
          const {block, transaction: {transactionHash}} = observed;
          expect(observed.receipt.transactionIndex).toEqual(included.receipt.transactionIndex);
          expect(block).toEqual(included.block);
          expect(transactionHash).toBe(hash);
          const recipient = sample.wrongRecipient ? other : account.address;
          const amount = (n: number) => parseUnsignedDecimal(String(n));
          const transfers = input ? [
            {from:router,to:manager,wei:amount(sample.settlement)}, ...(sample.final ? [{from:router,to:recipient,wei:amount(sample.final)}] : []),
          ] : sample.direct ? [{from:manager,to:recipient,wei:amount(sample.final)}] : [
            {from:manager,to:router,wei:amount(sample.settlement)}, ...(sample.final ? [{from:router,to:recipient,wei:amount(sample.final)}] : []),
          ];
          if (sample.reverseTransfers) transfers.reverse();
          return sample.missing ? null : {block,transactionHash,transfers:transfers.map((leg,transferIndex) => ({...leg,transferIndex}))};
        },
      };
      const previousBlock = {...included.block,
        blockNumber: parseUnsignedDecimal((BigInt(included.block.blockNumber) - 1n).toString()),
        blockHash: parseHash32("0x" + "39".repeat(32)),
        blockTimestamp: parseUtcTimestamp(new Date(Date.parse(included.block.blockTimestamp) - 12_000).toISOString()),
      };
      const blocks = new Map([included.block, previousBlock].map(block => [block.blockNumber, block]));
      const scope: ReceiptInspectionDependencies = {codec, nativeUnitAuthority:nativeUnit, nativeTransfers:profile, deployment, chain:{
        ...deps, invocationAuthority:createCapabilityInvocationAuthority(deps.clock,ethereumMainnetId),
        invocationPorts:{observations:new ObservationAuthorityRegistry(deps.clock,[rpc,nativeUnit])},
        reads:{...deps.reads,call: (context, block, call) =>
          sample.allowanceUnavailable && call.data.startsWith("0xdd62ed3e")
            ? Promise.resolve({status:"reverted" as const}) : deps.reads.call(context, block, call),
          resolveBlock: async (_context, selector) => {
            const anchor = selector.kind === "number" ? blocks.get(selector.blockNumber) : included.block;
            if (!anchor) throw new Error("Missing fixture block " + JSON.stringify(selector));
            return {anchor};
          }, readTokenDecimals:async()=>({status:"observed" as const,value:parseUnsignedDecimal("6")})},
        transactions:{...deps.transactions,readTransaction:async()=>({status:"included" as const,value:included}),
          finality:async()=>({status:"finalized" as const,head:included.block})},
      }};
      fixture.database.configuredChainStore().insertConfiguredChainIfAbsent(ethereumMainnetId);
      activity = new ReceiptActivity(scope,fixture.database.transactionLedgerStore());
      if (options.wallet !== false) activity.recordWalletTransaction(reserveFixtureSend(activity, account),{reference,transactionHash:hash,receivedAt:deps.clock.now()});
      return {fixture,scope,profile,activity,account,hash,reference,included,blocks,previousBlock,
        async close() {await activity!.close(); await fixture.close();}};
    } catch (error) {await activity?.close(); await fixture.close(); throw error;}
}
