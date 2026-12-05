import {BlockIdentities} from "../../src/chain/block-identities.js";
import Database from "better-sqlite3";
import {describe, expect, it, vi} from "vitest";
import {createChainInvocationLifecycle, createErc20CallEncoder} from "../../src/chain/index.js";
import {canonicalBlockReference, createBoundedRpcRequester} from "../../src/chain/rpc.js";
import {createPinnedEvmReadPort} from "../../src/chain/protocol-reads.js";
import {createSigningCodec} from "../../src/chain/evm-standard.js";
import {createRobinhoodExchangeDeployment} from "../../src/protocols/uniswap-v4/robinhood-execution.js";
import {ethereumEthUsdcPool} from "../../src/protocols/uniswap-v4/client.js";
import {ethereumMainnetId, ethereumUsdc, productChainId} from "../../src/registry/client.js";
import {ReceiptActivity} from "../../src/receipt-activity/application.js";
import {createReviewApplication} from "../../src/review/application.js";
import type {ExchangeAction} from "../../src/review/preparation.js";
import {exchangeCommandSchema} from "../../src/review/exchange.js";
import {ExchangeError} from "../../src/review/errors.js";
import {walletConnectionDataSchema} from "../../src/wallet/connection-contract.js";
import type {WalletTransactionResponse} from "../../src/wallet/request-contract.js";
import {activeWalletFixturePort} from "../wallet/account-fixture.js";
import {transactionAttempt} from "../wallet/transaction-attempt-fixture.js";
import {createNativeReceiptFixture} from "../receipt-activity/native-swap-fixture.js";
import {createReceiptFixture, reserveFixtureSend} from "../receipt-activity/fixture.js";

const signal = new AbortController().signal;

