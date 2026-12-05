import {describe,expect,it,vi} from "vitest";
import {createChainInvocationLifecycle,createErc20CallEncoder,type EvmAbiCodec} from "../../src/chain/index.js";
import {ChainOperationError} from "../../src/chain/errors.js";
import {createPinnedEvmReadPort} from "../../src/chain/protocol-reads.js";
import {createBoundedRpcRequester} from "../../src/chain/rpc.js";
import {normalizeIncludedTransaction,normalizeRpcBlockAnchor,normalizeRpcTransaction} from "../../src/chain/normalization.js";
import {serializeDynamicFeeRequest} from "../../src/chain/transaction-reads.js";
import type {NativeSwapReceipt} from "../../src/receipt-activity/native-swap.js";
import {createReceiptInspector} from "../../src/receipt-activity/inspection.js";
import {activityTransactionRecordSchema,toActivityTransactionRecord,transactionLedgerRecordSchema} from "../../src/receipt-activity/contracts.js";
import type {WalletRequestInput,WalletTransactionResponse} from "../../src/wallet/request-contract.js";
import {createSigningCodec} from "../../src/chain/evm-standard.js";
import {createCapabilityInvocationAuthority,createObservationAuthority,ObservationAuthorityRegistry,parseHash32,parseHexBytes,parseUnsignedDecimal,sourceReferenceSchema} from "../../src/core/index.js";
import {parseEvmAddress} from "../../src/evm/identities.js";
import {keccak256FromUtf8} from "../../src/evm/keccak256.js";
import {ethereumEthUsdcPool,ethereumV4Execution as deployment} from "../../src/protocols/uniswap-v4/deployment.js";
import {uniswapV4PackageRegistration} from "../../src/protocols/uniswap-v4/register.js";
import {nativeV4Currency} from "../../src/protocols/uniswap-v4/identity.js";
import {uniswapV4SwapTopic} from "../../src/protocols/uniswap-v4/client.js";
import {createEthereumV4Evm} from "../../src/protocols/uniswap-v4/ethereum-evm.js";
import {exchangeReviewSections,transactionRecordSections,transactionSectionsText} from "../../src/interfaces/exchange-presentation.js";
import {PresentationCardApplication} from "../../src/interfaces/mcp-app/card-application.js";
import {PresentationWorkBudget} from "../../src/interfaces/presentation-work.js";
import {ethereumMainnetId,ethereumUsdc,nativeAssetUnitFor} from "../../src/registry/client.js";
import {exchangeApplicationContracts} from "../../src/review/application-contracts.js";
import {ethereumExchangeSemanticCommitment} from "../../src/review/ethereum-observation.js";
import {createReviewApplication} from "../../src/review/application.js";
import {ethereumExchangeRequestSchema} from "../../src/review/exchange.js";
import {createPresentationSnapshot} from "../../src/runtime/presentation-snapshot-server.js";
import {createOperationId} from "../../src/runtime/operation-id.js";
import {createOwnerInstanceId} from "../../src/runtime/runtime-identity.js";
import {walletConnectionDataSchema} from "../../src/wallet/connection-contract.js";
import {createReceiptLedgerFixture} from "../receipt-activity/fixture.js";
import {activeWalletFixturePort} from "../wallet/account-fixture.js";
import {transactionAttempt} from "../wallet/transaction-attempt-fixture.js";
import {canonicalJsonStringify, captureCanonicalJson} from "../../src/core/client.js";
import {createExchangeFixture} from "./fixture.js";

const slotWord = (address: string) => parseHash32("0x"+address.slice(2).padStart(64,"0"));
const selector = (signature: string) => keccak256FromUtf8(signature).slice(0,10);
const usdc = ethereumUsdc.address;
const signal = new AbortController().signal;
const deadlineSeconds = 1798761600;
const caller = "0x0000000000000000000000000000000000000001";

// Compare the four Wallet requests to the qualified Router's verified execute
// ABI and V4 action tuples, without using the production builder or decoder.
function walletSwapBytes(codec: EvmAbiCodec, nativeIn: boolean, exactIn: boolean, change?: "recipient"|"min_hop"|"weth"|"optional") {
  const eth = "0x0000000000000000000000000000000000000000";
  const tuple = {type:"tuple",components:[
    {name:"pool",type:"tuple",components:[
      {name:"currency0",type:"address"},{name:"currency1",type:"address"},{name:"fee",type:"uint24"},
      {name:"tickSpacing",type:"int24"},{name:"hooks",type:"address"},
    ]},
    {name:"zeroForOne",type:"bool"},{name:"amount",type:"uint128"},{name:"limit",type:"uint128"},
    ...(change==="min_hop"?[{name:"minHopPriceX36",type:"uint256"}]:[]),{name:"hookData",type:"bytes"},
  ]};
  const swap = codec.encodeParameters([tuple],[{
    pool:{currency0:change==="weth"?"0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2":eth,
      currency1:usdc,fee:500,tickSpacing:10,hooks:eth},
    zeroForOne:nativeIn,amount:exactIn?10n:20n,limit:exactIn?20n:10n,
    ...(change==="min_hop"?{minHopPriceX36:1n}:{}),hookData:"0x",
  }]);
  const input = nativeIn?eth:usdc;
  const output = nativeIn?usdc:eth;
  const take = (token:string, recipient:string, amount:bigint) =>
    codec.encodeParameters([{type:"address"},{type:"address"},{type:"uint256"}],[token,recipient,amount]);
  const args = [swap, exactIn||nativeIn
    ? codec.encodeParameters([{type:"address"},{type:"uint256"},{type:"bool"}],[input,10n,true])
    : codec.encodeParameters([{type:"address"},{type:"uint256"}],[input,10n]),
  take(output,change==="recipient"?eth:caller,exactIn?0n:20n)];
  if (nativeIn&&!exactIn) args.push(take(eth,caller,0n));
  const actions=exactIn?"0x060b0e":nativeIn?"0x080b0e0e":"0x080c0e";
  const packed = codec.encodeParameters([{type:"bytes"},{type:"bytes[]"}],[actions,args]);
  const execute = codec.encodeParameters([{type:"bytes"},{type:"bytes[]"},{type:"uint256"}],
    [change==="optional"?"0x90":"0x10",[packed],BigInt(deadlineSeconds)]);
  return parseHexBytes("0x3593564c"+execute.slice(2));
}

