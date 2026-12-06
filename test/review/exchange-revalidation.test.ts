import {describe, expect, it, vi} from "vitest";
import {parseHash32, parseHexBytes, parseUnsignedDecimal} from "../../src/core/index.js";
import {keccak256FromHex, keccak256FromUtf8} from "../../src/evm/keccak256.js";
import {ChainOperationError} from "../../src/chain/errors.js";
import {createSigningCodec} from "../../src/chain/evm-standard.js";
import {normalizeRpcTransaction} from "../../src/chain/normalization.js";
import {serializeDynamicFeeRequest} from "../../src/chain/transaction-reads.js";
import {uniswapV4ContractAddresses} from "../../src/protocols/uniswap-v4/client.js";
import {createRobinhoodExchangeDeployment} from "../../src/protocols/uniswap-v4/robinhood-execution.js";
import {ReceiptActivity} from "../../src/receipt-activity/application.js";
import {createReviewApplication} from "../../src/review/application.js";
import {exchangeFailureCode} from "../../src/review/errors.js";
import type {ExchangeAction} from "../../src/review/preparation.js";
import {WalletOperationError} from "../../src/wallet/operation-error.js";
import {createReceiptFixture} from "../receipt-activity/fixture.js";
import {transactionAttempt} from "../wallet/transaction-attempt-fixture.js";
import type {FixtureRpcHeader} from "./fixture.js";

const signal = new AbortController().signal;

async function openReview(action: "swap" | "replace_fees", reviewedHeader?: FixtureRpcHeader) {
  const base = await createReceiptFixture();
  const {deps} = base;
  const wire = serializeDynamicFeeRequest(base.original.privateRequest);
  const pending = normalizeRpcTransaction({...wire, hash: base.hash, input: wire.data,
    blockHash: null, blockNumber: null, transactionIndex: null}, base.reference.account.chainId);
  const simulate = vi.fn(base.transactions.simulate);
  const transactions = {...base.transactions, simulate, ...(action === "replace_fees" && {
    nonce: async () => ({confirmed: "1", pending: "2"}),
    readTransaction: async () => ({status: "pending" as const, transaction: pending}),
  })};
  const resolveBlock = vi.fn(deps.reads.resolveBlock);
  const reads = {...deps.reads, resolveBlock};
  const validateBoundAccount = vi.fn(deps.activeWallet.validateBoundAccount);
  // Only the selected network port can observe the numbered lookup in this test.
  // The action gets normal contract reads and returns fresh facts at its supplied block.
  const deployment = createRobinhoodExchangeDeployment({...deps, transactions});
  const actionForCommand = deployment.actions[action]!;
  const returned = vi.fn((_allowance: string, _commitment: string) => {});
  const readBlock = vi.fn((_hash: string) => {});
  const observe: ExchangeAction = async context => {
    const read = await actionForCommand(context);
    return async (chainContext, block, reviewedAtBlock) => {
      readBlock(block.anchor.blockHash);
      const facts = await read(chainContext, block, reviewedAtBlock);
      if ("deployment" in facts.data) throw new Error("Expected Robinhood observation.");
      returned(facts.data.state.erc20Allowance, facts.data.walletRequestCommitment);
      return facts;
    };
  };
  const startRequest = vi.fn(async () => transactionAttempt(deps.clock, Promise.resolve({status: "wallet_rejected"})));
  const app = createReviewApplication({
    clock: deps.clock, activeWallet: {...deps.activeWallet, validateBoundAccount}, signingCodec: createSigningCodec(),
    walletRequests: {startRequest, hasPendingRequest: () => false}, ledger: base.database.transactionLedgerStore(),
    networks: [{codec: base.codec, nativeUnitAuthority: base.nativeUnitAuthority,
      chain: {...deps, reads, transactions, invocationPorts: base.invocationPorts},
      execution: {deployment: {...deployment, actions: {...deployment.actions, [action]: observe}},
        createInvocationPorts: deps.createInvocationPorts}}],
  });

  async function close() { await app.close(); await base.close(); }
  try {
    if (reviewedHeader) base.setHead(reviewedHeader);
    const command = action === "swap" ? base.input.request : {kind: action, account: base.input.request.account,
      transactionHash: base.hash, fees: {maxFeePerGas: parseUnsignedDecimal("11"), maxPriorityFeePerGas: parseUnsignedDecimal("2")}};
    const review = await app.exchange.start(command, signal);
    if (review.state !== "ready_for_wallet_review") throw new Error("Expected a ready transaction review.");
    const original = review.observation.data;
    expect(returned.mock.calls).toEqual([["10", original.walletRequestCommitment]]);
    base.advanceBlock();
    returned.mockClear();
    readBlock.mockClear();
    resolveBlock.mockClear();
    base.blockRequest.mockClear();
    return {base, original, close, returned, readBlock, resolveBlock, startRequest, transactions, simulate, validateBoundAccount,
      reserve: vi.spyOn(ReceiptActivity.prototype, "reserveWalletTransaction"),
      confirm: () => app.exchange.confirm({review, initiatedBy: "cli"}, signal),
      stored: () => app.exchange.get(original.operationId),
      numberedReads: () => resolveBlock.mock.calls.map(([,selector]) => selector).filter(s => s.kind === "number")};
  } catch (error) { await close(); throw error; }
}