describe("exchange network ownership", () => {
  it("selects the live receipt for the requested chain before reading its deployment", async () => {
    const eth = await createNativeReceiptFixture({name:"network", direction:"input", settlement:8, final:2, result:"matched"}, {wallet:false});
    const base = eth.fixture;
    const {deps} = base;
    const raw = new Database(base.path);
    const lifecycle = createChainInvocationLifecycle(signal);
    const calls: {method: string; params: unknown[]}[] = [];
    const rpc = createBoundedRpcRequester({url: "https://chain.invalid", fetch: async (_url, init) => {
      const {method, params, id} = JSON.parse(String(init?.body));
      calls.push({method, params});
      const result = method === "eth_chainId" ? "0x1" : method === "eth_getBlockByNumber" ? base.block : undefined;
      if (result === undefined && method !== "eth_call") throw new Error("Unexpected RPC method " + method);
      return new Response(JSON.stringify({jsonrpc:"2.0", id, ...(result === undefined
        ? {error:{code:3,message:"execution reverted",data:"0x"}} : {result})}));
    }});
    const reads = createPinnedEvmReadPort({rpc, lifecycle, chainId: ethereumMainnetId,
      observationAuthority: eth.scope.chain.reads.observationAuthority, erc20Encoder: await createErc20CallEncoder(),
      contractSourceVerification: {inspect: async () => {throw new Error("Unexpected source read.");}}});
    const readHash = vi.fn(async () => ({status:"not_found" as const}));
    const swap: ExchangeAction = () => async (context, block) => {
      const units = await reads.readTokenDecimals(context,block,ethereumUsdc.address);
      if (units.status === "reverted") throw new ExchangeError("exchange_contract_unavailable");
      throw new Error("The non-default test deployment requires the decimals failure.");
    };
    const snapshot = await deps.activeWallet.capture();
    if (snapshot.connection.status !== "connected") throw new Error("Expected connected fixture.");
    const connection = walletConnectionDataSchema.parse({...snapshot.connection, namespaces:[{key:"eip155",
      accounts:[ethereumMainnetId,productChainId].map(id => id + ":" + eth.account.address),
      methods:["eth_sendTransaction"],events:["accountsChanged","chainChanged"]}]});
    const wallet = vi.fn(async () => {throw new Error("Unexpected wallet dispatch.");});
    const robinBlock = vi.spyOn(deps.reads,"resolveBlock");
    const official = vi.spyOn(deps.officialAssets,"synchronize");
    const factory = vi.spyOn(deps.officialAssetReads,"verifyAtBlock");
    const app = createReviewApplication({clock: deps.clock, activeWallet: activeWalletFixturePort(()=>({...snapshot,connection})),
      ledger: base.database.transactionLedgerStore(), signingCodec:createSigningCodec(),
      walletRequests:{hasPendingRequest:()=>false,startRequest:wallet},
      networks: [{...eth.scope, chain:{...eth.scope.chain, chainInvocations:lifecycle, reads,
        transactions:{...eth.scope.chain.transactions, readTransaction:readHash}},
        execution:{deployment:{...eth.scope.deployment!,actions:{swap}},createInvocationPorts:deps.createInvocationPorts}},
        {codec:base.codec,nativeUnitAuthority:base.nativeUnitAuthority,chain:{...deps,invocationPorts:base.invocationPorts},
          execution:{deployment:createRobinhoodExchangeDeployment(deps),createInvocationPorts:deps.createInvocationPorts}}]});
    try {
      // Identify the two live instances independently via public inspect. An aborted lookup writes no rows.
      const inspector = vi.spyOn(ReceiptActivity.prototype,"inspect");
      for (const account of [eth.account,base.reference.account]) {
        await app.activity.inspect({account,transactionHash:eth.hash},AbortSignal.abort());
      }
      const [owner, robinhood] = inspector.mock.contexts;
      if (!(owner instanceof ReceiptActivity) || !(robinhood instanceof ReceiptActivity)) throw new Error("Missing live receipt owner.");
      expect(owner).not.toBe(robinhood);
      const otherHold = vi.spyOn(robinhood, "sendHold");
      const otherReconcile = vi.spyOn(robinhood, "reconcileAccount");
      const hold = vi.spyOn(owner, "sendHold");
      const reserve = vi.spyOn(owner, "reserveWalletTransaction");
      const request = {...base.input.request, chainId:ethereumMainnetId, poolId:ethereumEthUsdcPool.poolId};
      if (!("stockTokenAddress" in request)) throw new Error("Expected stock token input.");
      const {stockTokenAddress: _token, ...selected} = request;
      const command = exchangeCommandSchema.parse(selected);
      const start = () => app.exchange.start(command,signal);
      expect(await start()).toMatchObject({state:"blocked",failure:{error:{code:"exchange_contract_unavailable"}}});
      expect(calls.filter(call=>call.method==="eth_call")).toEqual([{method:"eth_call",
        params:[{to:ethereumUsdc.address,data:"0x313ce567"},canonicalBlockReference(eth.included.block.blockHash)]}]);
      const reservation = reserveFixtureSend(owner,eth.account);
      const ledger = base.database.transactionLedgerStore();
      const generation = ledger.readSendHold(eth.account);
      expect(generation).not.toBeNull();
      expect(ledger.readSendHold(base.reference.account)).toBeNull();
      hold.mockClear(); reserve.mockClear(); calls.length=0;
      expect(await start()).toMatchObject({state:"blocked",failure:{error:{code:"exchange_send_on_hold"}}});
      expect(hold).toHaveBeenCalledWith(eth.account);
      expect(calls).toEqual([]);
      expect(readHash).not.toHaveBeenCalled();

      raw.exec("CREATE TRIGGER refuse_first_hash BEFORE INSERT ON transaction_ledger BEGIN SELECT RAISE(ABORT,'ledger fault'); END");
      expect(()=>owner.recordWalletTransaction(reservation,{reference:eth.reference,transactionHash:eth.hash,receivedAt:deps.clock.now()})).toThrow();
      raw.exec("DROP TRIGGER refuse_first_hash");
      expect(await start()).toMatchObject({state:"blocked",failure:{error:{code:"exchange_transaction_unobserved"}}});
      expect(readHash.mock.calls).toEqual([[expect.anything(),eth.hash,expect.any(BlockIdentities)]]);
      expect(ledger.readSendHold(eth.account)).toBe(generation);
      expect(ledger.read(eth.account,eth.hash)).toBeNull();
      expect(otherHold).not.toHaveBeenCalled();
      expect(otherReconcile).not.toHaveBeenCalled();
      expect(robinBlock).not.toHaveBeenCalled();
      expect(official).not.toHaveBeenCalled();
      expect(factory).not.toHaveBeenCalled();
      expect(reserve).not.toHaveBeenCalled();
      expect(wallet).not.toHaveBeenCalled();
    } finally {await app.close(); raw.close(); await lifecycle.close(); await eth.close();}
  });

  it.each(["timely","late"] as const)("carries the original command and receipt reservation through a %s hash", async timing => {
    const f = await createReceiptFixture();
    const {deps} = f;
    const deployment = createRobinhoodExchangeDeployment({...deps,transactions:f.transactions});
    const swap = vi.fn(deployment.actions.swap!);
    let settle!: (value: WalletTransactionResponse) => void;
    const final = new Promise<WalletTransactionResponse>(resolve => {settle=resolve;});
    const hash = {status:"hash_returned" as const,transactionHash:f.hash};
    const startRequest = vi.fn(async () => transactionAttempt(deps.clock, Promise.resolve(timing === "timely"
      ? hash : {status:"delivery_unknown",reason:"request_expired"}), final));
    const app = createReviewApplication({clock:deps.clock,activeWallet:deps.activeWallet,signingCodec:createSigningCodec(),
      walletRequests:{startRequest,hasPendingRequest:()=>false},ledger:f.database.transactionLedgerStore(),
      networks:[{codec:f.codec,nativeUnitAuthority:f.nativeUnitAuthority,
        chain:{...deps,transactions:f.transactions,invocationPorts:f.invocationPorts},
        execution:{deployment:{...deployment,actions:{...deployment.actions,swap}},createInvocationPorts:deps.createInvocationPorts}}]});
    try {
      const reserve = vi.spyOn(ReceiptActivity.prototype,"reserveWalletTransaction");
      const acquire = vi.spyOn(ReceiptActivity.prototype,"acquireWalletSend");
      const record = vi.spyOn(ReceiptActivity.prototype,"recordWalletTransaction");
      const lookup = vi.spyOn(ReceiptActivity.prototype,"inspectWalletTransaction");
      const release = vi.spyOn(ReceiptActivity.prototype,"releaseWalletTransaction");
      const command = {...f.input.request,chainId:productChainId,account:{kind:"active_wallet" as const}};
      const review = await app.exchange.start(command,signal);
      if (review.state!=="ready_for_wallet_review") throw new Error("Expected a ready Robinhood Review.");
      const response = await app.exchange.confirm({review,initiatedBy:"cli"},signal);
      expect(swap.mock.calls.map(([context])=>context.input.request)).toEqual([command,command]);
      expect(response).toMatchObject({kind:"wallet_result",outcome:{status:timing==="timely"?"hash_returned":"delivery_unknown"}});
      settle(hash);
      await app.close();
      expect(reserve).toHaveBeenCalledOnce();
      const owner = reserve.mock.contexts[0];
      const token = reserve.mock.results[0]?.value;
      for (const step of [acquire, record, release]) {
        expect(step).toHaveBeenCalledOnce();
        expect(step.mock.contexts[0]).toBe(owner);
        expect(step.mock.calls[0]?.[0]).toBe(token);
      }
      if (timing === "timely") {
        expect(lookup).toHaveBeenCalledOnce();
        expect(lookup.mock.contexts[0]).toBe(owner);
        expect(lookup.mock.calls[0]?.[0]).toBe(record.mock.results[0]?.value);
      } else {
        expect(lookup).not.toHaveBeenCalled();
      }
      expect(startRequest).toHaveBeenCalledOnce();
      expect(f.database.transactionLedgerStore().read(f.reference.account,f.hash)?.origin.kind).toBe("wallet");
    } finally {settle(hash);await app.close();await f.close();}
  });
});
