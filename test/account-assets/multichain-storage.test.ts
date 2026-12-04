import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import Database from "better-sqlite3";
import {expect, it, vi} from "vitest";
import {createAccountAssetApplication} from "../../src/account-assets/application.js";
import {createAccountAssetChainReadPort, createAddressTargetResolver, createChainInvocationLifecycle,
  createCurrentBlockReadPort, createErc20CallEncoder, createOfficialAssetChainReadPort, type RpcRequester} from "../../src/chain/index.js";
import {createCanonicalClock, parseCapabilityDataAt, parseUtcTimestamp} from "../../src/core/index.js";
import {parseEvmAddressInput} from "../../src/evm/address-input.js";
import {parseEvmChainId, type EvmAddress, type EvmChainId} from "../../src/evm/identities.js";
import {createRobinhoodOfficialAssetSourceClient} from "../../src/registry/official-assets.js";
import {createOfficialAssetSynchronization} from "../../src/registry/synchronization.js";
import {ProductDatabase} from "../../src/runtime/database.js";
import {runtimePaths} from "../../src/runtime/paths.js";
import {TokenCatalogCoordinator} from "../../src/token-catalog/coordinator.js";
import type {TokenAdditionChainReadPort} from "../../src/token-catalog/ports.js";
import {walletConnectionCapability} from "../../src/wallet/connection-capability.js";
import {activeWalletFixturePort} from "../wallet/account-fixture.js";
import {createInspectionSuccess} from "../token-catalog/harness.js";

// Only the registry data changes between an unselected and a selected list.
const overrides = vi.hoisted(() => ({defaults: undefined as {contractAddress: EvmAddress}[] | undefined}));
vi.mock("../../src/registry/product-assets.js", async importOriginal => {
  const actual = await importOriginal<{ethereumDefaults: readonly {contractAddress: EvmAddress}[]}>();
  return {...actual, get ethereumDefaults() { return overrides.defaults ?? actual.ethereumDefaults; }};
});

