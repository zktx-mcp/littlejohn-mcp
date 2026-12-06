import {createHash} from "node:crypto";
import {describe,expect,it,vi} from "vitest";
import {createChainInvocationLifecycle,createErc20CallEncoder,type EvmAbiCodec} from "../../src/chain/index.js";
import {ChainOperationError} from "../../src/chain/errors.js";
import {createPinnedEvmReadPort} from "../../src/chain/protocol-reads.js";
import {createBoundedRpcRequester} from "../../src/chain/rpc.js";
import {normalizeIncludedTransaction,normalizeRpcBlockAnchor,normalizeRpcTransaction} from "../../src/chain/normalization.js";
import {createTransactionChainReadPort,serializeDynamicFeeRequest} from "../../src/chain/transaction-reads.js";
import {exchangeFailureCode} from "../../src/review/errors.js";
import {ReceiptActivity} from "../../src/receipt-activity/application.js";
import type {NativeSwapReceipt} from "../../src/receipt-activity/native-swap.js";
import {createReceiptInspector} from "../../src/receipt-activity/inspection.js";
import {createGethNativeTransferSource} from "../../src/receipt-activity/geth-transfer-source.js";
import {readRuntimeConfiguration} from "../../src/runtime/configuration.js";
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
import {admitSnapshotRecord} from "../../src/interfaces/mcp-app/snapshot-record.js";
import {PresentationWorkBudget} from "../../src/interfaces/presentation-work.js";
import {ethereumMainnetId,ethereumUsdc,nativeAssetUnitFor} from "../../src/registry/client.js";
import {exchangeApplicationContracts} from "../../src/review/application-contracts.js";
import {ethereumExchangeObservationSchema,ethereumExchangeSemanticCommitment} from "../../src/review/ethereum-observation.js";
import {createReviewApplication} from "../../src/review/application.js";
import {ethereumExchangeRequestSchema} from "../../src/review/exchange.js";
import {createPresentationSnapshot} from "../../src/runtime/presentation-snapshot-server.js";
import {createOperationId} from "../../src/runtime/operation-id.js";
import {createOwnerInstanceId} from "../../src/runtime/runtime-identity.js";
import {walletConnectionDataSchema} from "../../src/wallet/connection-contract.js";
import {createReceiptLedgerFixture,reserveFixtureSend} from "../receipt-activity/fixture.js";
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