async function setup(otherToken = parseEvmAddress("0x"+"ce".repeat(20))) {
  const base=createExchangeFixture();
  const {deps,codec}=base;
  const account={chainId:ethereumMainnetId,address:base.permission.account.address};
  const hash=parseHash32("0x"+"ad".repeat(32));
  const block={number:"0x64",hash:"0x"+"ab".repeat(32),timestamp:"0x"+(Date.parse("2026-09-08T00:00:00Z")/1000).toString(16),
    transactions:[hash]};
  const anchor=normalizeRpcBlockAnchor(block,ethereumMainnetId);
  const position={blockHash:block.hash,blockNumber:block.number,transactionIndex:"0x0"};
  const receipt={transactionHash:hash,...position,type:"0x2",status:"0x1",cumulativeGasUsed:"0x5208",gasUsed:"0x5208",
    effectiveGasPrice:"0x5",contractAddress:null};
  const lifecycle=createChainInvocationLifecycle(signal);
  let sameTimeChild = false;
  const rpc=createBoundedRpcRequester({url:"https://ethereum.invalid",fetch:async(_url,init)=>{
    const {method,params,id}=JSON.parse(String(init?.body));
    if (method!=="eth_chainId" && method!=="eth_getBlockByNumber") throw Error("Unplanned fixture RPC: "+method);
    const head= sameTimeChild && params[0]==="latest"
      ? {...block, number:"0x65", hash:"0x"+"ec".repeat(32), parentHash:block.hash} : block;
    return new Response(JSON.stringify({jsonrpc:"2.0",id,result:method==="eth_chainId"?"0x1":head}));
  }});
  const source=deps.transactions.observationAuthority;
  const nativeUnitAuthority=createObservationAuthority({clock:deps.clock,sourceClass:"official_document",owner:"Native asset definition",
    reference:sourceReferenceSchema.parse({kind:"public",sourceId:"native-ether-definition",uri:nativeAssetUnitFor(ethereumMainnetId)!.chainSource})});
  const headerReads=createPinnedEvmReadPort({rpc,lifecycle,chainId:ethereumMainnetId,observationAuthority:source,
    erc20Encoder:await createErc20CallEncoder(),contractSourceVerification:{inspect:async()=>{throw Error("Unexpected provider lookup");}}});
  const codeByAddress=new Map(Object.entries({
    [deployment.router]:deployment.codes.router,[deployment.permit2]:deployment.codes.permit2,[deployment.quoter]:deployment.codes.quoter,
    [deployment.poolManager]:deployment.codes.poolManager,[deployment.stateView]:deployment.codes.stateView,
    [usdc]:deployment.codes.usdc,[deployment.usdcImplementation]:deployment.codes.usdcImplementation,
  }));
  const word=(n:bigint)=>codec.encodeParameters([{type:"uint256"}],[n]);
  const state={erc20:100n,permit:100n,paused:false,blacklisted:false,admin:parseEvmAddress("0x"+"ef".repeat(20)),
    value:"10000000", walletResponse:{status:"wallet_rejected"} as WalletTransactionResponse,
    receiptDecimals:"6" as string|null, receiptAllowanceUnavailable:false, otherUnitFails:false, otherUnitMalformed:false,
    onReceiptDecimals:undefined as (()=>void|Promise<void>)|undefined,
    transfers:null as NativeSwapReceipt["transfers"], predecessor:undefined as Awaited<ReturnType<typeof deps.transactions.readTransaction>>|undefined};
  const calls:string[]=[];
  const reads={...headerReads,
    readRuntimeCode:async(_context:unknown,_block:unknown,address:string)=>{
      const identity=codeByAddress.get(address);
      if (!identity) throw Error("Unexpected runtime address "+address);
      return {bytecode:parseHexBytes("0x01"),identity};
    },
    readStorageWord:async(_context:unknown,_block:unknown,address:string,slot:string)=>{
      expect(address).toBe(usdc);
      if (slot===deployment.usdcImplementationSlot) return slotWord(deployment.usdcImplementation);
      if (slot===deployment.usdcAdminSlot) return slotWord(state.admin);
      throw Error("Unexpected storage word");
    },
    readTokenDecimals:async(_context:unknown,_block:unknown,address:string)=>{
      if (address===otherToken) {
        if (state.otherUnitMalformed) throw new ChainOperationError("source_inconsistent");
        if (state.otherUnitFails) throw Error("Unrelated asset unit lookup unavailable");
        return {status:"observed" as const,value:parseUnsignedDecimal("6")};
      }
      expect(address).toBe(usdc);
      if (!wallet.mock.calls.length) return {status:"observed" as const,value:parseUnsignedDecimal("6")};
      await state.onReceiptDecimals?.();
      return state.receiptDecimals===null ? {status:"reverted" as const}
        : {status:"observed" as const,value:parseUnsignedDecimal(state.receiptDecimals)};
    },
    call:async(_context:unknown,_block:unknown,request:{to:string;data:string})=>{
      const method=request.data.slice(0,10);
      calls.push(request.to+":"+method);
      let value;
      if (method===selector("paused()") && request.to===usdc) value=word(state.paused?1n:0n);
      else if (method===selector("isBlacklisted(address)") && request.to===usdc) value=word(state.blacklisted?1n:0n);
      else if (method===selector("balanceOf(address)") && request.to===usdc) value=word(100n);
      else if (method===selector("allowance(address,address)") && request.to===usdc) {
        if (state.receiptAllowanceUnavailable && wallet.mock.calls.length>0) return {status:"reverted" as const};
        value=word(state.erc20);
      }
      else if (method===selector("allowance(address,address,address)") && request.to===deployment.permit2) {
        value=codec.encodeParameters([{type:"uint160"},{type:"uint48"},{type:"uint48"}],[state.permit,1800000000,1]);
      } else if (method===selector("getSlot0(bytes32)") && request.to===deployment.stateView) {
        value=codec.encodeParameters([{type:"uint160"},{type:"int24"},{type:"uint24"},{type:"uint24"}],[1n<<96n,0,0,500]);
      } else if (request.to===deployment.quoter && ["0xaa9d21cb","0x58733073"].includes(method)) {
        value=codec.encodeParameters([{type:"uint256"},{type:"uint256"}],[method==="0xaa9d21cb"?20n:8n,19000n]);
      } else throw Error("Unexpected call "+method+" "+request.to);
      return {status:"observed" as const,value};
    },
  };
  const tx={...deps.transactions,
    balance:async()=>state.value,
    estimateGas:vi.fn(async()=>"21000"),
    simulate:vi.fn(async(..._args: Parameters<typeof deps.transactions.simulate>)=>({status:"returned" as const,data:word(1n)})),
    readTransaction:vi.fn(async()=>state.predecessor??{status:"not_found" as const}),
    finality:async()=>({status:"finalized" as const,head:anchor}),
  };
  const active=await deps.activeWallet.capture();
  if (active.connection.status!=="connected") throw Error("Fixture requires an active connection.");
  const connection=walletConnectionDataSchema.parse({...active.connection,namespaces:[{key:"eip155",
    accounts:[ethereumMainnetId+":"+account.address],methods:["eth_sendTransaction"],events:["accountsChanged","chainChanged"]}]});
  const wallet=vi.fn(async(_input: WalletRequestInput)=>transactionAttempt(deps.clock,Promise.resolve(state.walletResponse)));
  const profile=uniswapV4PackageRegistration.createEthereumExchangeDeployment({
    clock:deps.clock,reads,transactions:tx,nativeUnitAuthority,codec,
  });
  const chain={clock:deps.clock,reads,transactions:tx,chainInvocations:lifecycle,
    invocationAuthority:createCapabilityInvocationAuthority(deps.clock,ethereumMainnetId),
    invocationPorts:{observations:new ObservationAuthorityRegistry(deps.clock,[source,nativeUnitAuthority])}};
  const ledger=await createReceiptLedgerFixture(deps.clock,ethereumMainnetId);
  const app=createReviewApplication({clock:deps.clock,activeWallet:activeWalletFixturePort(()=>({...active,connection})),
    signingCodec:createSigningCodec(),ledger:ledger.database.transactionLedgerStore(),walletRequests:{hasPendingRequest:()=>false,startRequest:wallet},
    networks:[{codec,nativeUnitAuthority,
      nativeTransfers:{observationAuthority:source,readTransfers:async()=>state.transfers},chain,
      execution:{deployment:profile,createInvocationPorts:session=>({
        observations:new ObservationAuthorityRegistry(deps.clock,[source,nativeUnitAuthority,session.observationAuthority]),
      })}}]});
  const request=(direction:"buy"|"sell",basis:"sent"|"received",gasLimit?:string)=>ethereumExchangeRequestSchema.parse({
    chainId:ethereumMainnetId,account:{kind:"active_wallet"},direction,poolId:ethereumEthUsdcPool.poolId,
    conditions:{basis,inputRelation:basis==="sent"?"equal":"at_most",outputRelation:basis==="sent"?"at_least":"equal",
      inputAmount:direction==="sell"?"0.00000000000000001":"0.00001",outputAmount:direction==="sell"?"0.00002":"0.00000000000000002"},
    fees:{maxFeePerGas:"10",maxPriorityFeePerGas:"1"},deadline:"2027-01-01T00:00:00.000Z",...(gasLimit?{gasLimit}:{}),
  });
  return {app,codec,request,state,tx,calls,wallet,account,hash,ledger,clock:deps.clock,setTime:base.setTime,
    inspectWithoutDeployment: () => lifecycle.run(signal, context =>
      createReceiptInspector({chain,codec,nativeUnitAuthority}).inspect({account,transactionHash:hash,reference:null},
        context,async()=>{},()=>{})),
    include: (wire:ReturnType<typeof serializeDynamicFeeRequest>, logs:readonly object[]) =>
      normalizeIncludedTransaction({...wire,hash,input:wire.data,...position},
        {...receipt,from:account.address,to:wire.to,logs:logs.map((log,index)=>({...position,transactionHash:hash,
          logIndex:"0x"+index.toString(16),removed:false,...log}))},block,ethereumMainnetId),
    useSameTimeChild(){sameTimeChild=true;},
    async close(){await app.close();await lifecycle.close();await base.close();await ledger.close();}};
}