const robinhood = parseEvmChainId("eip155:4663");
const ethereum = parseEvmChainId("eip155:1");
const address = parseEvmAddressInput("0x" + "11".repeat(20));
const target = {kind: "address" as const, address};
const custom = parseEvmAddressInput("0x" + "12".repeat(20));
const hidden = parseEvmAddressInput("0x" + "cd".repeat(20));
const first = parseEvmAddressInput("0x" + "ee".repeat(20)); // Default rank precedes the lower custom address.
const usdc = parseEvmAddressInput("0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
const weth = parseEvmAddressInput("0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
const now = parseUtcTimestamp("2026-07-21T00:00:00.000Z");

const networkPorts = async (chainId: EvmChainId, lifecycle: ReturnType<typeof createChainInvocationLifecycle>) => {
  const eth = chainId === ethereum;
  const rpc: RpcRequester = {async request(method, params) {
    if (method === "eth_chainId") return eth ? "0x1" : "0x1237";
    if (method === "eth_getBlockByNumber") return {number: "0x2a", hash: "0x" + (eth ? "11" : "22").repeat(32), timestamp: "0x68000000"};
    if (method === "eth_getBalance") return "0x7";
    if (method === "eth_call" && typeof params[0] === "object" && params[0] !== null && "data" in params[0]) {
      const selector = params[0].data.slice(0, 10);
      const word = (n: bigint) => "0x" + n.toString(16).padStart(64, "0");
      if (eth && params[0].to === usdc) {
        if (selector === "0x70a08231") return word(1234567n);
        if (selector === "0x313ce567") return word(6n);
      }
      if (eth && params[0].to === weth) {
        if (selector === "0x70a08231") return word(2000000000000000001n);
        if (selector === "0x313ce567") return word(18n);
      }
      if (selector === "0x70a08231") return word(eth ? 1230000n : 7000000000000000000n);
      if (selector === "0x313ce567") return word(eth ? 6n : 18n);
      if (selector === "0x01ffc9a7") return word(0n);
      if (selector === "0x06fdde03" || selector === "0x95d89b41") return "0x";
    }
    throw new Error(`Unexpected account RPC: ${method} ${JSON.stringify(params)}`);
  }};
  const scope = {chainId, rpc, lifecycle};
  return {
    addressTargets: createAddressTargetResolver({chainId, activeWallet: activeWalletFixturePort(() => {
      throw new Error("An explicit address cannot read the wallet.");
    })}),
    chainReads: createAccountAssetChainReadPort({...scope, encoder: await createErc20CallEncoder()}),
    currentBlockReads: createCurrentBlockReadPort(scope), officialAssetReads: createOfficialAssetChainReadPort(scope),
  };
};

const openAccounts = async (path: string, enableEthereum = true) => {
  const database = await ProductDatabase.open(path, now);
  database.configuredChainStore().insertConfiguredChainIfAbsent(robinhood);
  if (enableEthereum) database.configuredChainStore().insertConfiguredChainIfAbsent(ethereum);
  const controller = new AbortController();
  const {signal} = controller;
  const lifecycle = createChainInvocationLifecycle(signal);
  const clock = createCanonicalClock(() => now);
  const primary = await networkPorts(robinhood, lifecycle);
  const eth = enableEthereum ? await networkPorts(ethereum, lifecycle) : undefined;
  const officialAssets = createOfficialAssetSynchronization({store: database.officialAssetSnapshotStore(), signal,
    source: createRobinhoodOfficialAssetSourceClient({now: () => new Date(now), fetch: async () =>
      new Response(JSON.stringify({assets: [{id: "0x" + "33".repeat(32), status: "ASSET_STATUS_ACTIVE",
        deployments: [{chainId: 4663, contractAddress: "0x" + "44".repeat(20)}]}]}), {headers: {"content-type": "application/json"}})})});
  const additionChainReads: TokenAdditionChainReadPort = {async inspectAndVerifyOfficial(input) {
    return {officialVerification: null, inspection: await createInspectionSuccess({asset: input.asset,
      block: input.block === null ? {kind: "latest"} : {kind: "number", blockNumber: input.block.blockNumber}})};
  }};
  const token = new TokenCatalogCoordinator({addressTargets: primary.addressTargets, additionChainReads, officialAssets,
    ...(eth && {additionalNetworks: new Map([[ethereum, {addressTargets: eth.addressTargets, additionChainReads}]])}), clock, signal, store: database.tokenCatalogStore()});
  const common = {clock, signal, chainInvocations: lifecycle, selections: database.accountTokenSelectionStore(), officialAssets};
  const rhAssets = createAccountAssetApplication({...common, ...primary});
  const ethAssets = eth && createAccountAssetApplication({...common, ...eth});
  const sql = new Database(path, {readonly: true});
  const rows = () => sql.prepare("SELECT chain_id, token_address, included, revision FROM account_token_selection WHERE account_address = ? ORDER BY chain_id, token_address").all(address);
  const state = () => sql.prepare("SELECT defaults_initialized, revision FROM account_token_selection_state WHERE chain_id = ? AND account_address = ?").get(ethereum, address);
  return {database, token, rhAssets, ethAssets, sql, rows, state, async close() {
    controller.abort();
    try { await Promise.all([rhAssets.close(), ethAssets?.close(), token.close(), officialAssets.close(), lifecycle.close()]); }
    finally { sql.close(); database.close(); }
  }};
};

it("retains per-chain token choices and initializes only missing Ethereum defaults across reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "littlejohn-account-chains-"));
  const path = runtimePaths(directory).database;
  let session: Awaited<ReturnType<typeof openAccounts>> | undefined;
  try {
    overrides.defaults = [];
    session = await openAccounts(path);
    const {database, token} = session;
    const connectionId = "wallet-session:" + Buffer.alloc(32, 2).toString("base64url");
    database.walletStore().replace("0", parseCapabilityDataAt(walletConnectionCapability, {
      status: "connected", connectionId, namespaces: [{key: "eip155", accounts: [ethereum, robinhood].map(id => `${id}:${address}`),
        methods: ["eth_sendTransaction"], events: []}], expiresAt: "2026-07-22T00:00:00.000Z",
    }, now), null, null, now, [], [connectionId]);
    const add = async (id: EvmChainId, contract: EvmAddress) => {
      const asset = {kind: "erc20" as const, chainId: id, address: contract};
      const {review} = await token.review({kind: "add", account: target, asset});
      return (await token.decide({review, initiatedBy: "cli"})).result.selection.selection;
    };
    await add(robinhood, first);
    await add(ethereum, custom);
    const selected = await add(ethereum, hidden);
    const removal = await token.review({kind: "remove", account: target, asset: selected.asset, expectedRevision: selected.revision});
    await token.decide({review: removal.review, initiatedBy: "cli"});

    const ethPage = {chainId: ethereum, account: target, limit: 1};
    const emptyCatalogPage = await session.ethAssets!.list(ethPage);
    expect(emptyCatalogPage).toMatchObject({assets: [{selection: {asset: {chainId: ethereum, address: custom}}}], nextCursor: null});
    expect(session.state()).toMatchObject({defaults_initialized: 0});
    const before = session.rows();
    expect(before).toEqual([
      {chain_id: ethereum, token_address: custom, included: 1, revision: expect.any(String)},
      {chain_id: ethereum, token_address: hidden, included: 0, revision: expect.any(String)},
      {chain_id: robinhood, token_address: first, included: 1, revision: expect.any(String)},
    ]);
    // Registry entries are fixed for a running product. Adopt the synthetic list on reopen.
    await session.close();
    session = undefined;
    overrides.defaults!.push({contractAddress: hidden}, {contractAddress: first});
    session = await openAccounts(path);
    const page = await session.ethAssets!.list(ethPage);
    if ("ok" in page || !page.nextCursor) throw new Error("Ethereum defaults did not produce a continuation: " + JSON.stringify(page));
    expect(page.assets).toMatchObject([{selection: {asset: {chainId: ethereum, address: first}}, amount: {raw: "1230000", decimals: "6", formattedRaw: "1.23"}}]);
    expect(page.nextCursor).toMatchObject({account: {chainId: ethereum, address}, group: "default", rank: 1, address: first});
    const added = {chain_id: ethereum, token_address: first, included: 1, revision: expect.any(String)};
    expect(session.rows()).toEqual([before[0], before[1], added, before[2]]);
    const committed = session.state();
    expect(committed).toMatchObject({defaults_initialized: 1, revision: page.viewRevision.selectionSetRevision});
    const savedRows = session.rows();
    await session.close();
    session = undefined;
    session = await openAccounts(path);
    expect(await session.ethAssets!.list({...ethPage, cursor: page.nextCursor})).toMatchObject({
      assets: [{selection: {asset: {chainId: ethereum, address: custom}}}], nextCursor: null});
    expect(await session.ethAssets!.list(ethPage)).toMatchObject({assets: page.assets, nextCursor: page.nextCursor});
    expect(await session.rhAssets.list({account: target})).toMatchObject({
      assets: [{selection: {asset: {chainId: robinhood, address: first}}, amount: {raw: "7000000000000000000", decimals: "18", formattedRaw: "7"}}]});
    expect(session.state()).toEqual(committed);
    expect(session.rows()).toEqual(savedRows);
  } finally {
    overrides.defaults = undefined;
    try { await session?.close(); } finally { await rm(directory, {recursive: true, force: true}); }
  }
});

it("refuses a pending Ethereum visibility change after disablement and keeps its completed operations readable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "littlejohn-disabled-selection-"));
  const path = runtimePaths(directory).database;
  let session: Awaited<ReturnType<typeof openAccounts>> | undefined;
  try {
    session = await openAccounts(path);
    const addInput = {kind: "add" as const, account: target, asset: {kind: "erc20" as const, chainId: ethereum, address: custom}};
    const {review: rhReview} = await session.token.review({...addInput, asset: {...addInput.asset, chainId: robinhood}});
    await session.token.decide({review: rhReview, initiatedBy: "cli"});
    const {review} = await session.token.review(addInput);
    const originalAction = {review, initiatedBy: "cli" as const};
    const completed = await session.token.decide(originalAction);
    const {review: pending} = await session.token.review({kind: "remove", account: target, asset: addInput.asset,
      expectedRevision: completed.result.selection.selection.revision});
    const before = session.rows();
    const stateBefore = session.state();
    expect(before).toHaveLength(2);
    expect(before).toContainEqual({chain_id: ethereum, token_address: custom, included: 1, revision: pending.precondition.previousSelection!.revision});
    await session.close();
    session = undefined;
    session = await openAccounts(path, false);
    const saved = session.token.getReviewSource(pending.operationId).result.review;
    expect(saved).toEqual(pending);
    await expect(session.token.decide({review: saved, initiatedBy: "cli"})).rejects.toMatchObject({failure: {error: {code: "invalid_input"}}});
    expect(session.token.getOperation(completed.operationId)).toEqual(completed);
    expect(await session.token.decide(originalAction)).toEqual(completed);
    expect(session.rows()).toEqual(before);
    expect(session.state()).toEqual(stateBefore);
    expect(session.sql.prepare("SELECT count(*) AS count FROM token_selection_operation WHERE operation_id = ?").get(pending.operationId))
      .toEqual({count: 0});
  } finally {
    try { await session?.close(); } finally { await rm(directory, {recursive: true, force: true}); }
  }
});