describe("direct exchange confirmation", () => {
  type Parent = "A" | "B" | "C" | "D" | "genesis" | "missing" | "malformed";
  interface HeaderCase {
    name: string;
    outcome: "send" | "source_inconsistent" | "refresh_required";
    earlierParent: Parent;
    latestParent: Parent;
    action?: "swap" | "replace_fees";
    height?: number;
    gap?: number;
    seconds?: number;
    numberedSeconds?: number;
    numberedHash?: "A" | "B";
    latestHash?: "A" | "C" | "D";
    stopAfterNumber?: boolean;
  }
  const headers: HeaderCase[] = [
    {name: "numbered replacement", numberedHash: "B", earlierParent: "D", latestParent: "A", stopAfterNumber: true, outcome: "refresh_required"},
    {name: "numbered replacement names itself as parent", numberedHash: "B", earlierParent: "B", latestParent: "A", stopAfterNumber: true, outcome: "source_inconsistent"},
    {name: "numbered replacement names the stored hash as parent", numberedHash: "B", earlierParent: "A", latestParent: "A", stopAfterNumber: true, outcome: "source_inconsistent"},
    {name: "numbered response changes the stored timestamp", numberedSeconds: 1, earlierParent: "D", latestParent: "A", stopAfterNumber: true, outcome: "source_inconsistent"},
    {name: "same head and parent", gap: 0, latestHash: "A", earlierParent: "D", latestParent: "D", outcome: "send"},
    {name: "same head with different parents", gap: 0, latestHash: "A", earlierParent: "D", latestParent: "B", action: "replace_fees", outcome: "source_inconsistent"},
    {name: "same head with only the numbered parent", gap: 0, latestHash: "A", earlierParent: "D", latestParent: "missing", outcome: "send"},
    {name: "same head with only the latest parent", gap: 0, latestHash: "A", earlierParent: "missing", latestParent: "B", outcome: "send"},
    {name: "same head with a changed timestamp", gap: 0, latestHash: "A", earlierParent: "D", latestParent: "D", seconds: 1, outcome: "source_inconsistent"},
    {name: "different head at the same height", gap: 0, earlierParent: "D", latestParent: "B", seconds: -1, outcome: "refresh_required"},
    {name: "head rolls back to its parent", gap: -1, latestHash: "D", earlierParent: "D", latestParent: "B", outcome: "refresh_required"},
    {name: "lower head repeats the numbered hash", gap: -1, latestHash: "A", earlierParent: "D", latestParent: "B", outcome: "source_inconsistent"},
    {name: "lower head is a parent with a later timestamp", gap: -1, latestHash: "D", earlierParent: "D", latestParent: "B", seconds: 1, outcome: "source_inconsistent"},
    {name: "lower head on another branch has a later timestamp", gap: -1, earlierParent: "D", latestParent: "B", seconds: 1, outcome: "refresh_required"},
    {name: "same genesis hash disagrees on the parent field", height: 0, gap: 0, latestHash: "A", earlierParent: "genesis", latestParent: "B", outcome: "source_inconsistent"},
    {name: "same time, direct child", earlierParent: "D", latestParent: "A", outcome: "send"},
    {name: "earlier parent identifies the latest block", earlierParent: "C", latestParent: "A", outcome: "source_inconsistent"},
    {name: "replacement parent", earlierParent: "D", latestParent: "B", outcome: "refresh_required"},
    {name: "replacement repeats the earlier parent hash", earlierParent: "B", latestParent: "B", outcome: "source_inconsistent"},
    {name: "earlier header names itself as parent", earlierParent: "A", latestParent: "A", stopAfterNumber: true, outcome: "source_inconsistent"},
    {name: "latest header names itself as parent", earlierParent: "D", latestParent: "C", outcome: "source_inconsistent"},
    {name: "earlier, different branch", earlierParent: "D", latestParent: "B", seconds: -1, action: "replace_fees", outcome: "refresh_required"},
    {name: "earlier, self-parented head", earlierParent: "D", latestParent: "C", seconds: -1, outcome: "source_inconsistent"},
    {name: "earlier direct child", earlierParent: "D", latestParent: "A", seconds: -1, outcome: "source_inconsistent"},
    {name: "missing latest parent", earlierParent: "D", latestParent: "missing", outcome: "source_inconsistent"},
    {name: "malformed latest parent", earlierParent: "D", latestParent: "malformed", outcome: "source_inconsistent"},
    {name: "missing earlier parent", earlierParent: "missing", latestParent: "A", action: "replace_fees", outcome: "send"},
    {name: "malformed earlier parent", earlierParent: "malformed", latestParent: "A", outcome: "send"},
    {name: "child of genesis", earlierParent: "genesis", latestParent: "A", height: 0, outcome: "send"},
    {name: "separate heights with an intermediate parent", earlierParent: "D", latestParent: "B", gap: 2, seconds: 1, outcome: "send"},
    {name: "separate heights with reversed times", earlierParent: "D", latestParent: "B", gap: 2, seconds: -1, outcome: "source_inconsistent"},
    {name: "separate heights without a parent", earlierParent: "D", latestParent: "missing", gap: 2, outcome: "send"},
    {name: "latest hash repeated at another height", earlierParent: "D", latestParent: "B", gap: 2, latestHash: "A", outcome: "source_inconsistent"},
    {name: "intermediate parent repeats the reviewed hash", earlierParent: "D", latestParent: "A", gap: 2, outcome: "source_inconsistent"},
  ];
  it.each(headers)("checks the observed headers before a direct decision: $name", async ({
    outcome, earlierParent, latestParent, action = "swap", height = 100, gap = 1, seconds = 0,
    numberedHash = "A", numberedSeconds = 0, latestHash = "C", stopAfterNumber = false,
  }) => {
    const quantity = (n: number) => "0x" + n.toString(16);
    const time = Date.parse("2026-09-08T00:00:00Z") / 1000;
    const A = "0x" + "ab".repeat(32);
    const C = keccak256FromUtf8(JSON.stringify([height + gap, latestParent, seconds]));
    const hash = {A, B: "0x" + "be".repeat(32), C, D: "0x" + "dc".repeat(32), genesis: "0x" + "00".repeat(32), malformed: "0x1234"};
    const parent = (role: Parent) => role === "missing" ? {} : {parentHash: hash[role]};
    const original = {number: quantity(height), hash: A, timestamp: quantity(time)};
    const t = await openReview(action, original);
    try {
      // A numbered response and a later head response may describe the same height differently.
      const numbered = {...original, hash: hash[numberedHash], timestamp: quantity(time + numberedSeconds), ...parent(earlierParent)};
      const read = t.base.blockRequest.getMockImplementation()!;
      let reconciled = false;
      t.base.blockRequest.mockImplementation(async (method, params) => {
        // Keep reconciliation consistent so each case exercises direct revalidation.
        if (method === "eth_getBlockByNumber" && params[0] === "latest" && !reconciled) {
          reconciled = true;
          return original;
        }
        return method === "eth_getBlockByNumber" && params[0] === original.number ? numbered : read(method, params);
      });
      t.base.setHead({number: quantity(height + gap), hash: hash[latestHash], timestamp: quantity(time + seconds), ...parent(latestParent)});
      if (outcome === "send") {
        expect(await t.confirm()).toMatchObject({kind: "wallet_result", outcome: {status: "wallet_rejected"}});
      } else if (outcome === "refresh_required") {
        expect(await t.confirm()).toMatchObject({kind: "review", review: {state: outcome, failure: {error: {code: "state_conflict"}}}});
        expect(t.stored()).toBeNull();
      } else {
        await expect(t.confirm().catch(exchangeFailureCode)).resolves.toBe(outcome);
        expect(t.stored()?.state).toBe("ready_for_wallet_review");
      }
      // The first latest belongs to Receipt reconciliation.
      const wireCalls = t.base.blockRequest.mock.calls.map(([method, params]) => [method, params]);
      const tags = stopAfterNumber ? ["latest", original.number] : ["latest", original.number, "latest"];
      expect(wireCalls).toEqual(tags.flatMap(tag => [
        ["eth_chainId", []], ["eth_getBlockByNumber", [tag, false]],
      ]));
      expect(t.readBlock.mock.calls).toEqual(outcome === "send" ? [[hash[latestHash]]] : []);
      expect(t.reserve).toHaveBeenCalledTimes(outcome === "send" ? 1 : 0);
      expect(t.startRequest).toHaveBeenCalledTimes(outcome === "send" ? 1 : 0);
    } finally { await t.close(); }
  });

  for (const action of ["swap", "replace_fees"] as const) {
    it.each([
      {allowance: 10, walletFails: false, outcome: "wallet_rejected"},
      {allowance: 10, walletFails: true, outcome: "runtime_state_unavailable"},
      {allowance: 11, walletFails: true, outcome: "refresh_required"},
    ])(`${action}: allowance $allowance, post-simulation wallet failure $walletFails`, async ({allowance, walletFails, outcome}) => {
      const t = await openReview(action);
      try {
        const call = t.base.readsCall.getMockImplementation()!;
        t.base.readsCall.mockImplementation((...args) => args[2].data.startsWith("0xdd62ed3e")
          ? Promise.resolve({status: "observed", value: parseHexBytes("0x" + allowance.toString(16).padStart(64,"0"))})
          : call(...args));
        const failRead = vi.fn(async () => { throw new WalletOperationError("runtime_state_unavailable"); });
        if (walletFails) t.simulate.mockImplementationOnce(async (...args) => {
          const result = await t.base.transactions.simulate(...args);
          t.validateBoundAccount.mockImplementation(failRead);
          return result;
        });

        if (outcome === "runtime_state_unavailable") {
          await expect(t.confirm().catch(exchangeFailureCode)).resolves.toBe("runtime_state_unavailable");
          expect(t.stored()?.state).toBe("ready_for_wallet_review");
        } else if (outcome === "refresh_required") {
          expect(await t.confirm()).toMatchObject({kind: "review", review: {state: outcome, failure: {error: {code: "state_conflict"}}}});
          expect(t.stored()).toBeNull();
        } else {
          expect(await t.confirm()).toMatchObject({kind: "wallet_result", outcome: {status: "wallet_rejected"}});
        }
        // A reader must return the fresh facts even when Review will decline them.
        expect(t.returned.mock.calls).toEqual([[String(allowance), t.original.walletRequestCommitment]]);
        expect(t.numberedReads()).toEqual([{kind: "number", blockNumber: t.original.block.blockNumber}]);
        expect(failRead).toHaveBeenCalledTimes(outcome === "runtime_state_unavailable" ? 1 : 0);
        expect(t.reserve).toHaveBeenCalledTimes(outcome === "wallet_rejected" ? 1 : 0);
        expect(t.startRequest).toHaveBeenCalledTimes(outcome === "wallet_rejected" ? 1 : 0);
      } finally { await t.close(); }
    });
  }

  it.each([
    {currentNonce: "1", expected: "wallet_rejected", handoffs: 1},
    {currentNonce: "2", expected: "refresh_required", handoffs: 0},
  ])("revalidates an ordinary swap reviewed at nonce 1 when confirmed and pending are both $currentNonce", async ({currentNonce, expected, handoffs}) => {
    const t = await openReview("swap");
    try {
      const reviewedRequest = t.simulate.mock.lastCall?.[2];
      expect(reviewedRequest?.nonce).toBe("1");
      t.simulate.mockClear();
      vi.spyOn(t.transactions, "nonce").mockResolvedValue({confirmed: currentNonce, pending: currentNonce});
      const result = await t.confirm();
      const requests = t.simulate.mock.calls.map(([, , request]) => request);
      expect(requests).toEqual([{...reviewedRequest, nonce: currentNonce}]);
      if (expected === "refresh_required") {
        expect(result).toMatchObject({kind: "review", review: {state: expected, failure: {error: {code: "state_conflict"}}}});
        expect(t.stored()).toBeNull();
      } else {
        expect(result).toMatchObject({kind: "wallet_result", outcome: {status: expected}});
      }
      expect(t.reserve).toHaveBeenCalledTimes(handoffs);
      expect(t.startRequest).toHaveBeenCalledTimes(handoffs);
    } finally { await t.close(); }
  });

  it.each(["number", "latest"] as const)("keeps an unowned %s block handle a local error", async selectorKind => {
    const t = await openReview("swap");
    try {
      t.base.setHead(t.base.block);
      const resolve = t.resolveBlock.getMockImplementation()!;
      let revalidating = false;
      t.resolveBlock.mockImplementation(async (context, selector) => {
        const block = await resolve(context, selector);
        if (selector.kind === "number") revalidating = true;
        return revalidating && selector.kind === selectorKind ? {anchor: block.anchor} : block;
      });
      await expect(t.confirm().catch(exchangeFailureCode)).resolves.toBe("internal_error");
      expect(t.stored()?.state).toBe("ready_for_wallet_review");
      expect(t.readBlock).not.toHaveBeenCalled();
      expect(t.reserve).not.toHaveBeenCalled();
      expect(t.startRequest).not.toHaveBeenCalled();
    } finally { await t.close(); }
  });

  it("preserves the Review if the numbered block lookup fails", async () => {
    const t = await openReview("swap");
    try {
      const read = t.base.blockRequest.getMockImplementation()!;
      t.base.blockRequest.mockImplementation(async (method, params) => {
        if (method === "eth_getBlockByNumber" && params[0] === "0x64") throw new ChainOperationError("chain_response_unavailable");
        return read(method, params);
      });
      await expect(t.confirm().catch(exchangeFailureCode)).resolves.toBe("chain_response_unavailable");
      expect(t.stored()?.state).toBe("ready_for_wallet_review");
      expect(t.resolveBlock.mock.calls.map(([, selector]) => selector.kind)).toEqual(["latest", "number"]);
      expect(t.returned).not.toHaveBeenCalled();
      expect(t.reserve).not.toHaveBeenCalled();
      expect(t.startRequest).not.toHaveBeenCalled();
    } finally { await t.close(); }
  });

  it.each(["runtime code", "proxy administrator"] as const)("requires the reviewed %s with unchanged amounts and request bytes", async change => {
    const t = await openReview("swap");
    try {
      const inspect = t.base.inspect.getMockImplementation()!;
      t.base.inspect.mockImplementation(async (...args) => {
        const result = await inspect(...args);
        const {analysis} = result;
        if (change === "runtime code" && analysis.target === uniswapV4ContractAddresses.router) {
          const bytecode = parseHexBytes("0x6001");
          const identity = {...analysis.targetRuntimeCode, codeHash: parseHash32(keccak256FromHex(bytecode))};
          return {...result, targetRuntimeCode: {bytecode, identity}, analysis: {...analysis, targetRuntimeCode: identity}};
        }
        if (change === "proxy administrator" && !("replacement" in t.original) &&
            analysis.target === t.original.intent.input.token && analysis.proxy.status === "resolved") {
          return {...result, analysis: {...analysis, proxy: {...analysis.proxy,
            admin: {status: "observed", address: t.base.reference.account.address}}}};
        }
        return result;
      });
      expect(await t.confirm()).toMatchObject({kind:"review", review:{state:"refresh_required", failure:{error:{code:"state_conflict"}}}});
      expect(t.returned.mock.calls).toEqual([["10", t.original.walletRequestCommitment]]);
      expect(t.reserve).not.toHaveBeenCalled();
      expect(t.startRequest).not.toHaveBeenCalled();
    } finally { await t.close(); }
  });

  it("requires the same Permit2 authorization even when the call and ERC-20 allowance still match", async () => {
    const t = await openReview("replace_fees");
    try {
      const call = t.base.readsCall.getMockImplementation()!;
      t.base.readsCall.mockImplementation((...args) => args[2].to === uniswapV4ContractAddresses.permit2
        ? Promise.resolve({status: "observed", value: t.base.codec.encodeParameters(
          [{type:"uint160"}, {type:"uint48"}, {type:"uint48"}], [10n, 2_000_000_000, 1])})
        : call(...args));
      expect(await t.confirm()).toMatchObject({kind:"review", review:{state:"refresh_required", failure:{error:{code:"state_conflict"}}}});
      expect(t.returned.mock.calls).toEqual([["10", t.original.walletRequestCommitment]]);
      expect(t.reserve).not.toHaveBeenCalled();
      expect(t.startRequest).not.toHaveBeenCalled();
    } finally { await t.close(); }
  });
});