async function setup(otherToken = parseEvmAddress("0x"+"ce".repeat(20)), traceFetch?: typeof fetch) {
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
  let latest = block;
  const rpc=createBoundedRpcRequester({url:"https://ethereum.invalid",fetch:async(_url,init)=>{
    const {method,params,id}=JSON.parse(String(init?.body));
    if (method!=="eth_chainId" && method!=="eth_getBlockByNumber") throw Error("Unplanned fixture RPC: "+method);
    const head = params[0] === "latest" ? latest : block;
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
  const state={balance:100n,erc20:100n,permit:100n,exactOutputInputQuote:8n,paused:false,blacklisted:false,admin:parseEvmAddress("0x"+"ef".repeat(20)),
    value:"10000000", walletResponse:{status:"wallet_rejected"} as WalletTransactionResponse,
    receiptFinality:"finalized" as "safe"|"finalized", receiptDecimals:"6" as string|null, receiptAllowanceUnavailable:false, otherUnitFails:false, otherUnitMalformed:false,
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
      else if (method===selector("balanceOf(address)") && request.to===usdc) value=word(state.balance);
      else if (method===selector("allowance(address,address)") && request.to===usdc) {
        if (state.receiptAllowanceUnavailable && wallet.mock.calls.length>0) return {status:"reverted" as const};
        value=word(state.erc20);
      }
      else if (method===selector("allowance(address,address,address)") && request.to===deployment.permit2) {
        value=codec.encodeParameters([{type:"uint160"},{type:"uint48"},{type:"uint48"}],[state.permit,1800000000,1]);
      } else if (method===selector("getSlot0(bytes32)") && request.to===deployment.stateView) {
        value=codec.encodeParameters([{type:"uint160"},{type:"int24"},{type:"uint24"},{type:"uint24"}],[1n<<96n,0,0,500]);
      } else if (request.to===deployment.quoter && ["0xaa9d21cb","0x58733073"].includes(method)) {
        value=codec.encodeParameters([{type:"uint256"},{type:"uint256"}],[method==="0xaa9d21cb"?20n:state.exactOutputInputQuote,19000n]);
      } else throw Error("Unexpected call "+method+" "+request.to);
      return {status:"observed" as const,value};
    },
  };
  const tx={...deps.transactions,
    balance:async()=>state.value,
    estimateGas:vi.fn(async()=>"21000"),
    simulate:vi.fn(async(..._args: Parameters<typeof deps.transactions.simulate>)=>({status:"returned" as const,data:word(1n)})),
    readTransaction:vi.fn<typeof deps.transactions.readTransaction>(async()=>state.predecessor??{status:"not_found" as const}),
    finality:async()=>({status:state.receiptFinality,head:anchor}),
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
  const readTransfers = vi.fn(async () => state.transfers);
  const nativeTransfers = traceFetch ? createGethNativeTransferSource({
    configuration:readRuntimeConfiguration({LITTLEJOHN_MCP_ETHEREUM_RPC_URL:"https://ethereum.invalid"}).ethereumRpc!,
    sourceAuthority:{observationAuthority:source},
  }, traceFetch) : {observationAuthority:source, readTransfers};
  const createApp = (execution: boolean) => createReviewApplication({
    clock:deps.clock, activeWallet:activeWalletFixturePort(()=>({...active,connection})),
    signingCodec:createSigningCodec(),ledger:ledger.database.transactionLedgerStore(),walletRequests:{hasPendingRequest:()=>false,startRequest:wallet},
    networks:[{codec,nativeUnitAuthority,chain,...(execution && {nativeTransfers,
      execution:{deployment:profile,createInvocationPorts:session=>({
        observations:new ObservationAuthorityRegistry(deps.clock,[source,nativeUnitAuthority,session.observationAuthority]),
      })}})}]});
  const app=createApp(true);
  const request=(direction:"buy"|"sell",basis:"sent"|"received",gasLimit?:string)=>ethereumExchangeRequestSchema.parse({
    chainId:ethereumMainnetId,account:{kind:"active_wallet"},direction,poolId:ethereumEthUsdcPool.poolId,
    conditions:{basis,inputRelation:basis==="sent"?"equal":"at_most",outputRelation:basis==="sent"?"at_least":"equal",
      inputAmount:direction==="sell"?"0.00000000000000001":"0.00001",outputAmount:direction==="sell"?"0.00002":"0.00000000000000002"},
    fees:{maxFeePerGas:"10",maxPriorityFeePerGas:"1"},deadline:"2027-01-01T00:00:00.000Z",...(gasLimit?{gasLimit}:{}),
  });
  return {app,createApp,readTransfers,codec,request,state,tx,calls,wallet,account,hash,ledger,block,lifecycle,clock:deps.clock,setTime:base.setTime,
    inspectWithoutDeployment: () => lifecycle.run(signal, context =>
      createReceiptInspector({chain,codec,nativeUnitAuthority}).inspect({account,transactionHash:hash,reference:null},
        context,async()=>{},()=>{})),
    include: (wire:ReturnType<typeof serializeDynamicFeeRequest>, logs:readonly object[]) =>
      normalizeIncludedTransaction({...wire,hash,input:wire.data,...position},
        {...receipt,from:account.address,to:wire.to,logs:logs.map((log,index)=>({...position,transactionHash:hash,
          logIndex:"0x"+index.toString(16),removed:false,...log}))},block,ethereumMainnetId),
    advanceHead(number: string, seconds: number) {
      const next = {...block, number, hash:"0x"+"ec".repeat(32),
        timestamp:"0x"+(BigInt(block.timestamp)+BigInt(seconds)).toString(16),
        parentHash:number === "0x65" ? block.hash : "0x"+"ed".repeat(32)};
      latest = next;
    },
    async close(){await app.close();await lifecycle.close();await base.close();await ledger.close();}};
}

function cardDomains(app: ReturnType<typeof createReviewApplication>) {
  const unexpected = (): never => { throw new Error("Unexpected card domain call."); };
  return {exchange:app.exchange, signing:app.signing,
    wallet:{prepareReview:unexpected, discardPreparedReview:unexpected, getReviewSource:unexpected, getAccountSelection:unexpected,
      selectAccount:unexpected, review:unexpected, decide:unexpected, get:unexpected, readStoredOperation:unexpected,
      getPresentation:unexpected, cancel:unexpected},
    token:{prepareReview:unexpected, discardPreparedReview:unexpected, getReviewSource:unexpected, review:unexpected,
      decide:unexpected, readStoredOperation:unexpected}};
}

describe("qualified Ethereum V4 exchange",()=>{
  // The fixture object keys are ASCII. This oracle encodes them independently of the product serializer.
  const digest = (input: unknown) => {
    const bytes = JSON.stringify(input, (_,value: unknown) => value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a],[b])=>a < b ? -1 : a > b ? 1 : 0)) : value);
    return "0x"+createHash("sha256").update(bytes,"utf8").digest("hex");
  };
  const semantic = (observation: unknown) => digest({digestKind:"ethereum_exchange_semantic",digestVersion:"1",observation});

  it.each([
    ["sent", "input", "0.0000001", false], ["sent", "output", "0.0000001", false],
    ["sent", "input", "0.000000", false], ["received", "output", "0", false],
    ["sent", "output", (1n << 256n).toString(), false], ["sent", "output", "0", true],
  ] as const)("admits Ethereum %s %s=%s: %s", async (basis,side,amount,allowed)=>{
    const f=await setup();
    try {
      const cmd=f.request(side === "input" ? "buy" : "sell",basis);
      const field=side === "input" ? "inputAmount" : "outputAmount";
      const request={...cmd,conditions:{...cmd.conditions,[field]:amount}};
      const result = await f.app.exchange.start(request,signal);
      if (allowed) {
        if (result.state !== "ready_for_wallet_review") throw Error("Expected a ready Review.");
        expect(result.expectedEffect).toMatchObject({output:{relation:"at_least",amount:"0"}});
        expect(await f.app.exchange.confirm({review:result,initiatedBy:"cli"},signal))
          .toMatchObject({outcome:{status:"wallet_rejected"}});
        expect(f.wallet).toHaveBeenCalledOnce();
      } else {
        expect(result).toMatchObject({state:"blocked",failure:{error:{code:"invalid_input"}}});
        expect(f.tx.simulate).not.toHaveBeenCalled();
        expect(f.wallet).not.toHaveBeenCalled();
      }
    } finally {await f.close();}
  });

  it("requires a positive exact-output input quote even with sufficient USDC for the cap", async () => {
    const f = await setup();
    try {
      f.state.erc20 = 0n;
      f.state.balance = 10n;
      f.state.exactOutputInputQuote = 0n;
      const request = f.request("buy","received");
      expect(await f.app.exchange.start(request,signal)).toMatchObject({
        state:"blocked",failure:{error:{code:"exchange_conditions_unmet"}},
      });
      expect(f.tx.simulate).not.toHaveBeenCalled();
      expect(f.wallet).not.toHaveBeenCalled();

      f.state.exactOutputInputQuote = 8n;
      const review = await f.app.exchange.start(request,signal);
      if (review.state !== "ready_for_wallet_review" || !("deployment" in review.observation.data) ||
          "replacement" in review.observation.data) throw Error("Expected an Ethereum swap observation.");
      expect(review.expectedEffect).toMatchObject({kind:"erc20_approval",allowance:"10"});
      const {semanticCommitment:_,...fields} = review.observation.data;
      const zeroQuote = {...fields,quote:{...fields.quote,amount:"0"}};
      expect(ethereumExchangeObservationSchema.safeParse({...zeroQuote,semanticCommitment:semantic(zeroQuote)}).success).toBe(false);
      expect(await f.app.exchange.confirm({review,initiatedBy:"cli"},signal))
        .toMatchObject({outcome:{status:"wallet_rejected"}});
      expect(f.wallet).toHaveBeenCalledOnce();
    } finally {await f.close();}
  });

  it("preserves a live token swap when the native gas balance contradicts the same block", async () => {
    const f = await setup();
    try {
      f.state.value = "1000000";
      const review = await f.app.exchange.start(f.request("buy","sent"),signal);
      if (review.state !== "ready_for_wallet_review") throw Error("Expected a ready Review.");
      f.state.value = "999999";
      const readNonce = f.tx.nonce;
      const nonce = vi.spyOn(f.tx, "nonce").mockImplementationOnce(readNonce)
        .mockRejectedValueOnce(new ChainOperationError("chain_response_unavailable"));
      await expect(f.app.exchange.confirm({review,initiatedBy:"cli"},signal)).rejects.toSatisfy(
        (error: unknown) => exchangeFailureCode(error) === "source_inconsistent");
      expect(f.app.exchange.get(review.observation.data.operationId)).toEqual(review);
      expect(f.wallet).not.toHaveBeenCalled();
      expect(nonce).toHaveBeenCalledOnce();
      nonce.mockRestore();
      f.advanceHead("0x65",1);
      expect(await f.app.exchange.confirm({review,initiatedBy:"cli"},signal)).toMatchObject({outcome:{status:"wallet_rejected"}});
      expect(f.wallet).toHaveBeenCalledOnce();
    } finally {await f.close();}
  });

  it.each([0n,8n,9n,10n])("keeps the capped USDC funding rule for balance %s in preparation and replay",async balance=>{
    const f=await setup();
    try {
      f.state.erc20=0n;
      const request=f.request("buy","received");
      const reference=await f.app.exchange.start(request,signal);
      if (reference.state !== "ready_for_wallet_review" || !("deployment" in reference.observation.data)) throw Error("Expected an Ethereum Review");
      const {semanticCommitment,...fields}=reference.observation.data;
      expect(fields).toMatchObject({kind:"erc20_approval",intent:{input:{raw:"10"}},quote:{amount:"8"}});
      expect(fields.state.outputBalance).toBe(f.state.value);
      expect(semanticCommitment).toBe(semantic(fields));
      expect(semanticCommitment).toBe(semantic(Object.fromEntries(Object.entries(fields).reverse())));
      expect(ethereumExchangeObservationSchema.safeParse({...fields,semanticCommitment:digest({digestKind:"ethereum_exchange_semantic",digestVersion:"2",observation:fields})}).success).toBe(false);
      expect(ethereumExchangeObservationSchema.safeParse({...fields,semanticCommitment:digest({kind:"ethereum_exchange_semantic",observation:fields})}).success).toBe(false);
      const oldVersion={...reference,observation:{...reference.observation,meta:{...reference.observation.meta,contractVersion:"2"}}};
      expect(()=>exchangeApplicationContracts.get.parsePublicSuccess({operationId:fields.operationId},oldVersion)).toThrow();
      const {outputBalance:_,...withoutOutput}=fields.state;
      const incomplete={...fields,state:withoutOutput};
      expect(ethereumExchangeObservationSchema.safeParse({...incomplete,semanticCommitment:semantic(incomplete)}).success).toBe(false);
      const candidate={...fields,state:{...fields.state,inputBalance:String(balance)}};
      expect(ethereumExchangeObservationSchema.safeParse({...candidate,semanticCommitment:semantic(candidate)}).success).toBe(balance===10n);
      f.state.balance=balance;
      const live=await f.app.exchange.start(request,signal);
      if (balance===10n) expect(live).toMatchObject({state:"ready_for_wallet_review",expectedEffect:{kind:"erc20_approval",allowance:"10"}});
      else expect(live).toMatchObject({state:"blocked",failure:{error:{code:"exchange_conditions_unmet"}}});
      expect(f.wallet).not.toHaveBeenCalled();
    } finally {await f.close();}
  });

  it.each(["erc20_approval","permit2_approval"] as const)("omits output balance only in fee replacements of %s", async kind=>{
    const f=await setup();
    try {
      if (kind==="erc20_approval") f.state.erc20=0n;
      else f.state.permit=0n;
      const request=f.request("buy","sent");
      const first=await f.app.exchange.start(request,signal);
      if (first.state!=="ready_for_wallet_review") throw Error(JSON.stringify(first));
      expect(first.observation.data).toMatchObject({kind,state:{outputBalance:f.state.value}});
      f.app.exchange.cancel(first.observation.data.operationId);
      const original=f.tx.simulate.mock.calls[0]![2], wire=serializeDynamicFeeRequest(original);
      f.state.predecessor={status:"pending",transaction:normalizeRpcTransaction({...wire,input:wire.data,hash:f.hash,
        blockHash:null,blockNumber:null,transactionIndex:null},ethereumMainnetId)};
      const expectedRequest={...original,maxFeePerGas:parseUnsignedDecimal("11")};
      const review=await f.app.exchange.start({kind:"replace_fees",account:request.account,chainId:ethereumMainnetId,transactionHash:f.hash,
        fees:{maxFeePerGas:expectedRequest.maxFeePerGas,maxPriorityFeePerGas:expectedRequest.maxPriorityFeePerGas}},signal);
      if (review.state!=="ready_for_wallet_review" || !("deployment" in review.observation.data)) throw Error(JSON.stringify(review));
      const {semanticCommitment,...fields}=review.observation.data;
      expect(fields.kind).toBe(kind);
      expect(fields.state).not.toHaveProperty("outputBalance");
      expect(semanticCommitment).toBe(semantic(fields));
      const invented={...fields,state:{...fields.state,outputBalance:fields.state.inputBalance}};
      expect(ethereumExchangeObservationSchema.safeParse({...invented,semanticCommitment:semantic(invented)}).success).toBe(false);
      expect(f.app.exchange.get(fields.operationId)).toEqual(review);
      expect(f.tx.simulate.mock.calls.at(-1)?.[2]).toEqual(expectedRequest);
      expect(f.wallet).not.toHaveBeenCalled();
    } finally {await f.close();}
  });

  it.each([["buy","sent"],["buy","received"],["sell","sent"],["sell","received"]] as const)(
    "sends the independently encoded %s by %s request to the mock Wallet",async(direction,basis)=>{
      const f=await setup();
      try {
        const command=f.request(direction,basis);
        const review=await f.app.exchange.start(command,signal);
        expect(review.state,JSON.stringify(review)).toBe("ready_for_wallet_review");
        if (review.state!=="ready_for_wallet_review") throw Error("Expected an Ethereum review.");
        expect(review.observation.meta.contractVersion).toBe("3");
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

  it.each([
    {direction:"buy", traceResponse:"transfers", usdcMoved:8n, effect:"matched", failure:null},
    {direction:"sell", traceResponse:"transfers", usdcMoved:20n, effect:"matched", failure:null},
    {direction:"sell", traceResponse:"unsupported", usdcMoved:20n, effect:"unavailable", failure:"source_unavailable"},
    {direction:"sell", traceResponse:"http_limit", usdcMoved:20n, effect:"unavailable", failure:"rate_limited"},
    {direction:"sell", traceResponse:"rpc_limit", usdcMoved:19n, effect:"mismatched", failure:"rate_limited"},
    {direction:"sell", traceResponse:"no_slot", usdcMoved:20n, effect:"unavailable", failure:"runtime_busy"},
  ] as const)("records the $direction receipt with ETH trace $traceResponse", async ({direction, traceResponse, usdcMoved, effect, failure}) => {
    const trace: unknown[] = [];
    const fetchTrace = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://ethereum.invalid/");
      const request = JSON.parse(String(init?.body));
      expect(request.method).toBe("debug_traceTransaction");
      expect(request.params).toEqual([hash, {tracer:"flatCallTracer", tracerConfig:{includePrecompiles:true}}]);
      if (traceResponse === "http_limit") return new Response(null, {status:429});
      if (traceResponse === "rpc_limit" || traceResponse === "unsupported") return Response.json({
        jsonrpc:"2.0", id:request.id, error:{code:traceResponse === "rpc_limit" ? -32005 : -32601, message:"Unavailable"},
      });
      return Response.json({jsonrpc:"2.0", id:request.id, result:trace});
    });
    const f = await setup(undefined, traceResponse === "no_slot" ? undefined : fetchTrace);
    const {hash, account} = f;
    try {
      if (traceResponse === "no_slot") f.readTransfers.mockRejectedValue(new ChainOperationError("runtime_busy"));
      const sell = direction === "sell";
      const review = await f.app.exchange.start(f.request(direction, "received"), signal);
      if (review.state !== "ready_for_wallet_review") throw new Error("Expected a ready Ethereum swap.");
      const wire = serializeDynamicFeeRequest(f.tx.simulate.mock.calls[0]![2]);
      const manager = deployment.poolManager;
      const included = f.include(wire, [
        {address:usdc, topics:[keccak256FromUtf8("Transfer(address,address,uint256)"),
          slotWord(sell ? manager : account.address), slotWord(sell ? account.address : manager)],
          data:f.codec.encodeParameters([{type:"uint256"}], [usdcMoved])},
        {address:manager, topics:[uniswapV4SwapTopic, ethereumEthUsdcPool.poolId, slotWord(deployment.router)],
          data:f.codec.encodeParameters(["int128","int128","uint160","uint128","int24","uint24"].map(type=>({type})),
            sell ? [-8n,20n,1n<<96n,100n,0,500] : [20n,-8n,1n<<96n,100n,0,500])},
      ]);
      const frame = (traceAddress: number[], subtraces: number, from: string, to: string,
        value: string, input = "0x") => ({
        type:"call", traceAddress, subtraces, transactionPosition:0, transactionHash:hash,
        blockNumber:100, blockHash:included.block.blockHash,
        action:{callType:"call", from, to, value, input, gas:wire.gas},
        result:{gasUsed:traceAddress.length ? "0x0" : "0x5208", output:"0x"},
      });
      trace.push(frame([], 1, account.address, deployment.router, wire.value!, wire.data));
      if (sell) {
        trace.push(frame([0], 1, deployment.router, manager, "0xa"),
          frame([0,0], 0, manager, account.address, "0x2"));
      } else {
        trace.push(frame([0], 1, deployment.router, manager, "0x0"),
          frame([0,0], 0, manager, account.address, "0x14"));
      }
      f.state.predecessor = {status:"included", value:included};
      f.state.walletResponse = {status:"hash_returned", transactionHash:hash};
      let postStateStart = 0;
      const unitRead = vi.fn(() => { postStateStart = f.calls.length; });
      f.state.onReceiptDecimals = unitRead;
      expect(fetchTrace).not.toHaveBeenCalled();
      expect(await f.app.exchange.confirm({review, initiatedBy:"cli"}, signal)).toMatchObject({
        outcome:{status:"hash_returned", lookup:failure ? "failed" : "completed"},
      });
      const traceReads = traceResponse === "no_slot" ? f.readTransfers : fetchTrace;
      expect(traceReads).toHaveBeenCalledTimes(1);
      expect(unitRead).toHaveBeenCalledTimes(1);
      expect(f.calls.slice(postStateStart).sort()).toEqual([
        usdc + ":" + selector("balanceOf(address)"),
        usdc + ":" + selector("allowance(address,address)"),
        deployment.permit2 + ":" + selector("allowance(address,address,address)"),
      ].sort());
      const stored = await f.app.activity.get({account, transactionHash:hash});
      expect(stored?.inspection?.data).toMatchObject({
        status:"included", requestComparison:"matched", effectComparison:effect,
        fees:{amount:{raw:"105000"}}, tokenUnitReads:[{asset:{address:usdc}, status:"observed", value:"6"}],
        metadataComplete:true, postState:[{token:usdc, status:"observed", balance:{raw:"100"}}], finality:{status:"finalized"},
        nativeSwap:{terms:{kind:sell ? "pool_refund" : "payout"}, transfers:failure ? null : {transactionHash:hash,
          transfers:sell ? [
            {from:deployment.router, to:manager, wei:"10"}, {from:manager, to:account.address, wei:"2"},
          ] : [{from:manager, to:account.address, wei:"20"}]}},
      });
      expect(f.app.activity.list({account, cursor:null}).records).toEqual([stored]);
      expect(traceReads).toHaveBeenCalledTimes(1);
      if (failure) {
        expect(await f.app.activity.inspect({account, transactionHash:hash}, signal)).toMatchObject({
          status:"unavailable", observation:"included", recorded:true, failure:{error:{code:failure}},
        });
        expect(traceReads).toHaveBeenCalledTimes(2);
      }
    } finally { await f.close(); }
  });

  it("stops receipt enrichment on an inconsistent trace or a cancelled lookup", async () => {
    const f = await setup();
    try {
      const review = await f.app.exchange.start(f.request("sell", "received"), signal);
      if (review.state !== "ready_for_wallet_review") throw new Error("Expected a ready Ethereum swap.");
      const wire = serializeDynamicFeeRequest(f.tx.simulate.mock.calls[0]![2]);
      const included = f.include(wire, []);
      f.state.predecessor = {status:"included", value:included};
      f.state.walletResponse = {status:"hash_returned", transactionHash:f.hash};
      f.readTransfers.mockResolvedValue({
        block:{...included.block, blockHash:parseHash32("0x" + "de".repeat(32))},
        transactionHash:f.hash, transfers:[],
      });
      const unitRead = vi.fn();
      f.state.onReceiptDecimals = unitRead;
      expect(await f.app.exchange.confirm({review, initiatedBy:"cli"}, signal)).toMatchObject({
        outcome:{status:"hash_returned", recording:"recorded", lookup:"failed"},
      });
      const subject = {account:f.account, transactionHash:f.hash};
      expect(await f.app.activity.inspect(subject, signal)).toMatchObject({
        status:"unavailable", observation:"included", recorded:true, failure:{error:{code:"source_inconsistent"}},
      });
      const prior = await f.app.activity.get(subject);
      expect(prior).toMatchObject({inspection:null});
      const controller = new AbortController();
      f.readTransfers.mockImplementationOnce(async () => {
        controller.abort();
        throw new ChainOperationError("rate_limited");
      });
      expect(await f.app.activity.inspect(subject, controller.signal)).toMatchObject({
        status:"unavailable", observation:"included", recorded:true, failure:{error:{code:"request_aborted"}},
      });
      expect(await f.app.activity.get(subject)).toEqual(prior);
      expect(unitRead).not.toHaveBeenCalled();
    } finally { await f.close(); }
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
      const cardSections = exchangeReviewSections(review, "card");
      const controlLine = "USDC pause state: not paused. Selected account: not blocked.";
      expect(cardSections.filter(section => section.details !== true).flatMap(section => section.lines)).not.toContain(controlLine);
      expect(cardSections.find(section => section.details === true)?.lines).toContain(controlLine);
      const rows = new Map(cardSections.find(section => section.tableLabel === "Swap review")?.fields);
      expect(rows.get("Expected to send")).toBe("0.000000000000000008 ETH");
      expect(rows.get("ETH refund recipient")).toBe("Your account");
      expect(rows.has("Maximum network fee")).toBe(true);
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
  it("retains an Ethereum replacement swap Review if the predecessor contradicts its block", async () => {
    const f = await setup();
    try {
      const initial = await f.app.exchange.start(f.request("sell","sent"),signal);
      if (initial.state !== "ready_for_wallet_review") throw Error(JSON.stringify(initial));
      f.app.exchange.cancel(initial.observation.data.operationId);
      const wire = serializeDynamicFeeRequest(f.tx.simulate.mock.calls[0]![2]);
      const position = {blockNumber:f.block.number,blockHash:f.block.hash,transactionIndex:"0x0"};
      let pending = true;
      const differentTime = {...f.block,timestamp:"0x"+(BigInt(f.block.timestamp)+1n).toString(16)};
      const port = createTransactionChainReadPort({chainId:ethereumMainnetId,lifecycle:f.lifecycle,
        observationAuthority:f.tx.observationAuthority,rpc:{request:async method => {
          if (method === "eth_getTransactionByHash") return {...wire,hash:f.hash,input:wire.data,...(pending ?
            {blockNumber:null,blockHash:null,transactionIndex:null} : position)};
          if (method === "eth_getTransactionReceipt") return {transactionHash:f.hash,from:wire.from,to:wire.to,type:"0x2",...position,
            status:"0x1",cumulativeGasUsed:"0x5208",gasUsed:"0x5208",effectiveGasPrice:"0x5",contractAddress:null,logs:[]};
          if (method === "eth_getBlockByHash" || method === "eth_getBlockByNumber") return differentTime;
          throw Error("Unexpected predecessor RPC " + method);
        }}});
      f.tx.readTransaction.mockImplementation(port.readTransaction);
      const request = ethereumExchangeRequestSchema.parse({...f.request("buy","sent"),replaces:f.hash,fees:{maxFeePerGas:"12",maxPriorityFeePerGas:"2"}});
      const review = await f.app.exchange.start(request,signal);
      if (review.state !== "ready_for_wallet_review") throw Error(JSON.stringify(review));
      pending = false;
      const confirm = () => f.app.exchange.confirm({review,initiatedBy:"cli"},signal);
      await expect(confirm()).rejects.toSatisfy((e: unknown)=>exchangeFailureCode(e)==="source_inconsistent");
      expect(f.app.exchange.get(review.observation.data.operationId)).toEqual(review);
      expect(f.wallet).not.toHaveBeenCalled();
      pending = true;
      expect(await confirm()).toMatchObject({kind:"wallet_result",outcome:{status:"wallet_rejected"}});
      expect(f.wallet).toHaveBeenCalledOnce();
    } finally {await f.close();}
  });
  it.each([["40","2"],["30","3"]])("preserves the pending Ethereum call and nonce when increasing fees to %s/%s",async(maxFee,priority)=>{
    const f=await setup();
    try {
      const initial=ethereumExchangeRequestSchema.parse({...f.request("sell","received"),fees:{maxFeePerGas:"30",maxPriorityFeePerGas:"2"},deadline:"2026-09-08T00:01:00.000Z"});
      const review=await f.app.exchange.start(initial,signal);
      if (review.state!=="ready_for_wallet_review") throw Error(JSON.stringify(review));
      const original=f.tx.simulate.mock.calls[0]![2];
      f.app.exchange.cancel(review.observation.data.operationId);
      const wire=serializeDynamicFeeRequest(original);
      const prior=normalizeRpcTransaction({...wire,hash:f.hash,input:wire.data,blockHash:null,blockNumber:null,transactionIndex:null},ethereumMainnetId);
      f.state.predecessor={status:"pending",transaction:prior};
      const fees={maxFeePerGas:maxFee,maxPriorityFeePerGas:priority};
      const replacementCommand={kind:"replace_fees" as const,chainId:ethereumMainnetId,account:initial.account,
        transactionHash:f.hash,fees:ethereumExchangeRequestSchema.parse({...initial,fees}).fees};
      const wrongNonce = normalizeRpcTransaction({...wire, nonce:"0x2", hash:f.hash, input:wire.data,
        blockHash:null, blockNumber:null, transactionIndex:null},ethereumMainnetId);
      f.state.predecessor = {status:"pending", transaction:wrongNonce};
      for (const command of [replacementCommand, {...initial, replaces:f.hash, fees:replacementCommand.fees}]) {
        expect(await f.app.exchange.start(command,signal)).toMatchObject({
          state:"blocked", failure:{error:{code:"exchange_replacement_unavailable"}},
        });
      }
      expect(f.tx.simulate).toHaveBeenCalledOnce();
      expect(f.wallet).not.toHaveBeenCalled();
      f.state.predecessor = {status:"pending", transaction:prior};
      const replacement=await f.app.exchange.start(replacementCommand,signal);
      expect(replacement).toMatchObject({state:"ready_for_wallet_review",expectedEffect:review.expectedEffect});
      expect(f.tx.simulate.mock.calls[1]?.[2]).toEqual({...original,...fees});
      if (replacement.state!=="ready_for_wallet_review") throw Error(JSON.stringify(replacement));
      expect(replacement.observation.data.actionExpiresAt).toBe("2026-09-08T00:01:00.000Z");
      expect(replacement.observation.data.state).toHaveProperty("outputBalance");
      for (const [maximum,tip] of [["30","2"],["40","1"],["29","3"]]) {
        const invalidFees={maxFeePerGas:parseUnsignedDecimal(maximum),maxPriorityFeePerGas:parseUnsignedDecimal(tip)};
        expect(await f.app.exchange.start({kind:"replace_fees",chainId:ethereumMainnetId,account:initial.account,transactionHash:f.hash,fees:invalidFees},signal))
          .toMatchObject({state:"blocked",failure:{error:{code:"exchange_replacement_unavailable"}}});
        const invalid={...replacement.observation.data,intent:{...replacement.observation.data.intent,fees:invalidFees}};
        const {semanticCommitment:_,...withoutHash}=invalid;
        expect(ethereumExchangeObservationSchema.safeParse({...invalid,semanticCommitment:semantic(withoutHash)}).success).toBe(false);
      }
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
      const simulate=f.tx.simulate.getMockImplementation()!;
      f.tx.simulate.mockImplementationOnce(async (...args)=>{
        const result=await simulate(...args);
        f.setTime(initial.deadline);
        return result;
      });
      expect(await f.app.exchange.start(replacementCommand,signal)).toMatchObject({state:"blocked",failure:{error:{code:"review_expired"}}});
      expect(await f.app.exchange.start(replacementCommand,signal)).toMatchObject({state:"blocked",failure:{error:{code:"exchange_replacement_unavailable"}}});
      expect(f.wallet).toHaveBeenCalledTimes(2);
    } finally {await f.close();}
  });

  it.each([
    {name:"exact settlement and refund",charge:8,refund:2,outcome:"matched",paid:"0.000000000000000008 ETH"},
    {name:"full charge without refund",charge:10,refund:0,outcome:"matched",paid:"0.00000000000000001 ETH"},
    {name:"different refund amount",charge:8,refund:3,outcome:"mismatched",paid:"Unconfirmed"},
    {name:"different charge with the same refund",charge:7,refund:2,outcome:"mismatched",paid:"Unconfirmed"},
    {name:"different refund recipient",charge:8,refund:2,wrongRecipient:true,outcome:"mismatched",paid:"Unconfirmed"},
    {name:"refund before payment",charge:8,refund:2,reversed:true,outcome:"mismatched",paid:"Unconfirmed"},
    {name:"missing ETH movement evidence",charge:8,refund:null,outcome:"unavailable",paid:"Unconfirmed"},
    {name:"wrong pool with missing movement evidence",charge:8,refund:null,wrongPool:true,outcome:"mismatched",paid:"Unconfirmed"},
    {name:"missing USDC units with exact raw amounts",charge:8,refund:2,missingDecimals:true,outcome:"unavailable",paid:"0.000000000000000008 ETH"},
    {name:"missing USDC units with lower raw USDC",charge:8,refund:2,received:19n,missingDecimals:true,outcome:"unavailable"},
    {name:"valid USDC units with lower raw USDC",charge:8,refund:2,received:19n,outcome:"mismatched"},
    {name:"USDC shortfall without an ETH report",charge:8,refund:null,received:19n,outcome:"mismatched"},
    {name:"USDC shortfall without a decoded Swap",charge:8,refund:2,received:19n,undecodableSwap:true,outcome:"mismatched"},
    {name:"partial USDC transfers without an ETH report",charge:8,refund:null,received:19n,undecodableTransfer:true,outcome:"unavailable"},
    {name:"ETH deposit fully refunded without a decoded Swap",charge:8,refund:10,undecodableSwap:true,outcome:"mismatched"},
    {name:"pool charge above the ETH maximum without a trace",charge:11,refund:null,outcome:"mismatched"},
    {name:"pool USDC amount contradicts the exact output despite partial Transfer coverage",charge:8,refund:null,poolUsdc:19n,undecodableTransfer:true,outcome:"mismatched"},
    {name:"pool USDC amount lacks its required unit",charge:8,refund:null,poolUsdc:19n,missingDecimals:true,outcome:"unavailable"},
    {name:"pool USDC delta has the wrong direction",charge:8,refund:null,poolUsdc:-20n,missingDecimals:true,outcome:"mismatched"},
    {name:"wrong ETH recipient despite missing USDC units",charge:8,refund:2,missingDecimals:true,wrongRecipient:true,outcome:"mismatched"},
    {name:"undecodable Swap log with the right ETH recipient",charge:8,refund:2,undecodableSwap:true,outcome:"unavailable",paid:"Unconfirmed"},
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
  ])("stores and rereads the product PoolManager refund with $name",async({charge,refund,outcome,wrongRecipient,reversed,wrongPool,received=20n,poolUsdc=20n,missingDecimals,undecodableSwap,undecodableTransfer,unrelatedTransfer,extraApproval,otherUnitFails,otherAssetFirst,otherUnitMalformed,undecodableApproval,foreignPartialTransfer,paid})=>{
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
              data:undecodableSwap?"0x":f.codec.encodeParameters(["int128","int128","uint160","uint128","int24","uint24"].map(type=>({type})),[-BigInt(charge),poolUsdc,1n<<96n,100n,0,500])},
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
        expect(stored).toMatchObject({inspection:{meta:{contractVersion:"4"},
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
        if (paid !== undefined) {
          const sections = transactionRecordSections(record, "card");
          const primary = new Map(sections.find(section => section.tableLabel === "Transaction amounts and fees")?.fields);
          expect(primary.get("ETH paid")).toBe(paid);
          if (missingDecimals) {
            expect(primary.get("Received")).toBe("Amount unavailable");
            const details = transactionSectionsText(sections.filter(section => section.details));
            expect(details).toContain(`Raw amount: 20; ${ethereumUsdc.address}`);
          }
        }
        const text=transactionSectionsText(transactionRecordSections(record));
        if (wrongPool || undecodableSwap) expect(text).not.toContain("Observed ETH swap charge:");
        else expect(text).toContain(`Observed ETH swap charge: ${charge} wei.`);
        expect(text).toContain("Gas fee (receipt)");
        expect(text.includes("Gross ETH paid to PoolManager:")).toBe(refund!==null);
      } finally {await f.close();}
    });

  it.each([
    {observedPaid:11n, traceAvailable:false, swapDecodable:true, result:"mismatched"},
    {observedPaid:11n, traceAvailable:true, swapDecodable:false, result:"mismatched"},
    {observedPaid:8n, traceAvailable:false, swapDecodable:true, result:"unavailable"},
  ])("checks USDC spending of $observedPaid with trace=$traceAvailable and decoded Swap=$swapDecodable",
    async ({observedPaid, traceAvailable, swapDecodable, result}) => {
      const f = await setup();
      try {
        const review = await f.app.exchange.start(f.request("buy", "received"), signal);
        if (review.state !== "ready_for_wallet_review") throw new Error("Expected an ETH payout review.");
        const wire = serializeDynamicFeeRequest(f.tx.simulate.mock.calls[0]![2]);
        const included = f.include(wire, [
          {address:usdc, topics:[keccak256FromUtf8("Transfer(address,address,uint256)"),
            slotWord(f.account.address), slotWord(deployment.poolManager)],
            data:f.codec.encodeParameters([{type:"uint256"}], [observedPaid])},
          {address:deployment.poolManager, topics:[uniswapV4SwapTopic, ethereumEthUsdcPool.poolId, slotWord(deployment.router)],
            data:swapDecodable ? f.codec.encodeParameters(["int128","int128","uint160","uint128","int24","uint24"].map(type=>({type})),
              [20n,-8n,1n<<96n,100n,0,500]) : "0x"},
        ]);
        f.state.predecessor = {status:"included", value:included};
        f.state.walletResponse = {status:"hash_returned", transactionHash:f.hash};
        f.state.transfers = traceAvailable ? {block:included.block, transactionHash:f.hash,
          transfers:[{transferIndex:0, from:deployment.poolManager, to:f.account.address, wei:parseUnsignedDecimal("20")}] } : null;
        expect(await f.app.exchange.confirm({review, initiatedBy:"cli"}, signal)).toMatchObject({
          outcome:{status:"hash_returned", lookup:"completed"},
        });
        expect(f.app.activity.get({account:f.account, transactionHash:f.hash})).toMatchObject({inspection:{data:{
          requestComparison:"matched", effectComparison:result, movements:[{direction:"sent", amount:{raw:String(observedPaid)}}],
        }}});
      } finally { await f.close(); }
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
        expect(await f.inspectWithoutDeployment()).toMatchObject({meta:{contractVersion:"5"},data:{status:"included",conditions:null,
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
        const unknownApproval={...original,data:"0x",logIndex:"0x2"};
        const first=f.include(wire,[original,...(partial?[undecodable]:[]),
          ...(mode==="retainsKnownLog"||mode==="changesPostStateWithMissingLog"?[unknownApproval]:[])]);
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
        if (mode==="changesPostStateWithMissingLog") nextLogs.push(unknownApproval);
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
        if (postStateConflict||mode==="dropsKnownLog") {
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
      domains:cardDomains(f.app),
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

  it.each(["0x65", "0x66"])("preserves the review when Ethereum block %s repeats the review timestamp",async number=>{
    const f=await setup();
    try {
      const review=await f.app.exchange.start(f.request("sell","received"),signal);
      if (review.state!=="ready_for_wallet_review") throw Error(JSON.stringify(review));
      f.advanceHead(number, 0);
      await expect(f.app.exchange.confirm({review,initiatedBy:"cli"},signal)).rejects.toThrow("Required source evidence is inconsistent.");
      expect(f.app.exchange.get(review.observation.data.operationId)).toEqual(review);
      expect(f.wallet).not.toHaveBeenCalled();
    } finally {await f.close();}
  });

  it("sends the reviewed Ethereum request after height and time both advance",async()=>{
    const f=await setup();
    try {
      const review=await f.app.exchange.start(f.request("sell","received"),signal);
      if (review.state!=="ready_for_wallet_review") throw Error(JSON.stringify(review));
      f.advanceHead("0x66", 1);
      expect(await f.app.exchange.confirm({review,initiatedBy:"cli"},signal)).toMatchObject({kind:"wallet_result"});
      expect(f.wallet).toHaveBeenCalledTimes(1);
    } finally {await f.close();}
  });

});

describe("Ethereum receipt evidence across execution settings", () => {
  it("rejects a change in decimals on a repeated ordinary Ethereum receipt", async () => {
    const f = await setup();
    const subject = {account:f.account, transactionHash:f.hash};
    let app = f.app;
    try {
      const review = await app.exchange.start(f.request("sell","received"),signal);
      if (review.state !== "ready_for_wallet_review") throw Error(JSON.stringify(review));
      const wire = serializeDynamicFeeRequest(f.tx.simulate.mock.calls[0]![2]);
      expect(await app.exchange.confirm({review,initiatedBy:"cli"},signal)).toMatchObject({outcome:{status:"wallet_rejected"}});
      const transfer = {address:usdc,topics:[keccak256FromUtf8("Transfer(address,address,uint256)"),
        slotWord(deployment.poolManager),slotWord(f.account.address)],data:f.codec.encodeParameters([{type:"uint256"}],[20n])};
      f.state.predecessor = {status:"included",value:f.include(wire,[transfer])};
      await app.close();
      app = f.createApp(false);
      f.state.receiptFinality = "safe";
      const inspect = () => app.activity.inspect(subject, signal);
      expect((await inspect()).status).toBe("observed");
      const first = app.activity.get(subject)!;
      expect(first.inspection).toMatchObject({meta:{contractVersion:"5"}, data:{conditions:null,postState:[],
        finality:{status:"safe"},movements:[{amount:{raw:"20",decimals:{value:"6"}}}]}});
      const display = (row: typeof first) => transactionRecordSections(row).flatMap(s => s.lines);
      expect(display(first)).toContain("Received: 0.00002 USDC.");
      const store = () => f.ledger.database.transactionLedgerStore();
      const revision = store().revision(f.account);
      f.state.receiptDecimals = "7";
      f.state.receiptFinality = "finalized";
      expect(await inspect()).toMatchObject({status:"unavailable",failure:{error:{code:"source_inconsistent"}}});
      await app.close();
      await f.ledger.reopen();
      app = f.createApp(false);
      expect(app.activity.get(subject)).toEqual(first);
      expect(store().revision(f.account)).toBe(revision);
      expect(store().listReconciliation(f.account,null,1)).toHaveLength(1);
      f.state.receiptDecimals = "6";
      expect((await inspect()).status).toBe("observed");
      const saved = app.activity.get(subject)!;
      expect(display(saved)).toContain("Received: 0.00002 USDC.");
      expect(saved.inspection?.data).toMatchObject({finality:{status:"finalized"}});
      expect(store().listReconciliation(f.account,null,1)).toEqual([]);
      expect(BigInt(store().revision(f.account))).toBe(BigInt(revision)+1n);
    } finally {await app.close(); await f.close();}
  });

  it.each([7n,100n])("compares a delayed wallet lookup's partial USDC balance %s with its starting receipt", async balance => {
    const f = await setup();
    const subject = {account:f.account,transactionHash:f.hash};
    let enter!: () => void, resume!: () => void;
    const entered = new Promise<void>(resolve => {enter = resolve;});
    const gate = new Promise<void>(resolve => {resume = resolve;});
    let confirmation: ReturnType<typeof f.app.exchange.confirm> | undefined;
    try {
      f.state.erc20 = 0n;
      f.state.receiptFinality = "safe";
      const review = await f.app.exchange.start(f.request("buy","sent"),signal);
      if (review.state !== "ready_for_wallet_review") throw Error(JSON.stringify(review));
      const wire = serializeDynamicFeeRequest(f.tx.simulate.mock.calls[0]![2]);
      const approval = {address:usdc,topics:[keccak256FromUtf8("Approval(address,address,uint256)"),
        slotWord(f.account.address),slotWord("0x"+"be".repeat(20))],data:f.codec.encodeParameters([{type:"uint256"}],[10n])};
      f.state.predecessor = {status:"included",value:f.include(wire,[approval])};
      expect((await f.app.activity.inspect(subject,signal)).status).toBe("observed");
      const read = f.tx.readTransaction.getMockImplementation()!;
      // Pause the first receipt lookup after the wallet hash and its reference have been recorded.
      let waiting = true;
      f.tx.readTransaction.mockImplementation(async (...args) => {
        if (waiting && f.wallet.mock.calls.length) {
          waiting = false; enter(); await gate;
        }
        return read(...args);
      });
      f.state.walletResponse = {status:"hash_returned",transactionHash:f.hash};
      f.state.receiptAllowanceUnavailable = true;
      confirmation = f.app.exchange.confirm({review,initiatedBy:"cli"},signal);
      expect(await Promise.race([entered.then(() => true), confirmation.then(() => false)])).toBe(true);
      const store = () => f.ledger.database.transactionLedgerStore();
      expect(store().read(f.account,f.hash)).toMatchObject({origin:{kind:"wallet"},
        inspection:{meta:{contractVersion:"4"},data:{effectComparison:"unavailable",postState:[{balance:{raw:"100"}}]}}});
      expect((await f.app.activity.inspect(subject,signal)).status).toBe("observed");
      const latest = store().read(f.account,f.hash)!;
      expect(latest.inspection?.data).toMatchObject({requestComparison:"matched",effectComparison:"mismatched",
        postState:[{status:"unavailable"}],finality:{status:"safe"}});
      const revision = store().revision(f.account);
      f.state.balance = balance;
      f.state.receiptFinality = "finalized";
      resume();
      expect(await confirmation).toMatchObject({outcome:{status:"hash_returned",recording:"recorded",
        lookup:balance === 100n ? "completed" : "failed"}});
      await f.app.close();
      await f.ledger.reopen();
      if (balance === 100n) {
        const saved = store().read(f.account,f.hash)!;
        expect(saved.inspection?.data).toMatchObject({effectComparison:"mismatched",finality:{status:"finalized"}});
        expect(BigInt(store().revision(f.account))).toBe(BigInt(revision)+1n);
        expect(store().listReconciliation(f.account,null,1)).toEqual([]);
      } else {
        expect(store().read(f.account,f.hash)).toEqual(latest);
        expect(store().revision(f.account)).toBe(revision);
        expect(store().listReconciliation(f.account,null,1)).toEqual([latest]);
      }
      expect(store().readSendHold(f.account)).toBeNull();
    } finally {resume(); try {await confirmation;} finally {await f.close();}}
  });

  it("checks the qualified USDC balance even when the following allowance read reverts", async () => {
    const f = await setup();
    const scan = vi.spyOn(ReceiptActivity.prototype,"reconcileAccount");
    try {
      f.state.erc20 = 0n;
      f.state.receiptFinality = "safe";
      const review = await f.app.exchange.start(f.request("buy","sent"),signal);
      if (review.state !== "ready_for_wallet_review") throw Error(JSON.stringify(review));
      const wire = serializeDynamicFeeRequest(f.tx.simulate.mock.calls[0]![2]);
      const topic = (address: string) => "0x"+address.slice(2).padStart(64,"0");
      f.state.predecessor = {status:"included",value:f.include(wire,[{address:usdc,
        topics:[keccak256FromUtf8("Approval(address,address,uint256)"),topic(f.account.address),topic(deployment.permit2)],
        data:f.codec.encodeParameters([{type:"uint256"}],[10n])}])};
      f.state.walletResponse = {status:"hash_returned",transactionHash:f.hash};
      expect(await f.app.exchange.confirm({review,initiatedBy:"cli"},signal)).toMatchObject({outcome:{recording:"recorded",lookup:"completed"}});
      const subject = {account:f.account,transactionHash:f.hash};
      const store = () => f.ledger.database.transactionLedgerStore();
      const before = store().read(f.account,f.hash)!;
      expect(before.inspection).toMatchObject({meta:{contractVersion:"4"},data:{effectComparison:"matched",finality:{status:"safe"},
        postState:[{status:"observed",token:usdc,balance:{raw:"100"}}]}});
      if (before.origin.kind !== "wallet") throw Error("Expected the original wallet reference");
      const reference = before.origin.reference;
      const owner = scan.mock.contexts[0];
      if (!(owner instanceof ReceiptActivity)) throw Error("Expected the Review's receipt owner.");
      const hold = reserveFixtureSend(owner,f.account);
      expect(() => owner.recordWalletTransaction(hold,{reference,transactionHash:f.hash,receivedAt:null})).toThrow();
      const revision = store().revision(f.account), generation = store().readSendHold(f.account);
      expect(generation).not.toBeNull();
      f.state.receiptFinality = "finalized";
      f.state.receiptAllowanceUnavailable = true;
      f.state.balance = 7n;
      expect(await f.app.activity.inspect(subject,signal)).toMatchObject({status:"unavailable",failure:{error:{code:"source_inconsistent"}}});
      expect(store().read(f.account,f.hash)).toEqual(before);
      expect(store().revision(f.account)).toBe(revision);
      expect(store().listReconciliation(f.account,null,1)).toEqual([before]);
      expect(store().readSendHold(f.account)).toBe(generation);
      f.state.balance = 100n;
      expect(await f.app.activity.inspect(subject,signal)).toMatchObject({status:"observed",failure:null});
      await f.ledger.reopen();
      const saved = store().read(f.account,f.hash)!;
      expect(saved.inspection).toEqual(before.inspection);
      expect(saved.finalityUpdate?.claim.finality.status).toBe("finalized");
      expect(BigInt(store().revision(f.account))).toBe(BigInt(revision)+1n);
      expect(store().listReconciliation(f.account,null,1)).toEqual([]);
      expect(store().readSendHold(f.account)).toBeNull();
    } finally {scan.mockRestore(); await f.close();}
  });
  it.each([
    {firstQualified:false, nextQualified:true, kind:"transfer", missing:false},
    {firstQualified:true, nextQualified:false, kind:"transfer", missing:false},
    {firstQualified:true, nextQualified:true, kind:"transfer", missing:false},
    {firstQualified:false, nextQualified:false, kind:"transfer", missing:false},
    {firstQualified:false, nextQualified:true, kind:"approval", missing:false},
    {firstQualified:true, nextQualified:false, kind:"approval", missing:false},
    {firstQualified:true, nextQualified:true, kind:"approval", missing:false},
    {firstQualified:false, nextQualified:false, kind:"approval", missing:false},
    {firstQualified:false, nextQualified:true, kind:"transfer", missing:true},
    {firstQualified:true, nextQualified:false, kind:"approval", missing:true},
  ] as const)("compares USDC $kind with modes $firstQualified/$nextQualified and missing scope=$missing", async scenario => {
    const f = await setup();
    const subject = {account:f.account, transactionHash:f.hash};
    let app = f.app;
    const restart = async (qualified: boolean) => {
      await app.close();
      await f.ledger.reopen();
      app = f.createApp(qualified);
    };
    try {
      if (scenario.kind === "approval") f.state.erc20 = 0n;
      const review = await app.exchange.start(scenario.kind === "approval" ? f.request("buy","sent") : f.request("sell","received"),signal);
      if (review.state !== "ready_for_wallet_review") throw new Error("Expected an Ethereum Review.");
      const wire = serializeDynamicFeeRequest(f.tx.simulate.mock.calls[0]![2]);
      const manager = deployment.poolManager;
      const transfer = (from: string, to: string, index: string, data: string) => ({address:usdc,
        topics:[keccak256FromUtf8("Transfer(address,address,uint256)"),slotWord(from),slotWord(to)],
        data, logIndex:index});
      const twenty = f.codec.encodeParameters([{type:"uint256"}],[20n]);
      const incoming = transfer(manager,f.account.address,"0x0",twenty);
      const outgoing = transfer(f.account.address,manager,"0x2",scenario.missing ? "0x" : twenty);
      const approval = {address:usdc, topics:[keccak256FromUtf8("Approval(address,address,uint256)"),
        slotWord(f.account.address),slotWord(deployment.permit2)],
        data:f.codec.encodeParameters([{type:"uint256"}],[10n]),logIndex:"0x0"};
      const swap = {address:manager,topics:[uniswapV4SwapTopic,ethereumEthUsdcPool.poolId,slotWord(deployment.router)],
        data:f.codec.encodeParameters(["int128","int128","uint160","uint128","int24","uint24"].map(type=>({type})),[-8n,20n,1n<<96n,100n,0,500]),logIndex:"0x1"};
      const unrelated = {address:deployment.permit2,topics:[keccak256FromUtf8("Approval(address,address,address,uint160,uint48)")],data:"0x",logIndex:"0x3"};
      f.state.walletResponse = {status:"hash_returned",transactionHash:f.hash};
      f.tx.readTransaction.mockRejectedValueOnce(new ChainOperationError("chain_response_unavailable"));
      expect(await app.exchange.confirm({review,initiatedBy:"cli"},signal)).toMatchObject({outcome:{recording:"recorded",lookup:"failed"}});

      await restart(scenario.firstQualified);
      f.state.receiptFinality = "safe";
      f.state.predecessor = {status:"included",value:f.include(wire,[...(scenario.kind === "transfer" ? [incoming,swap] : [approval]),unrelated])};
      expect(await app.activity.inspect(subject,signal)).toMatchObject({status:"observed",recorded:true});
      const original = app.activity.get(subject);
      expect(original?.inspection?.meta.contractVersion).toBe(scenario.firstQualified ? "4" : "5");
      if (!scenario.firstQualified) {
        if (!original?.inspection || !("usdcLogCoverage" in original.inspection.data)) {
          throw new Error("Expected admitted USDC log scope.");
        }
        const {usdcLogCoverage, ...withoutCoverage} = original.inspection.data;
        expect(usdcLogCoverage).toEqual({transfers:true,approvals:true});
        for (const data of [withoutCoverage, {...withoutCoverage,usdcLogCoverage:{transfers:false,approvals:true}}]) {
          expect(activityTransactionRecordSchema.safeParse({...original,inspection:{...original.inspection,data}}).success).toBe(false);
        }
      }

      await restart(scenario.nextQualified);
      const ledger = f.ledger.database.transactionLedgerStore();
      const revision = ledger.revision(f.account);
      expect(ledger.listReconciliation(f.account,null,1)).toHaveLength(1);
      f.setTime("2026-09-08T00:00:03.000Z");
      f.state.receiptFinality = "finalized";
      const changed = scenario.kind === "transfer" ? [incoming,swap,outgoing] : scenario.missing ? [{...approval,data:"0x"}] : [];
      f.state.predecessor = {status:"included",value:f.include(wire,[...changed,unrelated])};
      const observed = await app.activity.inspect(subject,signal);
      const current = app.activity.get(subject);
      expect(current?.inspection).toEqual(original?.inspection);
      expect(app.activity.list({account:f.account,cursor:null}).records).toEqual([current]);
      if (scenario.missing) {
        expect(observed).toMatchObject({status:"observed",recorded:true,failure:null});
        expect(current?.finalityUpdate?.claim.finality.status).toBe("finalized");
      } else {
        expect(observed).toMatchObject({status:"unavailable",observation:"included",recorded:true,failure:{error:{code:"source_inconsistent"}}});
        expect(current).toEqual(original);
        expect(ledger.revision(f.account)).toBe(revision);
        expect(ledger.listReconciliation(f.account,null,1)).toHaveLength(1);
      }
      expect(f.wallet).toHaveBeenCalledOnce();
    } finally {
      await app.close();
      await f.close();
    }
  });

  it("keeps the Wallet hash on a conflicting automatic receipt lookup and blocks later reconciliation",async () => {
    const f=await setup();
    try {
      const command=f.request("sell","received");
      const initial=await f.app.exchange.start(command,signal);
      if (initial.state!=="ready_for_wallet_review") throw new Error("Expected a ready Review.");
      const wire=serializeDynamicFeeRequest(f.tx.simulate.mock.calls[0]![2]);
      const manager=deployment.poolManager;
      const transfer=(from: string,to: string,index: string)=>({address:usdc,logIndex:index,
        topics:[keccak256FromUtf8("Transfer(address,address,uint256)"),slotWord(from),slotWord(to)],
        data:f.codec.encodeParameters([{type:"uint256"}],[20n])});
      const incoming=transfer(manager,f.account.address,"0x0");
      const outgoing=transfer(f.account.address,manager,"0x2");
      const swap={address:manager,logIndex:"0x1",topics:[uniswapV4SwapTopic,ethereumEthUsdcPool.poolId,slotWord(deployment.router)],
        data:f.codec.encodeParameters(["int128","int128","uint160","uint128","int24","uint24"].map(type=>({type})),[-8n,20n,1n<<96n,100n,0,500])};
      const unrelated={address:deployment.permit2,logIndex:"0x3",topics:[keccak256FromUtf8("Approval(address,address,address,uint160,uint48)")],data:"0x"};
      const subject={account:f.account,transactionHash:f.hash};
      f.state.receiptFinality="safe";
      f.state.predecessor={status:"included",value:f.include(wire,[incoming,swap,unrelated])};
      expect(await f.app.activity.inspect(subject,signal)).toMatchObject({status:"observed",recorded:true});
      const review=await f.app.exchange.start(command,signal);
      if (review.state!=="ready_for_wallet_review") throw new Error("Expected a new ready Review.");
      f.wallet.mockImplementationOnce(async () => {
        f.state.receiptFinality="finalized";
        f.state.predecessor={status:"included",value:f.include(wire,[incoming,swap,outgoing,unrelated])};
        return transactionAttempt(f.clock,Promise.resolve({status:"hash_returned",transactionHash:f.hash}));
      });
      const result=await f.app.exchange.confirm({review,initiatedBy:"cli"},signal);
      expect(result).toMatchObject({kind:"wallet_result",outcome:{status:"hash_returned",transactionHash:f.hash,recording:"recorded",lookup:"failed"}});
      const retained=f.app.activity.get(subject);
      expect(retained).toMatchObject({origin:{kind:"wallet"},inspection:{data:{finality:{status:"safe"},
        movements:[{amount:{raw:"20"}}]}},finalityUpdate:null});
      expect(await f.app.exchange.start(command,signal)).toMatchObject({state:"blocked",failure:{error:{code:"source_inconsistent"}}});
      expect(f.wallet).toHaveBeenCalledOnce();
      expect(f.app.activity.get(subject)).toEqual(retained);
    } finally { await f.close(); }
  });

  it.each(["order", "multiplicity"] as const)("retains confirmed USDC Approval %s without log positions",async variant=>{
    const f=await setup();
    const ordinary=f.createApp(false);
    try {
      f.state.erc20=0n;
      const review=await f.app.exchange.start(f.request("buy","sent"),signal);
      if (review.state!=="ready_for_wallet_review") throw new Error("Expected a ready approval Review.");
      const wire=serializeDynamicFeeRequest(f.tx.simulate.mock.calls[0]![2]);
      const approval=(spender: string)=>({address:usdc,
        topics:[keccak256FromUtf8("Approval(address,address,uint256)"),slotWord(f.account.address),slotWord(spender)],
        data:f.codec.encodeParameters([{type:"uint256"}],[10n])});
      const first=approval(deployment.permit2);
      const second=approval(variant==="order" ? deployment.router : deployment.permit2);
      const subject={account:f.account,transactionHash:f.hash};
      f.state.receiptFinality="safe";
      f.state.predecessor={status:"included",value:f.include(wire,[first,second])};
      expect(await ordinary.activity.inspect(subject,signal)).toMatchObject({status:"observed",recorded:true});
      const before=ordinary.activity.get(subject);
      f.state.receiptFinality="finalized";
      f.state.predecessor={status:"included",value:f.include(wire,variant==="order" ? [second,first] : [first])};
      expect(await ordinary.activity.inspect(subject,signal)).toMatchObject({status:"unavailable",failure:{error:{code:"source_inconsistent"}}});
      expect(ordinary.activity.get(subject)).toEqual(before);
    } finally { await ordinary.close(); await f.close(); }
  });

  it("records recovered positioned USDC transfers after finalization while preserving the original card", async () => {
    const f = await setup();
    const subject = {account:f.account, transactionHash:f.hash};
    const db = f.ledger.database;
    db.ownerStore().publishOwner(createOwnerInstanceId(), Buffer.alloc(32, 7).toString("base64url"), f.clock.now());
    const cards = new PresentationCardApplication({
      work:new PresentationWorkBudget(), ownerSignal:signal, clock:f.clock,
      store:db.presentationCardStore(), snapshots:db.presentationSnapshotStore(),
      admitReviewDiscard:f.app.admitReviewDiscard, reviews:f.app.presentations, domains:cardDomains(f.app),
      readExecution:{execute:async () => captureCanonicalJson(f.app.activity.get(subject))},
    });
    const openCard = async (cardId: ReturnType<typeof createOperationId>) => {
      const {presentation} = await cards.open({cardId, cardOpenRequestId:createOperationId()});
      if (presentation.display.kind !== "snapshot") throw new Error("Expected a stored Activity snapshot.");
      const snapshot = db.presentationSnapshotStore().read(presentation.display.resource.descriptor.snapshotId);
      if (snapshot.status !== "available") throw new Error("Expected stored snapshot bytes.");
      return admitSnapshotRecord(snapshot.value).admittedResult;
    };
    const publish = async () => (await cards.startRead({capabilityId:"activity.get_transaction", input:subject},signal)).cardId;
    try {
      const review = await f.app.exchange.start(f.request("sell","received"),signal);
      if (review.state !== "ready_for_wallet_review") throw new Error("Expected an Ethereum Review.");
      const wire = serializeDynamicFeeRequest(f.tx.simulate.mock.calls[0]![2]);
      const manager = deployment.poolManager;
      const amount = (raw: bigint) => f.codec.encodeParameters([{type:"uint256"}],[raw]);
      const transfer = (from: string, to: string, data: string) => ({address:usdc,
        topics:[keccak256FromUtf8("Transfer(address,address,uint256)"),slotWord(from),slotWord(to)],data});
      const credit = transfer(manager,f.account.address,amount(20n));
      const debit = transfer(f.account.address,manager,"0x");
      const swap = {address:manager,topics:[uniswapV4SwapTopic,ethereumEthUsdcPool.poolId,slotWord(deployment.router)],
        data:f.codec.encodeParameters(["int128","int128","uint160","uint128","int24","uint24"].map(type=>({type})),
          [-8n,20n,1n<<96n,100n,0,500])};
      const first = f.include(wire,[credit,swap,debit]);
      const transfers = {block:first.block,transactionHash:f.hash,transfers:[
        {transferIndex:0,from:deployment.router,to:manager,wei:parseUnsignedDecimal("10")},
        {transferIndex:1,from:manager,to:f.account.address,wei:parseUnsignedDecimal("2")},
      ]};
      f.state.predecessor = {status:"included",value:first};
      f.state.receiptFinality = "safe";
      f.state.transfers = transfers;
      f.state.walletResponse = {status:"hash_returned",transactionHash:f.hash};
      expect(await f.app.exchange.confirm({review,initiatedBy:"cli"},signal)).toMatchObject({outcome:{recording:"recorded",lookup:"completed"}});
      const partial = f.app.activity.get(subject);
      expect(partial?.inspection).toMatchObject({meta:{contractVersion:"4"},data:{effectComparison:"unavailable",
        eventCoverage:"unavailable",movements:[{amount:{raw:"20"}}]}});
      const partialCard = await publish();

      f.setTime("2026-09-08T00:00:02.000Z");
      f.state.transfers = null;
      f.state.receiptFinality = "finalized";
      const observed = {status:"observed",observation:"included",recorded:true,failure:null};
      expect(await f.app.activity.inspect(subject,signal)).toMatchObject(observed);
      const finalized = f.app.activity.get(subject);
      expect(finalized?.inspection).toEqual(partial?.inspection);
      expect(finalized?.finalityUpdate?.claim.finality.status).toBe("finalized");
      const store = db.transactionLedgerStore();
      expect(store.listReconciliation(f.account,null,1)).toHaveLength(0);
      const revision = store.revision(f.account);

      f.setTime("2026-09-08T00:00:03.000Z");
      f.state.transfers = transfers;
      f.state.receiptFinality = "safe";
      f.state.predecessor = {status:"included",value:f.include(wire,[{...credit,data:amount(21n)},swap,{...debit,data:amount(2n)}])};
      expect(await f.app.activity.inspect(subject,signal)).toMatchObject({status:"unavailable",observation:"included",recorded:true,
        failure:{error:{code:"source_inconsistent"}}});
      expect(f.app.activity.get(subject)).toEqual(finalized);
      expect(store.revision(f.account)).toBe(revision);

      f.setTime("2026-09-08T00:00:04.000Z");
      f.state.predecessor = {status:"included",value:f.include(wire,[credit,swap,{...debit,data:amount(1n)}])};
      expect(await f.app.activity.inspect(subject,signal)).toMatchObject(observed);
      const recovered = f.app.activity.get(subject);
      expect(recovered?.inspection).toMatchObject({data:{effectComparison:"mismatched",eventCoverage:"complete",
        movements:[{amount:{raw:"19"}}]}});
      expect(recovered?.finalityUpdate).toEqual(finalized?.finalityUpdate);
      expect(f.app.activity.list({account:f.account,cursor:null}).records).toEqual([recovered]);
      expect(await openCard(await publish())).toEqual(recovered);
      expect(await openCard(partialCard)).toEqual(partial);
    } finally {
      await cards.close();
      await f.close();
    }
  });

  it("preserves distinct evidence, accepts a complete or equivalent reread, and reopens each original card", async () => {
    const f = await setup();
    const subject = {account:f.account, transactionHash:f.hash};
    const list = {account:f.account, cursor:null};
    let app = f.app;
    let cards: PresentationCardApplication | undefined;
    const reopen = async (execution: boolean) => {
      await cards?.close();
      cards = undefined;
      await app.close();
      await f.ledger.reopen();
      app = f.createApp(execution);
    };
    const cardApplication = () => {
      const db = f.ledger.database;
      return cards ??= new PresentationCardApplication({
        work:new PresentationWorkBudget(), ownerSignal:signal, clock:f.clock,
        store:db.presentationCardStore(), snapshots:db.presentationSnapshotStore(),
        admitReviewDiscard:app.admitReviewDiscard, reviews:app.presentations, domains:cardDomains(app),
        readExecution:{execute:async input => {
          expect(input).toEqual({capabilityId:"activity.get_transaction", input:subject});
          return captureCanonicalJson(app.activity.get(subject));
        }},
      });
    };
    const openCard = async (cardId: ReturnType<typeof createOperationId>) => {
      const {presentation} = await cardApplication().open({cardId, cardOpenRequestId:createOperationId()});
      if (presentation.display.kind !== "snapshot") throw new Error("Expected a stored Activity snapshot.");
      const original = f.ledger.database.presentationSnapshotStore().read(presentation.display.resource.descriptor.snapshotId);
      if (original.status !== "available") throw new Error("Expected the original snapshot bytes.");
      return admitSnapshotRecord(original.value).admittedResult;
    };
    const publish = async () => (await cardApplication().startRead(
      {capabilityId:"activity.get_transaction", input:subject}, signal)).cardId;
    try {
      f.ledger.database.ownerStore().publishOwner(createOwnerInstanceId(), Buffer.alloc(32, 7).toString("base64url"), f.clock.now());
      const review = await app.exchange.start(f.request("sell","received"), signal);
      if (review.state !== "ready_for_wallet_review") throw new Error("Expected the ETH/USDC review.");
      const wire = serializeDynamicFeeRequest(f.tx.simulate.mock.calls[0]![2]);
      f.state.walletResponse = {status:"hash_returned", transactionHash:f.hash};
      f.tx.readTransaction.mockRejectedValueOnce(new ChainOperationError("chain_response_unavailable"));
      expect(await app.exchange.confirm({review, initiatedBy:"cli"}, signal)).toMatchObject({
        kind:"wallet_result", outcome:{status:"hash_returned", recording:"recorded", lookup:"failed"},
      });

      const included = f.include(wire, [
        {address:usdc, topics:[keccak256FromUtf8("Transfer(address,address,uint256)"),
          slotWord(deployment.poolManager), slotWord(f.account.address)], data:f.codec.encodeParameters([{type:"uint256"}],[20n])},
        {address:deployment.poolManager, topics:[uniswapV4SwapTopic, ethereumEthUsdcPool.poolId, slotWord(deployment.router)],
          data:f.codec.encodeParameters(["int128","int128","uint160","uint128","int24","uint24"].map(type=>({type})),
            [-8n,20n,1n<<96n,100n,0,500])},
      ]);
      f.state.predecessor = {status:"included", value:included};
      f.state.receiptFinality = "safe";
      await reopen(false);
      const accepted = {status:"observed", observation:"included", recorded:true, failure:null};
      expect(await app.activity.inspect(subject,signal)).toMatchObject(accepted);
      const ordinary = app.activity.get(subject);
      expect(ordinary?.inspection?.data).toMatchObject({effectComparison:"unavailable",
        movements:[{amount:{raw:"20", decimals:{status:"available", value:"6"}}}]});
      const ordinaryCard = await publish();
      expect(await openCard(ordinaryCard)).toEqual(ordinary);

      await reopen(true);
      f.state.transfers = {block:included.block, transactionHash:f.hash, transfers:[
        {transferIndex:1, from:deployment.router, to:deployment.poolManager, wei:parseUnsignedDecimal("10")},
        {transferIndex:2, from:deployment.poolManager, to:f.account.address, wei:parseUnsignedDecimal("2")},
      ]};
      f.state.receiptDecimals = null;
      f.setTime("2026-09-08T00:00:01.000Z");
      expect(await app.activity.inspect(subject,signal)).toMatchObject(accepted);
      expect(app.activity.get(subject)).toEqual(ordinary);

      f.state.receiptDecimals = "6";
      f.state.receiptAllowanceUnavailable = true;
      expect(await app.activity.inspect(subject,signal)).toMatchObject(accepted);
      const qualified = app.activity.get(subject);
      expect(qualified?.inspection?.data).toMatchObject({effectComparison:"unavailable", nativeSwap:{transfers:f.state.transfers},
        positionedLogs:[{logIndex:"0"},{logIndex:"1"}], tokenUnitReads:[{status:"observed",value:"6"}]});

      // The new observation has the same facts and a later independent source time.
      f.setTime("2026-09-08T00:00:02.000Z");
      expect(await app.activity.inspect(subject,signal)).toMatchObject(accepted);
      const equivalent = app.activity.get(subject);
      if (qualified?.inspection?.data.status !== "included" || equivalent?.inspection?.data.status !== "included") {
        throw new Error("Expected both observed receipts.");
      }
      expect(equivalent.inspection.data.nativeSwap).toEqual(qualified.inspection.data.nativeSwap);
      expect(equivalent.inspection.data.quantityObservationId).not.toBe(qualified.inspection.data.quantityObservationId);
      const qualifiedCard = await publish();
      expect(await openCard(qualifiedCard)).toEqual(equivalent);

      await reopen(false);
      f.state.receiptFinality = "finalized";
      expect(await app.activity.inspect(subject,signal)).toMatchObject(accepted);
      const current = app.activity.get(subject);
      expect(current?.inspection).toEqual(equivalent.inspection);
      expect(current?.finalityUpdate?.claim.finality.status).toBe("finalized");
      expect(app.activity.list(list).records).toEqual([current]);
      const currentCard = await publish();

      f.state.receiptDecimals = "7";
      const store = f.ledger.database.transactionLedgerStore();
      const revision = store.revision(f.account);
      expect(await app.activity.inspect(subject,signal)).toMatchObject({status:"unavailable", observation:"included", recorded:true,
        failure:{error:{code:"source_inconsistent"}}});
      expect(store.revision(f.account)).toBe(revision);
      expect(app.activity.get(subject)).toEqual(current);

      await reopen(true);
      const lookups = f.tx.readTransaction.mock.calls.length;
      const calls = f.calls.length;
      const traces = f.readTransfers.mock.calls.length;
      expect(await openCard(ordinaryCard)).toEqual(ordinary);
      expect(await openCard(qualifiedCard)).toEqual(equivalent);
      expect(await openCard(currentCard)).toEqual(current);
      expect(app.activity.list(list).records).toEqual([current]);
      expect(f.tx.readTransaction).toHaveBeenCalledTimes(lookups);
      expect(f.calls).toHaveLength(calls);
      expect(f.readTransfers).toHaveBeenCalledTimes(traces);
      expect(f.wallet).toHaveBeenCalledOnce();
    } finally {
      await cards?.close();
      await app.close();
      await f.close();
    }
  });
});