it("uses the registered Ethereum defaults and preserves the retained account's hidden WETH", async () => {
  const directory = await mkdtemp(join(tmpdir(), "littlejohn-market-account-"));
  const path = runtimePaths(directory).database;
  let session = await openAccounts(path);
  const asset = {kind: "erc20" as const, chainId: ethereum, address: weth};
  const query = {chainId: ethereum, account: target, limit: 5};
  try {
    const addition = await session.token.review({kind: "add", account: target, asset});
    const selected = await session.token.decide({review: addition.review, initiatedBy: "cli"});
    const removal = await session.token.review({kind: "remove", account: target, asset, expectedRevision: selected.result.selection.selection.revision});
    await session.token.decide({review: removal.review, initiatedBy: "cli"});
    await session.close();
    session = await openAccounts(path);
    expect(await session.ethAssets!.list(query)).toMatchObject({assets: [
      {selection: {asset: {chainId: ethereum, address: usdc}}, amount: {raw: "1234567", decimals: "6", formattedRaw: "1.234567"}},
    ]});
    expect(session.rows()).toMatchObject([{token_address: usdc, included: 1}, {token_address: weth, included: 0}]);
    const visible = await session.token.review({kind: "add", account: target, asset});
    await session.token.decide({review: visible.review, initiatedBy: "cli"});
    expect(await session.ethAssets!.list(query)).toMatchObject({assets: [
      {selection: {asset: {address: usdc}}},
      {selection: {asset}, amount: {raw: "2000000000000000001", decimals: "18", formattedRaw: "2.000000000000000001"}},
    ]});
  } finally {
    try { await session.close(); } finally { await rm(directory, {recursive: true, force: true}); }
  }
});