describe("qualified Ethereum V4 exchange",()=>{
  it.each([["buy","sent"],["buy","received"],["sell","sent"],["sell","received"]] as const)(
    "sends the independently encoded %s by %s request to the mock Wallet",async(direction,basis)=>{
      const f=await setup();
      try {
        const command=f.request(direction,basis);
        const review=await f.app.exchange.start(command,signal);
        expect(review.state,JSON.stringify(review)).toBe("ready_for_wallet_review");
        if (review.state!=="ready_for_wallet_review") throw Error("Expected an Ethereum review.");
        expect(review.observation.meta.contractVersion).toBe("2");
        expect(review.observation.data).toMatchObject({kind:"swap",official:null,nativeValue:direction==="sell"?"10":"0",
          block:{chainId:ethereumMainnetId}});
        expect(review.expectedEffect).toMatchObject({kind:"swap",router:deployment.router,recipient:f.account.address,
          input:{amount:"10"},output:{amount:"20"}});
        expect(f.calls.filter(call=>call.startsWith(usdc+":") && call.endsWith(":0xdd62ed3e")))
          .toHaveLength(direction==="buy"?1:0);
        const raw=f.tx.simulate.mock.calls[0]?.[2];
        expect(await f.app.exchange.confirm({review,initiatedBy:"cli"},signal)).toMatchObject({
          kind:"wallet_result",outcome:{status:"wallet_rejected"},
        });
        expect(f.wallet).toHaveBeenCalledOnce();
        expect(f.wallet.mock.calls[0]?.[0]).toMatchObject({kind:"transaction",
          request:{chainId:ethereumMainnetId,from:f.account.address,to:deployment.router,value:direction==="sell"?"10":"0",
            nonce:"1",data:walletSwapBytes(f.codec,direction==="sell",basis==="sent")}});
        expect(f.tx.simulate).toHaveBeenCalledTimes(2);
        expect(f.tx.simulate.mock.calls[1]?.[2]).toEqual(raw);
      } finally {await f.close();}
    });

  it("shows the reviewed ETH value, maximum gas fee and refund recipient before approval",async()=>{
    const f=await setup();
    try {
      const review=await f.app.exchange.start(f.request("sell","received"),signal);
      if (review.state!=="ready_for_wallet_review") throw Error(JSON.stringify(review));
      const text=transactionSectionsText(exchangeReviewSections(review));
      expect(text).toContain("ETH value: 0.00000000000000001 ETH.");
      expect(text).toContain("ETH refund recipient: "+f.account.address);
      expect(text).toContain("Maximum network fee");
      expect(text).toContain(`USDC control at block 100: proxy administrator ${f.state.admin}.`);
      expect(text).toContain("USDC pause state: not paused. Selected account: not blocked.");
      const call=f.tx.simulate.mock.calls[0]?.[2];
      if (!call) throw Error("Missing simulated call.");
      expect(canonicalJsonStringify(captureCanonicalJson(review))).not.toContain(call.data);
    } finally {await f.close();}
  });

  it("rejects different recipients, Router ABI, WETH, optional execution and approval spenders",async()=>{
    const f=createExchangeFixture();
    try {
      const sender=f.permission.account.address;
      const evm=createEthereumV4Evm(f.codec);
      const good={to:deployment.router,value:"10",data:walletSwapBytes(f.codec,true,false)};
      expect(evm.decode(good,sender).terms).toEqual({kind:"pool_refund",refundRecipient:sender});
      for (const change of ["recipient","min_hop","weth","optional"] as const) {
        expect(()=>evm.decode({...good,data:walletSwapBytes(f.codec,true,false,change)},sender),change).toThrow();
      }
      expect(()=>evm.decode({...good,value:"9"},sender)).toThrow();
      expect(()=>evm.decode({...good,data:parseHexBytes(good.data+"00")},sender)).toThrow();
      for (const spender of [deployment.permit2,deployment.router]) {
        const data=f.codec.encodeErc20("approve",[spender,10n]);
        if (spender===deployment.permit2) expect(evm.decode({to:usdc,value:"0",data},sender).conditions.kind).toBe("erc20_approval");
        else expect(()=>evm.decode({to:usdc,value:"0",data},sender)).toThrow();
      }
    } finally {await f.close();}
  });

  it("rejects one wei short of the native value and maximum gas before estimation",async()=>{
    const f=await setup();
    try {
      f.state.value="210009";
      expect(await f.app.exchange.start(f.request("sell","sent","21000"),signal)).toMatchObject({
        state:"blocked",failure:{error:{code:"exchange_conditions_unmet"}},
      });
      expect(f.tx.estimateGas).not.toHaveBeenCalled();
      f.state.value="210010";
      expect(await f.app.exchange.start(f.request("sell","sent","21000"),signal)).toMatchObject({state:"ready_for_wallet_review"});
      expect(f.tx.estimateGas).toHaveBeenCalledOnce();
    } finally {await f.close();}
  });
  it("preserves a pending Ethereum call for a fee-only replacement and allows a reviewed new call at its nonce",async()=>{
    const f=await setup();
    try {
      const initial=ethereumExchangeRequestSchema.parse({...f.request("sell","received"),deadline:"2026-09-08T00:01:00.000Z"});
      const review=await f.app.exchange.start(initial,signal);
      if (review.state!=="ready_for_wallet_review") throw Error(JSON.stringify(review));
      const original=f.tx.simulate.mock.calls[0]![2];
      f.app.exchange.cancel(review.observation.data.operationId);
      const wire=serializeDynamicFeeRequest(original);
      const prior=normalizeRpcTransaction({...wire,hash:f.hash,input:wire.data,blockHash:null,blockNumber:null,transactionIndex:null},ethereumMainnetId);
      f.state.predecessor={status:"pending",transaction:prior};
      const fees={maxFeePerGas:"12",maxPriorityFeePerGas:"2"};
      const replacement=await f.app.exchange.start({kind:"replace_fees",chainId:ethereumMainnetId,account:{kind:"address",address:f.account.address},
        transactionHash:f.hash,fees:ethereumExchangeRequestSchema.parse({...initial,fees}).fees},signal);
      expect(replacement).toMatchObject({state:"ready_for_wallet_review",expectedEffect:review.expectedEffect});
      expect(f.tx.simulate.mock.calls[1]?.[2]).toEqual({...original,...fees});
      if (replacement.state!=="ready_for_wallet_review") throw Error(JSON.stringify(replacement));
      expect(replacement.observation.data.actionExpiresAt).toBe("2026-09-08T00:01:00.000Z");
      expect(await f.app.exchange.confirm({review:replacement,initiatedBy:"cli"},signal)).toMatchObject({
        kind:"wallet_result",outcome:{status:"wallet_rejected"},
      });
      expect(f.wallet.mock.calls[0]?.[0]).toMatchObject({request:{...original,...fees}});
      const newCall=await f.app.exchange.start(ethereumExchangeRequestSchema.parse({...f.request("buy","sent"),replaces:f.hash,fees}),signal);
      expect(newCall).toMatchObject({state:"ready_for_wallet_review"});
      if (newCall.state!=="ready_for_wallet_review") throw Error(JSON.stringify(newCall));
      expect(await f.app.exchange.confirm({review:newCall,initiatedBy:"cli"},signal)).toMatchObject({
        kind:"wallet_result",outcome:{status:"wallet_rejected"},
      });
      expect(f.wallet.mock.calls[1]?.[0]).toMatchObject({request:{nonce:original.nonce,value:"0",
        data:walletSwapBytes(f.codec,false,true)}});
      expect(newCall.observation.data.walletRequestCommitment).not.toBe(replacement.observation.data.walletRequestCommitment);
    } finally {await f.close();}
  });

  it.each([
    {name:"exact settlement and refund",charge:8,refund:2,outcome:"matched"},
    {name:"full charge without refund",charge:10,refund:0,outcome:"matched"},
    {name:"different refund amount",charge:8,refund:3,outcome:"mismatched"},
    {name:"different charge with the same refund",charge:7,refund:2,outcome:"mismatched"},
    {name:"different refund recipient",charge:8,refund:2,wrongRecipient:true,outcome:"mismatched"},
    {name:"refund before payment",charge:8,refund:2,reversed:true,outcome:"mismatched"},
    {name:"missing ETH movement evidence",charge:8,refund:null,outcome:"unavailable"},
    {name:"wrong pool with missing movement evidence",charge:8,refund:null,wrongPool:true,outcome:"mismatched"},
    {name:"missing USDC units with exact raw amounts",charge:8,refund:2,missingDecimals:true,outcome:"unavailable"},
    {name:"missing USDC units with lower raw USDC",charge:8,refund:2,received:19n,missingDecimals:true,outcome:"unavailable"},
    {name:"valid USDC units with lower raw USDC",charge:8,refund:2,received:19n,outcome:"mismatched"},
    {name:"wrong ETH recipient despite missing USDC units",charge:8,refund:2,missingDecimals:true,wrongRecipient:true,outcome:"mismatched"},
    {name:"undecodable Swap log with the right ETH recipient",charge:8,refund:2,undecodableSwap:true,outcome:"unavailable"},
    {name:"wrong ETH recipient despite an undecodable Swap log",charge:8,refund:2,undecodableSwap:true,wrongRecipient:true,outcome:"mismatched"},
    {name:"known asset Transfer cannot be decoded",charge:8,refund:2,undecodableTransfer:true,outcome:"unavailable"},
    {name:"USDC shortfall despite incomplete logs for an additional asset",charge:8,refund:2,received:19n,foreignPartialTransfer:true,outcome:"mismatched"},
    {name:"correct USDC quantity with incomplete logs for an additional asset",charge:8,refund:2,foreignPartialTransfer:true,outcome:"unavailable"},
    {name:"an unrelated token emits a non-ERC20 Transfer",charge:8,refund:2,unrelatedTransfer:true,outcome:"matched"},
    {name:"known wrong pool despite a separate undecodable log",charge:8,refund:null,wrongPool:true,undecodableApproval:true,outcome:"mismatched"},
    {name:"correct pool with a separate undecodable log",charge:8,refund:null,undecodableApproval:true,outcome:"unavailable"},
    {name:"valid USDC shortfall before a separate unit lookup fails",charge:8,refund:2,received:19n,extraApproval:true,otherUnitFails:true,otherAssetFirst:false,outcome:"mismatched"},
    {name:"valid USDC shortfall after a separate unit lookup fails",charge:8,refund:2,received:19n,extraApproval:true,otherUnitFails:true,otherAssetFirst:true,outcome:"mismatched"},
    {name:"valid USDC shortfall with a malformed unit result for another asset",charge:8,refund:2,received:19n,extraApproval:true,otherUnitFails:true,otherUnitMalformed:true,outcome:"mismatched"},
    {name:"valid USDC shortfall with both unit lookups available",charge:8,refund:2,received:19n,extraApproval:true,outcome:"mismatched"},
  ])("stores and rereads the product PoolManager refund with $name",async({charge,refund,outcome,wrongRecipient,reversed,wrongPool,received=20n,missingDecimals,undecodableSwap,undecodableTransfer,unrelatedTransfer,extraApproval,otherUnitFails,otherAssetFirst,otherUnitMalformed,undecodableApproval,foreignPartialTransfer})=>{
      const otherToken=parseEvmAddress("0x"+(otherAssetFirst?"47":"ce").repeat(20));
      const f=await setup(otherToken);
      try {
        const review=await f.app.exchange.start(f.request("sell","received"),signal);
        if (review.state!=="ready_for_wallet_review") throw Error(JSON.stringify(review));
        const request=f.tx.simulate.mock.calls[0]![2];
        const wire=serializeDynamicFeeRequest(request);
        const addressTopic=(address:string)=>"0x"+address.slice(2).padStart(64,"0");
        const included=f.include(wire,[
            {address:usdc,
              topics:[keccak256FromUtf8("Transfer(address,address,uint256)"),addressTopic(deployment.poolManager),addressTopic(f.account.address)],
              data:f.codec.encodeParameters([{type:"uint256"}],[received])},
            {address:deployment.poolManager,
              topics:[uniswapV4SwapTopic,wrongPool?parseHash32("0x"+"a1".repeat(32)):ethereumEthUsdcPool.poolId,addressTopic(deployment.router)],
              data:undecodableSwap?"0x":f.codec.encodeParameters(["int128","int128","uint160","uint128","int24","uint24"].map(type=>({type})),[-BigInt(charge),received,1n<<96n,100n,0,500])},
            ...(undecodableTransfer?[{address:usdc,topics:[keccak256FromUtf8("Transfer(address,address,uint256)"),
              addressTopic(deployment.poolManager),addressTopic(f.account.address)],data:"0x"}]:[]),
            ...(foreignPartialTransfer?[
              {address:otherToken,topics:[keccak256FromUtf8("Transfer(address,address,uint256)"),
                addressTopic(deployment.poolManager),addressTopic(f.account.address)],data:f.codec.encodeParameters([{type:"uint256"}],[1n])},
              {address:otherToken,topics:[keccak256FromUtf8("Transfer(address,address,uint256)"),
                addressTopic(f.account.address),addressTopic(deployment.poolManager)],data:"0x"},
            ]:[]),
            ...(unrelatedTransfer?[{address:otherToken,topics:[keccak256FromUtf8("Transfer(address,address,uint256)"),
              addressTopic(deployment.poolManager),addressTopic(f.account.address),slotWord(f.account.address)],data:"0x"}]:[]),
            ...(extraApproval?[{address:otherToken,topics:[keccak256FromUtf8("Approval(address,address,uint256)"),
              addressTopic(f.account.address),addressTopic(deployment.permit2)],data:f.codec.encodeParameters([{type:"uint256"}],[10n])}]:[]),
            ...(undecodableApproval?[{address:deployment.permit2,
              topics:[keccak256FromUtf8("Approval(address,address,address,uint160,uint48)")],data:"0x"}]:[]),
          ]);
        f.state.predecessor={status:"included",value:included};
        if (missingDecimals) f.state.receiptDecimals=null;
        if (otherUnitFails) f.state.otherUnitFails=true;
        if (otherUnitMalformed) f.state.otherUnitMalformed=true;
        f.state.walletResponse={status:"hash_returned",transactionHash:f.hash};
        if (refund!==null) {
          const legs=[
            {from:deployment.router,to:deployment.poolManager,wei:parseUnsignedDecimal("10")},
            ...(refund===0?[]:[{from:deployment.poolManager,
              to:wrongRecipient ? parseEvmAddress("0x"+"be".repeat(20)) : f.account.address,wei:parseUnsignedDecimal(String(refund))}]),
          ];
          f.state.transfers={block:included.block,transactionHash:f.hash,
            transfers:(reversed?legs.reverse():legs).map((leg,transferIndex)=>({...leg,transferIndex}))};
        }
        expect(await f.app.exchange.confirm({review,initiatedBy:"cli"},signal)).toMatchObject({
          kind:"wallet_result",outcome:{status:"hash_returned",recording:"recorded",lookup:otherUnitFails?"failed":"completed"},
        });
        const stored=await f.app.activity.get({account:f.account,transactionHash:f.hash});
        expect(stored).toMatchObject({inspection:{meta:{contractVersion:"3"},
          data:{effectComparison:outcome,nativeSwap:{terms:{kind:"pool_refund"}}}}});
        if (undecodableTransfer || unrelatedTransfer || undecodableApproval || foreignPartialTransfer) {
          expect(stored).toMatchObject({inspection:{data:{eventCoverage:unrelatedTransfer?"complete":"unavailable"}}});
        }
        if (otherUnitFails) {
          expect(stored).toMatchObject({inspection:{data:{tokenUnitReads:expect.arrayContaining([
            expect.objectContaining({asset:{kind:"erc20",chainId:ethereumMainnetId,address:usdc},status:"observed",value:"6"}),
            expect.objectContaining({asset:{kind:"erc20",chainId:ethereumMainnetId,address:otherToken},status:"unavailable",
              failureCode:otherUnitMalformed?"source_inconsistent":"internal_error"}),
          ])}}});
        }
        if (missingDecimals) {
          expect(stored).toMatchObject({inspection:{data:{tokenUnitReads:[{asset:{address:usdc},status:"reverted"}]}}});
          const data=stored?.inspection?.data;
          if (data?.status!=="included") throw Error("Expected a stored inclusion.");
          expect(data.movements[0]?.amount).not.toHaveProperty("decimals");
        }
        if (undecodableSwap) expect(stored).toMatchObject({inspection:{data:{eventCoverage:"unavailable"}}});
        await f.app.close();
        await f.ledger.reopen();
        const retained=f.ledger.database.transactionLedgerStore().read(f.account,f.hash);
        if (!retained) throw Error("Expected a retained receipt.");
        const record=toActivityTransactionRecord(retained);
        expect(record).toEqual(stored);
        const text=transactionSectionsText(transactionRecordSections(record));
        if (wrongPool || undecodableSwap) expect(text).not.toContain("Observed ETH swap charge:");
        else expect(text).toContain(`Observed ETH swap charge: ${charge} wei.`);
        expect(text).toContain("Gas fee (receipt)");
        expect(text.includes("Gross ETH paid to PoolManager:")).toBe(refund!==null);
      } finally {await f.close();}
    });

  it.each([
    ["erc20_approval", "exact", "matched"],
    ["erc20_approval", "spender", "mismatched"],
    ["erc20_approval", "wrongSpenderWithUndecodableSwap", "mismatched"],
    ["erc20_approval", "rightSpenderWithUndecodableSwap", "unavailable"],
    ["erc20_approval", "amount", "mismatched"],
    ["erc20_approval", "wrongAmountMissingAllowance", "mismatched"],
    ["erc20_approval", "missingAllowance", "unavailable"],
    ["erc20_approval", "unitConflict", "unavailable"],
    ["erc20_approval", "wrongSpenderAfterLookupWithUnitConflict", "mismatched"],
    ["permit2_approval", "exact", "matched"],
    ["permit2_approval", "expiry", "mismatched"],
    ["permit2_approval", "wrongExpiryMissingAllowance", "mismatched"],
    ["permit2_approval", "unitConflict", "unavailable"],
    ["permit2_approval", "expiryOutsideUtc", "mismatched"],
  ] as const)("records %s inclusion with %s observed terms as %s", async (kind, observed, comparison) => {
    const f=await setup();
    try {
      f.state.erc20=kind==="erc20_approval"?0n:100n;
      f.state.permit=0n;
      const review=await f.app.exchange.start(f.request("buy","sent"),signal);
      if(review.state!=="ready_for_wallet_review")throw Error(JSON.stringify(review));
      expect(review.expectedEffect.kind).toBe(kind);
      const wire=serializeDynamicFeeRequest(f.tx.simulate.mock.calls[0]![2]);
      const topic=(address:string)=>"0x"+address.slice(2).padStart(64,"0");
      const priorLookup=observed==="wrongSpenderAfterLookupWithUnitConflict";
      const unitConflict=observed==="unitConflict"||priorLookup;
      const partialLogs=observed==="wrongSpenderWithUndecodableSwap"||observed==="rightSpenderWithUndecodableSwap";
      const spender=observed==="spender"||observed==="wrongSpenderWithUndecodableSwap"||priorLookup?"0x"+"be".repeat(20):deployment.permit2;
      const expiration=observed==="expiryOutsideUtc"?281474976710655
        : deadlineSeconds+(observed==="expiry"||observed==="wrongExpiryMissingAllowance"?1:0);
      const log=kind==="erc20_approval"?{
        address:usdc,
        topics:[keccak256FromUtf8("Approval(address,address,uint256)"),topic(f.account.address),topic(spender)],
        data:f.codec.encodeParameters([{type:"uint256"}],[observed==="amount"||observed==="wrongAmountMissingAllowance"?11n:10n]),
      }:{
        address:deployment.permit2,
        topics:[keccak256FromUtf8("Approval(address,address,address,uint160,uint48)"),topic(f.account.address),topic(usdc),topic(deployment.router)],
        data:f.codec.encodeParameters([{type:"uint160"},{type:"uint48"}],[10n,expiration]),
      };
      const included=f.include(wire,[log,...(partialLogs?[{address:deployment.poolManager,
        topics:[uniswapV4SwapTopic],data:"0x"}]:[])]);
      f.state.predecessor={status:"included",value:included};
      if (observed==="exact") {
        expect(await f.inspectWithoutDeployment()).toMatchObject({meta:{contractVersion:"2"},data:{status:"included",conditions:null,
          effectComparison:"unavailable",postState:[]}});
      }
      const subject={account:f.account,transactionHash:f.hash};
      if (priorLookup) {
        expect(await f.app.activity.inspect(subject,signal)).toMatchObject({observation:"included",recorded:true});
        expect(await f.app.activity.get(subject)).toMatchObject({origin:{kind:"user_lookup"},inspection:{
          data:{effectComparison:"unavailable",metadataComplete:true,requestComparison:"unavailable"},
        }});
      }
      if (unitConflict) f.state.receiptDecimals="18";
      f.state.receiptAllowanceUnavailable=observed==="missingAllowance"||observed==="wrongAmountMissingAllowance"||
        observed==="wrongExpiryMissingAllowance";
      const lookupStartedAt="2026-09-08T00:00:02.000Z";
      const beforeUnitLookup=f.clock.now();
      const holdUnitResponse=kind==="erc20_approval" && observed==="exact";
      let markUnitCalled!:()=>void;
      let releaseUnitResponse!:()=>void;
      const unitCalled=new Promise<void>(resolve=>{markUnitCalled=resolve;});
      const unitResponse=new Promise<void>(resolve=>{releaseUnitResponse=resolve;});
      f.state.onReceiptDecimals=()=>{
        f.setTime(lookupStartedAt);
        markUnitCalled();
        if (holdUnitResponse) return unitResponse;
      };
      f.state.walletResponse={status:"hash_returned",transactionHash:f.hash};
      const confirmation=f.app.exchange.confirm({review,initiatedBy:"cli"},signal);
      if (holdUnitResponse) {
        try {
          expect(await Promise.race([unitCalled.then(()=>true),confirmation.then(()=>false)])).toBe(true);
          expect(await f.app.activity.get(subject)).toMatchObject({origin:{kind:"wallet"},inspection:null});
        } finally {
          releaseUnitResponse();
        }
      }
      expect(await confirmation).toMatchObject({
        kind:"wallet_result",outcome:{status:"hash_returned",recording:"recorded",lookup:unitConflict?"failed":"completed"},
      });
      const stored=await f.app.activity.get(subject);
      expect(stored).toMatchObject({inspection:{data:{requestComparison:"matched",effectComparison:comparison,
        conditions:{kind},events:[{kind}],account:f.account}}});
      expect(stored?.inspection?.evidence.sources.find(source=>source.purpose==="transaction")?.observedAt).toBe(beforeUnitLookup);
      if (!stored?.inspection || stored.inspection.data.status!=="included") throw Error("Expected a stored inclusion.");
      const {data}=stored.inspection;
      if (partialLogs) {
        expect(data.eventCoverage).toBe("unavailable");
        expect(transactionSectionsText(transactionRecordSections(stored))).toContain("Decoding of relevant receipt logs is incomplete.");
      }
      if (unitConflict) {
        expect(data).toMatchObject({metadataComplete:false,postState:[],
          tokenUnitReads:[{asset:{address:usdc},status:"observed",value:"18"}]});
        const event=data.events[0];
        if (!event || event.kind==="swap") throw Error("Expected an approval event.");
        expect(event.amount).not.toHaveProperty("decimals");
        expect(await f.app.activity.inspect(subject,signal)).toMatchObject({status:"unavailable",observation:"included",recorded:true,
          failure:{error:{code:"source_inconsistent"}}});
      } else {
        const postStateSource=stored.inspection.evidence.sources.find(source=>source.purpose==="receipt_post_state");
        expect(postStateSource?.observedAt).toBe(lookupStartedAt);
        expect(postStateSource?.observationId).not.toBe(data.quantityObservationId);
        const postState=data.postState[0];
        if (postState?.status==="observed") {
          for (const field of ["erc20Allowance","permit2Allowance"] as const) {
            expect(postState[field].quantityObservationId).toBe(postStateSource?.observationId);
            const altered={...postState,[field]:{...postState[field],raw:parseUnsignedDecimal("123")}};
            const tampered={...stored,inspection:{...stored.inspection,data:{...data,postState:[altered]}}};
            expect(transactionLedgerRecordSchema.safeParse(tampered).success).toBe(false);
            const original=postState[field];
            if (!("decimals" in original)) throw Error("Expected admitted post-state units.");
            const wrongUnits={...altered,[field]:{...original,decimals:{...original.decimals,value:"18"}}};
            expect(transactionLedgerRecordSchema.safeParse({...tampered,inspection:{
              ...tampered.inspection,data:{...tampered.inspection.data,postState:[wrongUnits]},
            }}).success).toBe(false);
          }
        }
        if (observed==="exact") {
          const log=data.positionedLogs?.[0];
          const read=data.tokenUnitReads?.[0];
          if (!log || !read) throw Error("The owned observations are missing.");
          const withData=(changes:Partial<typeof data>)=>({...stored,inspection:{...stored.inspection,data:{...data,...changes}}});
          expect(transactionLedgerRecordSchema.safeParse(withData({positionedLogs:[{...log,logIndex:parseUnsignedDecimal("1")}]})).success).toBe(false);
          expect(transactionLedgerRecordSchema.safeParse(withData({tokenUnitReads:[{...read,observedAt:f.clock.now().replace("02.000Z","01.000Z") as typeof read.observedAt}]})).success).toBe(false);
        }
        if (kind==="permit2_approval") {
          const text=transactionSectionsText(transactionRecordSections(stored));
          expect(text).toContain(observed==="expiryOutsideUtc"
            ? "281474976710655 seconds since the Unix epoch. UTC timestamp unavailable."
            : observed==="expiry"||observed==="wrongExpiryMissingAllowance"
              ? "2027-01-01T00:00:01.000Z" : "2027-01-01T00:00:00.000Z");
        }
        if (kind==="erc20_approval" && observed==="exact") {
          f.state.receiptDecimals="18";
          expect(await f.app.activity.inspect(subject,signal)).toMatchObject({status:"unavailable",observation:"included",
            recorded:true,failure:{error:{code:"source_inconsistent"}}});
          expect(await f.app.activity.get(subject)).toEqual(stored);
        }
      }
      await f.app.close();
      await f.ledger.reopen();
      expect(f.ledger.database.transactionLedgerStore().read(f.account,f.hash)).toMatchObject({
        inspection:{data:{requestComparison:"matched",effectComparison:comparison}},
      });
    } finally {await f.close();}
  });

  it.each(["sameSpender", "differentSpender", "differentSpenderPartial", "movedIndex", "completeThenConflictingPartial"] as const)(
    "compares the original log position with a later %s observation", async mode=>{
      const f=await setup();
      try {
        f.state.erc20=0n;
        const review=await f.app.exchange.start(f.request("buy","sent"),signal);
        if (review.state!=="ready_for_wallet_review") throw Error(JSON.stringify(review));
        const wire=serializeDynamicFeeRequest(f.tx.simulate.mock.calls[0]![2]);
        const topic=(address:string)=>"0x"+address.slice(2).padStart(64,"0");
        const wrongSpender="0x"+"be".repeat(20);
        const approval=(spender:string)=>({address:usdc,
          topics:[keccak256FromUtf8("Approval(address,address,uint256)"),topic(f.account.address),topic(spender)],
          data:f.codec.encodeParameters([{type:"uint256"}],[10n]),
        });
        const undecodable={address:deployment.poolManager,topics:[uniswapV4SwapTopic],data:"0x"};
        const completeFirst=mode==="completeThenConflictingPartial";
        const firstLogs=completeFirst?[approval(deployment.permit2)]:[approval(wrongSpender),undecodable];
        f.state.predecessor={status:"included",value:f.include(wire,firstLogs)};
        f.state.walletResponse={status:"hash_returned",transactionHash:f.hash};
        expect(await f.app.exchange.confirm({review,initiatedBy:"cli"},signal)).toMatchObject({
          kind:"wallet_result",outcome:{status:"hash_returned",recording:"recorded",lookup:"completed"},
        });
        const subject={account:f.account,transactionHash:f.hash};
        const before=await f.app.activity.get(subject);
        expect(before).toMatchObject({inspection:{data:{effectComparison:completeFirst?"matched":"mismatched",
          eventCoverage:completeFirst?"complete":"unavailable",
          positionedLogs:completeFirst?[{logIndex:"0"}]:[{logIndex:"0"},{logIndex:"1"}]}}});
        const ledger=f.ledger.database.transactionLedgerStore();
        const revision=ledger.revision(f.account);
        const next=mode==="sameSpender"||mode==="movedIndex"||completeFirst?approval(wrongSpender):approval(deployment.permit2);
        f.setTime("2026-09-08T00:00:02.000Z");
        f.state.predecessor={status:"included",value:f.include(wire,[
          mode==="movedIndex"?{...next,logIndex:"0x1"}:next,
          ...(mode==="differentSpenderPartial"||completeFirst?[undecodable]:[]),
        ])};
        const result=await f.app.activity.inspect(subject,signal);
        const after=await f.app.activity.get(subject);
        if (mode==="sameSpender") {
          expect(result).toMatchObject({status:"observed",recorded:true});
          expect(after).toMatchObject({inspection:{data:{effectComparison:"mismatched",eventCoverage:"complete",
            positionedLogs:[{logIndex:"0"}]}}});
        } else {
          expect(result).toMatchObject({status:"unavailable",observation:"included",recorded:true,failure:{error:{code:"source_inconsistent"}}});
          expect(after).toEqual(before);
          expect(ledger.revision(f.account)).toBe(revision);
        }
        await f.app.close();
        await f.ledger.reopen();
        const retained=f.ledger.database.transactionLedgerStore().read(f.account,f.hash);
        expect(retained && toActivityTransactionRecord(retained)).toEqual(after);
      } finally {await f.close();}
    });

  it.each(["dropsKnownLog", "retainsKnownLog", "changesPostState", "samePostState", "losesPostState", "gainsPostState",
    "changesPostStateWithMissingLog", "lateReferenceWithMissingLog"] as const)(
    "compares independent evidence during a follow-up receipt lookup for %s", async mode=>{
      const f=await setup();
      try {
        f.state.erc20=0n;
        const review=await f.app.exchange.start(f.request("buy","sent"),signal);
        if (review.state!=="ready_for_wallet_review") throw Error(JSON.stringify(review));
        const wire=serializeDynamicFeeRequest(f.tx.simulate.mock.calls[0]![2]);
        const topic=(address:string)=>"0x"+address.slice(2).padStart(64,"0");
        const approval=(spender:string)=>({address:usdc,
          topics:[keccak256FromUtf8("Approval(address,address,uint256)"),topic(f.account.address),topic(spender)],
          data:f.codec.encodeParameters([{type:"uint256"}],[10n]),
        });
        const original=approval(deployment.permit2);
        const undecodable={address:deployment.poolManager,topics:[uniswapV4SwapTopic],data:"0x"};
        const lateReference=mode==="lateReferenceWithMissingLog";
        const missingLog=mode==="dropsKnownLog"||mode==="changesPostStateWithMissingLog"||lateReference;
        const postStateConflict=mode==="changesPostState"||mode==="changesPostStateWithMissingLog";
        const partial=missingLog||mode==="retainsKnownLog"||mode==="losesPostState"||mode==="gainsPostState";
        f.state.receiptAllowanceUnavailable=mode==="gainsPostState";
        const first=f.include(wire,partial?[original,undecodable]:[original]);
        f.state.predecessor={status:"included",value:first};
        const subject={account:f.account,transactionHash:f.hash};
        if (lateReference) {
          expect(await f.app.activity.inspect(subject,signal)).toMatchObject({status:"observed",observation:"included",recorded:true});
          const withoutReference=f.app.activity.get(subject);
          expect(withoutReference).toMatchObject({origin:{kind:"user_lookup"},inspection:{data:{
            requestComparison:"unavailable",positionedLogs:[{logIndex:"0"},{logIndex:"1"}],
          }}});
          f.state.predecessor={status:"included",value:f.include(wire,[
            {...undecodable,logIndex:"0x1"},{...approval("0x"+"be".repeat(20)),logIndex:"0x2"},
          ])};
          f.state.receiptDecimals="18";
          f.state.walletResponse={status:"hash_returned",transactionHash:f.hash};
          f.setTime("2026-09-08T00:00:02.000Z");
          expect(await f.app.exchange.confirm({review,initiatedBy:"cli"},signal)).toMatchObject({
            kind:"wallet_result",outcome:{status:"hash_returned",recording:"recorded",lookup:"failed"},
          });
          const withReference=f.app.activity.get(subject);
          expect(withReference?.origin.kind).toBe("wallet");
          expect(withReference?.inspection).toEqual(withoutReference?.inspection);
          return;
        }
        f.state.walletResponse={status:"hash_returned",transactionHash:f.hash};
        expect(await f.app.exchange.confirm({review,initiatedBy:"cli"},signal)).toMatchObject({
          kind:"wallet_result",outcome:{status:"hash_returned",recording:"recorded",lookup:"completed"},
        });
        const before=await f.app.activity.get(subject);
        if (before?.inspection?.data.status!=="included") throw Error("Expected an included receipt.");
        const firstData=before.inspection.data;
        expect(firstData).toMatchObject({requestComparison:"matched",effectComparison:partial?"unavailable":"matched"});
        const ledger=f.ledger.database.transactionLedgerStore();
        const revision=ledger.revision(f.account);
        const nextLogs: object[] = missingLog ? [] : [original];
        if (partial) nextLogs.push({...undecodable,logIndex:"0x1"});
        if (mode==="dropsKnownLog"||mode==="retainsKnownLog") {
          nextLogs.push({...approval("0x"+"be".repeat(20)),logIndex:"0x2"});
        }
        const next=f.include(wire,nextLogs);
        expect(next.block).toEqual(first.block);
        f.state.predecessor={status:"included",value:next};
        if (postStateConflict) f.state.erc20=7n;
        f.state.receiptAllowanceUnavailable=mode==="losesPostState";
        f.setTime("2026-09-08T00:00:02.000Z");
        const response=await f.app.activity.inspect(subject,signal);
        const current=await f.app.activity.get(subject);
        if (current?.inspection?.data.status!=="included") throw Error("Expected a current inclusion.");
        if (postStateConflict) {
          expect(response).toMatchObject({status:"unavailable",observation:"included",recorded:true,failure:{error:{code:"source_inconsistent"}}});
        } else {
          expect(response).toMatchObject({status:"observed",observation:"included",recorded:true});
        }
        if (postStateConflict||mode==="dropsKnownLog"||mode==="losesPostState") {
          expect(current).toEqual(before);
          expect(ledger.revision(f.account)).toBe(revision);
        } else {
          expect(current.inspection.data).toMatchObject({
            effectComparison:mode==="retainsKnownLog"?"mismatched":mode==="gainsPostState"?"unavailable":"matched",
            postState:[{status:"observed",erc20Allowance:{raw:"0"}}],
          });
          if (mode==="retainsKnownLog") {
            expect(current.inspection.data.positionedLogs?.map(log=>log.logIndex)).toEqual(["0","1","2"]);
          }
        }
      } finally {await f.close();}
    });

  it.each(["losesTransfers", "gainsTransfers", "concurrentLookupLosesTransfers"] as const)(
    "selects an included receipt while preserving ETH movement evidence for %s", async mode=>{
      const f=await setup();
      try {
        const review=await f.app.exchange.start(f.request("sell","received"),signal);
        if (review.state!=="ready_for_wallet_review") throw Error(JSON.stringify(review));
        const wire=serializeDynamicFeeRequest(f.tx.simulate.mock.calls[0]![2]);
        const topic=(address:string)=>"0x"+address.slice(2).padStart(64,"0");
        const included=f.include(wire,[
          {address:usdc,topics:[keccak256FromUtf8("Transfer(address,address,uint256)"),topic(deployment.poolManager),topic(f.account.address)],
            data:f.codec.encodeParameters([{type:"uint256"}],[20n])},
          {address:deployment.poolManager,topics:[uniswapV4SwapTopic,ethereumEthUsdcPool.poolId,topic(deployment.router)],
            data:f.codec.encodeParameters(["int128","int128","uint160","uint128","int24","uint24"].map(type=>({type})),[-8n,20n,1n<<96n,100n,0,500])},
        ]);
        const report={block:included.block,transactionHash:f.hash,transfers:[
          {transferIndex:0,from:deployment.router,to:deployment.poolManager,wei:parseUnsignedDecimal("10")},
          {transferIndex:1,from:deployment.poolManager,to:f.account.address,wei:parseUnsignedDecimal("2")},
        ]};
        f.state.predecessor={status:"included",value:included};
        f.state.transfers=mode==="losesTransfers"?report:null;
        f.state.receiptDecimals=null;
        f.state.walletResponse={status:"hash_returned",transactionHash:f.hash};
        expect(await f.app.exchange.confirm({review,initiatedBy:"cli"},signal)).toMatchObject({
          kind:"wallet_result",outcome:{status:"hash_returned",recording:"recorded",lookup:"completed"},
        });
        const subject={account:f.account,transactionHash:f.hash};
        const before=await f.app.activity.get(subject);
        if (before?.inspection?.data.status!=="included") throw Error("Expected a receipt.");
        const first=before.inspection.data;
        expect(first.effectComparison).toBe("unavailable");
        expect(first.nativeSwap?.transfers).toEqual(mode==="losesTransfers"?report:null);
        f.setTime("2026-09-08T00:00:02.000Z");
        if (mode==="concurrentLookupLosesTransfers") {
          let markLookupStarted!:()=>void;
          let releaseLookup!:()=>void;
          const lookupStarted=new Promise<void>(resolve=>{markLookupStarted=resolve;});
          const lookupHeld=new Promise<void>(resolve=>{releaseLookup=resolve;});
          f.state.onReceiptDecimals=()=>{
            f.state.onReceiptDecimals=undefined;
            markLookupStarted();
            return lookupHeld;
          };
          const weaker=f.app.activity.inspect(subject,signal);
          try {
            expect(await Promise.race([lookupStarted.then(()=>"held"),weaker.then(()=>"completed")])).toBe("held");
            f.state.transfers=report;
            expect(await f.app.activity.inspect(subject,signal)).toMatchObject({status:"observed",observation:"included",recorded:true});
            const stronger=f.app.activity.get(subject);
            expect(stronger).toMatchObject({inspection:{data:{nativeSwap:{transfers:report}}}});
            const revision=f.ledger.database.transactionLedgerStore().revision(f.account);
            releaseLookup();
            expect(await weaker).toMatchObject({status:"observed",observation:"included",recorded:true});
            expect(f.app.activity.get(subject)).toEqual(stronger);
            expect(f.app.activity.list({account:f.account,cursor:null}).records).toEqual([stronger]);
            expect(f.ledger.database.transactionLedgerStore().revision(f.account)).toBe(revision);
          } finally {
            releaseLookup();
            await weaker;
          }
          return;
        }
        f.state.transfers=mode==="losesTransfers"?null:report;
        const response=await f.app.activity.inspect(subject,signal);
        expect(response).toMatchObject({status:"observed",observation:"included",recorded:true});
        const after=f.app.activity.get(subject);
        if (after?.inspection?.data.status!=="included") throw Error("Expected a follow-up receipt.");
        expect(after.inspection.data.nativeSwap?.transfers).toEqual(report);
        expect(after.inspection.evidence.sources).toEqual(expect.arrayContaining([
          expect.objectContaining({purpose:"receipt_native_transfers",observationId:after.inspection.data.nativeTransferObservationId}),
        ]));
        if (mode==="losesTransfers") expect(after).toEqual(before);
        await f.app.close();
        await f.ledger.reopen();
        const retained=f.ledger.database.transactionLedgerStore().read(f.account,f.hash);
        expect(retained && toActivityTransactionRecord(retained)).toEqual(after);
      } finally {await f.close();}
    });

  it.each(["unreadableApproval","unreadableApprovalInPartialReceipt","irrelevantLog","recoveredCoverage"] as const)(
    "compares repeated receipt log coverage for %s", async mode=>{
      const f=await setup();
      try {
        f.state.erc20=0n;
        const review=await f.app.exchange.start(f.request("buy","sent"),signal);
        if (review.state!=="ready_for_wallet_review") throw Error(JSON.stringify(review));
        const wire=serializeDynamicFeeRequest(f.tx.simulate.mock.calls[0]![2]);
        const topic=(address:string)=>"0x"+address.slice(2).padStart(64,"0");
        const signature=keccak256FromUtf8("Approval(address,address,uint256)");
        const wrongSpender="0x"+"be".repeat(20);
        const approval={address:usdc,topics:[signature,topic(f.account.address),topic(wrongSpender)],
          data:f.codec.encodeParameters([{type:"uint256"}],[10n])};
        const undecodable={address:usdc,topics:[signature,topic(f.account.address),topic(wrongSpender)],data:"0x"};
        const irrelevant={...undecodable,address:parseEvmAddress("0x"+"fa".repeat(20))};
        const partial=mode==="unreadableApprovalInPartialReceipt";
        const weaker=mode==="unreadableApproval"||partial;
        const unreadableSwap={address:deployment.poolManager,topics:[uniswapV4SwapTopic],data:"0x"};
        const common=partial?[approval,unreadableSwap]:[approval];
        const first=f.include(wire,mode==="recoveredCoverage"?[...common,undecodable]:common);
        const next=f.include(wire,weaker?[...common,undecodable]:mode==="irrelevantLog"?[...common,irrelevant]:common);
        expect(next.block).toEqual(first.block);
        f.state.predecessor={status:"included",value:first};
        f.state.walletResponse={status:"hash_returned",transactionHash:f.hash};
        expect(await f.app.exchange.confirm({review,initiatedBy:"cli"},signal)).toMatchObject({
          kind:"wallet_result",outcome:{status:"hash_returned",recording:"recorded",lookup:"completed"},
        });
        const subject={account:f.account,transactionHash:f.hash};
        const before=f.app.activity.get(subject);
        if (before?.inspection?.data.status!=="included") throw Error("Expected a stored inclusion.");
        expect(before.inspection.data).toMatchObject({requestComparison:"matched",effectComparison:"mismatched",
          eventCoverage:mode==="recoveredCoverage"||partial?"unavailable":"complete"});
        const ledger=f.ledger.database.transactionLedgerStore();
        const revision=ledger.revision(f.account);
        f.setTime("2026-09-08T00:00:02.000Z");
        f.state.predecessor={status:"included",value:next};
        const response=await f.app.activity.inspect(subject,signal);
        expect(response).toMatchObject({status:"observed",observation:"included",recorded:true});
        const after=f.app.activity.get(subject);
        if (after?.inspection?.data.status!=="included") throw Error("Expected a follow-up inclusion.");
        const data=after.inspection.data;
        const text=transactionSectionsText(transactionRecordSections(after));
        expect(data.effectComparison).toBe("mismatched");
        expect(data.eventCoverage).toBe(partial?"unavailable":"complete");
        expect(text.includes("Decoding of relevant receipt logs is incomplete.")).toBe(partial);
        if (weaker) {
          expect(after).toEqual(before);
          expect(ledger.revision(f.account)).toBe(revision);
        }
      } finally {await f.close();}
    });

  it.each(["complete","allowanceUnavailable","decimalsReverted","matchingRequest"] as const)(
    "observes request comparison when the Wallet reference arrives after an included lookup for %s", async mode=>{
      const f=await setup();
      try {
        f.state.erc20=0n;
        const review=await f.app.exchange.start(f.request("buy","sent"),signal);
        if (review.state!=="ready_for_wallet_review") throw Error(JSON.stringify(review));
        const wire=serializeDynamicFeeRequest(f.tx.simulate.mock.calls[0]![2]);
        expect(wire.maxPriorityFeePerGas).toBe("0x1");
        const matching=mode==="matchingRequest";
        const receiptWire=matching?wire:{...wire,maxPriorityFeePerGas:"0x2" as const};
        const topic=(address:string)=>"0x"+address.slice(2).padStart(64,"0");
        const included=f.include(receiptWire,[{
          address:usdc,topics:[keccak256FromUtf8("Approval(address,address,uint256)"),topic(f.account.address),topic(deployment.permit2)],
          data:f.codec.encodeParameters([{type:"uint256"}],[10n]),
        }]);
        f.state.predecessor={status:"included",value:included};
        const subject={account:f.account,transactionHash:f.hash};
        expect(await f.app.activity.inspect(subject,signal)).toMatchObject({status:"observed",observation:"included",recorded:true});
        const before=f.app.activity.get(subject);
        if (before?.inspection?.data.status!=="included") throw Error("Expected the first included receipt.");
        expect(before).toMatchObject({origin:{kind:"user_lookup"},requestComparison:"unavailable",inspection:{data:{
          requestComparison:"unavailable",execution:"success",postState:[{status:"observed"}],
        }}});
        f.state.receiptAllowanceUnavailable=mode==="allowanceUnavailable"||matching;
        f.state.receiptDecimals=mode==="decimalsReverted"?null:"6";
        f.state.walletResponse={status:"hash_returned",transactionHash:f.hash};
        f.setTime("2026-09-08T00:00:02.000Z");
        const result=await f.app.exchange.confirm({review,initiatedBy:"cli"},signal);
        expect(result).toMatchObject({kind:"wallet_result",outcome:{status:"hash_returned",recording:"recorded",lookup:"completed"}});
        const after=f.app.activity.get(subject);
        if (after?.origin.kind!=="wallet" || after.inspection?.data.status!=="included") throw Error("Expected the saved reference and receipt.");
        expect(after.inspection.data.actualRequestCommitment).toBe(before.inspection.data.actualRequestCommitment);
        expect(after.inspection.data.actualRequestCommitment===after.origin.reference.walletRequestCommitment).toBe(matching);
        const text=transactionSectionsText(transactionRecordSections(after));
        expect(f.app.activity.list({account:f.account,cursor:null}).records).toEqual([after]);
        const expected=matching?"matched":"mismatched";
        expect(after.requestComparison).toBe(expected);
        expect(after.inspection.data).toMatchObject({requestComparison:mode==="complete"?"mismatched":"unavailable",effectComparison:"unavailable"});
        expect(text).toContain(matching?"Request check: Matches.":"Request check: Does not match.");
        expect(activityTransactionRecordSchema.safeParse({...after,requestComparison:"unavailable"}).success).toBe(false);
        const changedCommitment={...after,inspection:{...after.inspection,data:{...after.inspection.data,actualRequestCommitment:parseHash32("0x"+"de".repeat(32))}}};
        expect(activityTransactionRecordSchema.safeParse(changedCommitment).success).toBe(false);
        const repeated=await f.app.activity.inspect(subject,signal);
        expect(repeated).toMatchObject({status:"observed",observation:"included",recorded:true,failure:null});
        const next=f.app.activity.get(subject);
        expect(next?.requestComparison).toBe(expected);
        if (mode!=="complete") expect(next?.inspection).toEqual(before.inspection);

        f.state.receiptAllowanceUnavailable=false;
        f.state.receiptDecimals="6";
        f.setTime("2026-09-08T00:00:03.000Z");
        expect(await f.app.activity.inspect(subject,signal)).toMatchObject({status:"observed",observation:"included",recorded:true});
        const recovered=f.app.activity.get(subject);
        expect(recovered).toMatchObject({requestComparison:expected,inspection:{data:{requestComparison:expected,
          effectComparison:matching?"matched":"unavailable"}}});
        await f.app.close();
        await f.ledger.reopen();
        const retained=f.ledger.database.transactionLedgerStore().read(f.account,f.hash);
        expect(retained).not.toHaveProperty("requestComparison");
        expect(retained && toActivityTransactionRecord(retained)).toEqual(recovered);
      } finally {await f.close();}
    });

  it("preserves the wallet hash row when the qualified log evidence exceeds the row budget",async()=>{
    const f=await setup();
    try {
      f.state.erc20=0n;
      const review=await f.app.exchange.start(f.request("buy","sent"),signal);
      if (review.state!=="ready_for_wallet_review") throw Error(JSON.stringify(review));
      const wire=serializeDynamicFeeRequest(f.tx.simulate.mock.calls[0]![2]);
      const topic=(address:string)=>"0x"+address.slice(2).padStart(64,"0");
      f.state.predecessor={status:"included",value:f.include(wire,[{
        address:usdc,topics:[keccak256FromUtf8("Approval(address,address,uint256)"),
          topic(f.account.address),topic(deployment.permit2)],data:"0x"+"ab".repeat(33_000),
      }])};
      f.state.walletResponse={status:"hash_returned",transactionHash:f.hash};
      expect(await f.app.exchange.confirm({review,initiatedBy:"cli"},signal)).toMatchObject({
        kind:"wallet_result",outcome:{status:"hash_returned",recording:"recorded",lookup:"failed"},
      });
      const subject={account:f.account,transactionHash:f.hash};
      const prior=await f.app.activity.get(subject);
      expect(prior).toMatchObject({origin:{kind:"wallet"},inspection:null});
      const ledger=f.ledger.database.transactionLedgerStore();
      const revision=ledger.revision(f.account);
      expect(await f.app.activity.inspect(subject,signal)).toMatchObject({status:"unavailable",observation:"included",recorded:true,
        failure:{error:{code:"result_too_large"}}});
      expect(await f.app.activity.get(subject)).toEqual(prior);
      expect(ledger.revision(f.account)).toBe(revision);
    } finally {await f.close();}
  });

  it.each(["quantity","fee"] as const)("rejects a retained review with changed %s and the original evidence",async(field)=>{
    const f=await setup();
    const db=f.ledger.database;
    db.ownerStore().publishOwner(createOwnerInstanceId(),Buffer.alloc(32,7).toString("base64url"),f.clock.now());
    const store=db.presentationCardStore();
    let changed: ReturnType<typeof createPresentationSnapshot> | undefined;
    const unexpected=(): never=>{throw Error("Unexpected card domain call.");};
    const cards=new PresentationCardApplication({work:new PresentationWorkBudget(),ownerSignal:signal,clock:f.clock,
      store:{...store,read(cardId){
        const record=store.read(cardId);
        return record && changed?.status==="available" ? {...record,resultDigest:changed.value.resultDigest} : record;
      }},
      snapshots:db.presentationSnapshotStore(),admitReviewDiscard:f.app.admitReviewDiscard,readExecution:{execute:unexpected},
      reviews:{readPresentation(operationId){
        const source=f.app.presentations.readPresentation(operationId);
        return source.status==="available" && changed?.status==="available"
          ? {...source,value:{...source.value,snapshot:changed.value}} : source;
      }},
      domains:{exchange:f.app.exchange,signing:f.app.signing,
        wallet:{prepareReview:unexpected,discardPreparedReview:unexpected,getReviewSource:unexpected,getAccountSelection:unexpected,
          selectAccount:unexpected,review:unexpected,decide:unexpected,get:unexpected,readStoredOperation:unexpected,
          getPresentation:unexpected,cancel:unexpected},
        token:{prepareReview:unexpected,discardPreparedReview:unexpected,getReviewSource:unexpected,review:unexpected,
          decide:unexpected,readStoredOperation:unexpected}},
    });
    try{
      const command=f.request("buy","sent");
      const {cardId}=await cards.startDecision({kind:"transaction",source:{kind:"new",input:command}},signal);
      const record=store.read(cardId);
      if (record?.kind!=="transaction") throw Error("Expected a transaction card.");
      const review=f.app.exchange.get(record.operationId);
      if (!review) throw Error("Expected a transaction review.");
      if (review.state!=="ready_for_wallet_review" || review.expectedEffect.kind!=="swap" ||
          !("deployment" in review.observation.data) || "replacement" in review.observation.data) throw Error("Expected Ethereum swap.");
      const {semanticCommitment:_, ...original}=review.observation.data;
      const data=field==="quantity" ? {...original,intent:{...original.intent,
        output:{...original.intent.output,raw:parseUnsignedDecimal("19"),human:"0.000000000000000019"}}}
        : {...original,intent:{...original.intent,fees:{...original.intent.fees,maxFeePerGas:parseUnsignedDecimal("11")}}};
      const altered={...review,expectedEffect:field==="quantity"?{...review.expectedEffect,
        output:{...review.expectedEffect.output,amount:"19"}}:review.expectedEffect,
        observation:{...review.observation,data:{...data,semanticCommitment:ethereumExchangeSemanticCommitment(data)}}};
      const lookup={operationId:original.operationId};
      expect(exchangeApplicationContracts.get.parsePublicSuccess(lookup,review)).toEqual(review);
      expect(()=>exchangeApplicationContracts.get.parsePublicSuccess(lookup,altered)).toThrow();
      expect(await cards.open({cardId,cardOpenRequestId:createOperationId()})).toMatchObject({presentation:{display:{kind:"decision"}}});
      const source=f.app.presentations.readPresentation(record.operationId);
      if (source.status!=="available") throw Error("Expected a live review snapshot.");
      const editedInput=field==="quantity"
        ? {...command,conditions:{...command.conditions,outputAmount:"0.000000000000000019"}}
        : {...command,fees:{...command.fees,maxFeePerGas:"11"}};
      changed=createPresentationSnapshot({contractId:source.value.snapshot.contractId,contractVersion:source.value.snapshot.contractVersion,
        normalizedInput:captureCanonicalJson(editedInput),admittedResult:captureCanonicalJson(altered)});
      expect(changed.status).toBe("available");
      await expect(cards.open({cardId,cardOpenRequestId:createOperationId()})).rejects.toMatchObject({
        failure:{error:{code:"presentation_inconsistent"}},
      });
      expect(f.wallet).not.toHaveBeenCalled();
    } finally {await cards.close();await f.close();}
  });

  it("revalidates the pinned USDC control before the wallet grant",async()=>{
    const f=await setup();
    try {
      const review=await f.app.exchange.start(f.request("sell","received"),signal);
      if (review.state!=="ready_for_wallet_review") throw Error(JSON.stringify(review));
      f.state.admin=parseEvmAddress("0x"+"ab".repeat(20));
      expect(await f.app.exchange.confirm({review,initiatedBy:"cli"},signal)).toMatchObject({
        kind:"review",review:{state:"refresh_required",failure:{error:{code:"state_conflict"}}},
      });
      expect(f.wallet).not.toHaveBeenCalled();
    } finally {await f.close();}
  });

  it("preserves the review when an Ethereum child has its parent's timestamp",async()=>{
    const f=await setup();
    try {
      const review=await f.app.exchange.start(f.request("sell","received"),signal);
      if (review.state!=="ready_for_wallet_review") throw Error(JSON.stringify(review));
      f.useSameTimeChild();
      await expect(f.app.exchange.confirm({review,initiatedBy:"cli"},signal)).rejects.toThrow("Required source evidence is inconsistent.");
      expect(f.app.exchange.get(review.observation.data.operationId)).toEqual(review);
      expect(f.wallet).not.toHaveBeenCalled();
    } finally {await f.close();}
  });

});
