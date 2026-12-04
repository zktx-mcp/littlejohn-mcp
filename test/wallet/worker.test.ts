import {createFixtureCoordinator} from "../review/fixture.js";
import Database from "better-sqlite3";
import {ExchangeCoordinator} from "../../src/review/coordinator.js";
import {createRequestReviewMaterialStore} from "../../src/runtime/request-review-material.js";
import {parseUtcTimestamp} from "../../src/core/index.js";
import type {WalletRequestPort, WalletRequestResponse} from "../../src/wallet/request-contract.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fork, type ChildProcess } from "node:child_process";
import { mkdtemp, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once, EventEmitter } from "node:events";
import type { Duplex } from "node:stream";





import type { WalletOwnerBootstrapPort } from "../../src/runtime/application-context.js";


import {createReceiptFixture, reserveFixtureSend} from "../receipt-activity/fixture.js";
import {observeExchangeResponse} from "../../src/review/response.js";
import { walletRequestInputSchema } from "../../src/wallet/request-contract.js";
import { admitSigningPayload } from "../../src/review/signing-payload.js";
import { hashSigningPayload } from "../../src/review/signing-hash.js";
import { createSigningCodec } from "../../src/chain/evm-standard.js";
import { encodeWalletWorkerMessage, decodeWalletWorkerMessage, workerCommandSchema, workerMessageSchema } from "../../src/wallet/worker-contract.js";
import { createWorkerRelay } from "./worker-relay.js";

// Physical and package checks consume one compiled module graph, including
// opaque configuration and source-key provenance. A source .ts parent would
// resolve the executable under src instead of the distributed dist directory.
const packageRoot = process.env["LITTLEJOHN_MCP_TEST_PACKAGE_ROOT"];
const distRoot = packageRoot === undefined ? new URL("../../dist/", import.meta.url) : new URL("dist/", pathToFileURL(packageRoot + "/"));
const { createCanonicalClock, createCapabilityInvocationAuthority, ObservationAuthorityRegistry, CapabilityRegistry, CapabilityBindingRegistry } = await import(new URL("core/index.js", distRoot).href) as typeof import("../../src/core/index.js");
const { loadOrCreateControlCredential } = await import(new URL("runtime/control-credential.js", distRoot).href) as typeof import("../../src/runtime/control-credential.js");
const { createWalletSourceAuthority, exportWalletSourceKey } = await import(new URL("runtime/source-identity.js", distRoot).href) as typeof import("../../src/runtime/source-identity.js");
const { parseProfileId } = await import(new URL("runtime/runtime-identity.js", distRoot).href) as typeof import("../../src/runtime/runtime-identity.js");
const { readRuntimeConfiguration } = await import(new URL("runtime/configuration.js", distRoot).href) as typeof import("../../src/runtime/configuration.js");
const { WalletSdkWorkerClient } = await import(new URL("wallet/worker-client.js", distRoot).href) as typeof import("../../src/wallet/worker-client.js");
const { openWalletConnectStorage } = await import(new URL("wallet/walletconnect-storage.js", distRoot).href) as typeof import("../../src/wallet/walletconnect-storage.js");
const { ProductDatabase } = await import(new URL("runtime/database.js", distRoot).href) as typeof import("../../src/runtime/database.js");
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const bootstrap = async (readTime = () => new Date().toISOString()) => {
  const directory = await mkdtemp(join(tmpdir(), "littlejohn-worker-"));
  await chmod(directory, 0o700);
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const credential = await loadOrCreateControlCredential(directory, join(directory, "control-credential"));
  const store = join(directory, "wallet");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(store, { mode: 0o700 }));
  const clock = createCanonicalClock(readTime);
  const configuration = readRuntimeConfiguration({});
  const sourceAuthority = createWalletSourceAuthority({ credential, profileId: parseProfileId(Buffer.alloc(16, 1).toString("base64url")), clock });
  const database = await ProductDatabase.open(join(directory, "product.sqlite3"), clock.now());
  cleanup.push(async () => database.close());
  const wallet = { projection: database.walletStore(), operations: database.walletOperationStore(), configuration: configuration.wallet, privateStoreDirectory: { ensureDirectory: async () => store }, sourceAuthority,
    capabilityAuthority: { clock, invocationAuthority: createCapabilityInvocationAuthority(clock, configuration.chain.chainId), createInvocationPorts: () => ({ observations: new ObservationAuthorityRegistry(clock, [sourceAuthority.sdkStoreAuthority]) }) },
  } as WalletOwnerBootstrapPort;
  return { wallet, store, database, credential, configuration, productPath: join(directory, "product.sqlite3") };
};
const ready = (client: InstanceType<typeof WalletSdkWorkerClient>): Promise<void> => new Promise((resolve) => {
  let settled = false;
  const activation = client.activate(() => {
    if (settled) return;
    expect(activation.getAvailability()).toBe("available");
    settled = true;
    resolve();
  });
  expect(activation.getAvailability()).toBe("acquiring");
  activation.releaseEvents();
});
const signingInput = (sourceId: string, kind: "personal" | "typed_data" = "personal") => {
  const payload = admitSigningPayload(kind === "personal" ? { kind, encoding: "utf8", value: "hello" } : {
    kind, types: { EIP712Domain: [{ name: "chainId", type: "uint256" }], Message: [{ name: "value", type: "string" }] }, primaryType: "Message", domain: { chainId: "4663" }, message: { value: "hello" },
  });
  return walletRequestInputSchema.parse({ kind: "signing", payload, context: { operationId: Buffer.alloc(32, 5).toString("base64url"), account: { chainId: "eip155:4663", address: "0x1111111111111111111111111111111111111111" }, method: kind === "personal" ? "personal_sign" : "eth_signTypedData_v4", messageHash: hashSigningPayload(createSigningCodec(), payload) }, sessionSourceId: sourceId, sendExpiresAt: new Date(Date.now() + 5000).toISOString() });
};

class RequestWorkerDriver extends EventEmitter {
  constructor(private readonly replyToBootstrap = true) { super(); }
  kills = 0;
  generation = "";
  requestId = 0;
  requestCount = 0;
  send(input: string, callback: (error: Error | null) => void): void {
    const message = decodeWalletWorkerMessage(workerCommandSchema, input);
    this.generation = message.generation;
    if (message.kind === "request") { this.requestId = message.id; this.requestCount++; }
    callback(null);
    if (this.replyToBootstrap && message.kind === "bootstrap") this.emit("message", encodeWalletWorkerMessage(workerMessageSchema, { version: "1", generation: this.generation, kind: "ready", id: message.id }));
  }
  frame(kind: "response" | "settlement", outcome: WalletRequestResponse) {
    this.emit("message", encodeWalletWorkerMessage(workerMessageSchema, {version:"1", generation:this.generation, id:this.requestId, kind, outcome}));
  }
  kill(): boolean { this.kills += 1; return false; }
}

type ReceiptFixture = Awaited<ReturnType<typeof createReceiptFixture>>;
const instant = (seconds: number) => parseUtcTimestamp("2026-09-08T00:00:" + String(seconds).padStart(2,"0") + ".000Z");

function exchangeFor(base: ReceiptFixture, client: WalletRequestPort) {
  return createFixtureCoordinator({preparation:{...base.deps,transactions:base.transactions},
    materials:createRequestReviewMaterialStore(base.deps.clock),wallet:client,receipts:base.activity});
}
async function confirmedSwap(base: ReceiptFixture, exchange: ExchangeCoordinator) {
  if (!("stockTokenAddress" in base.input.request)) throw new Error("Expected Robinhood swap.");
  const signal = new AbortController().signal;
  const review = await exchange.start({...base.input.request,deadline:instant(30)},signal);
  if (review.state !== "ready_for_wallet_review") throw new Error(JSON.stringify(review));
  const prepared = await exchange.prepareConfirm({review,initiatedBy:"cli"},signal);
  return {review, prepared};
}
async function controlledSwap() {
  const base = await createReceiptFixture();
  cleanup.push(() => base.close());
  const {wallet} = await bootstrap(() => base.deps.clock.now());
  const driver = new RequestWorkerDriver();
  const client = new WalletSdkWorkerClient(wallet,new AbortController().signal,{spawn:()=>driver as unknown as ChildProcess});
  await ready(client);
  const exchange = exchangeFor(base,client);
  cleanup.push(async () => {driver.emit("close"); await client.contain(); await exchange.close();});
  const {review, prepared} = await confirmedSwap(base,exchange);
  const result = prepared.execute();
  await vi.waitFor(() => expect(driver.requestCount).toBe(1));
  const hash = {status:"hash_returned" as const,transactionHash:base.hash};
  const unknown = {status:"delivery_unknown" as const,reason:"sdk_error" as const};
  return {base,client,driver,exchange,review,result,hash,unknown};
}

function ledgerState(path: string) {
  const db = new Database(path,{readonly:true,fileMustExist:true});
  try {
    return {holds:db.prepare("SELECT chain_id,account_address,generation FROM account_send_hold").all(),
      revisions:db.prepare("SELECT revision FROM transaction_ledger_revision").all(),
      records:db.prepare("SELECT record_json FROM transaction_ledger").all()};
  } finally {db.close();}
}

describe("compiled Wallet SDK ownership", () => {
  it.each(["full", "confirmed_partial", "unconfirmed_partial", "sdk_failure", "acquisition_deadline", "runtime_stop"] as const)(
    "reopens the SQL predecessor through the production acquiring factory and admits %s", async (outcome) => {
      const {wallet: originalWallet, database: previousDatabase, credential, configuration, productPath} = await bootstrap();
      const contracts = await import(new URL("wallet/contracts.js", distRoot).href) as typeof import("../../src/wallet/contracts.js");
      const {createWalletOwnerApplicationFactory} = await import(new URL("wallet/application.js", distRoot).href) as typeof import("../../src/wallet/application.js");
      const {createResourceOwnershipScope} = await import(new URL("runtime/resource-ownership.js", distRoot).href) as typeof import("../../src/runtime/resource-ownership.js");
      const {createRuntimeRouteRegistry} = await import(new URL("runtime/http-routing.js", distRoot).href) as typeof import("../../src/runtime/http-routing.js");
      const {createControlCredentialVerifier} = await import(new URL("runtime/control-credential.js", distRoot).href) as typeof import("../../src/runtime/control-credential.js");
      const {createInitialRuntimeSupportManifest} = await import(new URL("runtime/support-manifest.js", distRoot).href) as typeof import("../../src/runtime/support-manifest.js");
      previousDatabase.configuredChainStore().insertConfiguredChainIfAbsent(configuration.chain.chainId);
      const initial = previousDatabase.walletStore().read();
      const clean = previousDatabase.walletStore().replace(initial.revision, {status: "disconnected", reason: "no_session"}, null, null,
        originalWallet.capabilityAuthority.clock.now(), [], null);
      const operationId = Buffer.alloc(32, 71).toString("base64url");
      const createdAt = Date.now() - 360_000;
      const reviewInput = {contractVersion: "1" as const, domain: "wallet" as const, kind: "connect" as const, operationId,
        createdAt: new Date(createdAt).toISOString(), actionExpiresAt: new Date(createdAt + 300_000).toISOString(),
        target: {chainId: "eip155:4663"}, decision: {requiredMethods: ["eth_sendTransaction"], optionalMethods: ["personal_sign", "eth_signTypedData_v4"],
          requiredEvents: ["accountsChanged", "chainChanged"]}, precondition: {connectionRevision: clean.revision, connection: clean.connection},
        fixedEvidence: {sessionSourceIds: []}};
      const review = contracts.parseWalletReview({...reviewInput, reviewDigest: contracts.walletReviewDigest(reviewInput)});
      const state = outcome === "unconfirmed_partial" ? "awaiting_wallet_approval" : "validating_session";
      const predecessor = contracts.parseWalletManagementOperation({contractVersion: "1", domain: "wallet", operationId, kind: "connect",
        initiatedBy: "cli", review, state, terminationTarget: null, result: null, failure: null, peerRefusalCode: null});
      if (predecessor.state !== "validating_session" && predecessor.state !== "awaiting_wallet_approval") throw new Error("An active predecessor is required.");
      previousDatabase.walletOperationStore().create(predecessor);
      previousDatabase.close();
      const database = await ProductDatabase.open(productPath, originalWallet.capabilityAuthority.clock.now());
      cleanup.push(async () => database.close());
      const wallet: WalletOwnerBootstrapPort = {...originalWallet, projection: database.walletStore(), operations: database.walletOperationStore(),
        reviews: database.walletReviewStore()};
      expect(wallet.operations.read(operationId)).toEqual(predecessor);
      const source = wallet.sourceAuthority.createSessionSource("3".repeat(64));
      class Driver extends EventEmitter {
        generation = "";
        readonly commands: string[] = [];
        send(input: string, done: (error: Error | null) => void): void {
          const command = decodeWalletWorkerMessage(workerCommandSchema, input);
          this.generation = command.generation;
          this.commands.push(command.kind);
          done(null);
          if (command.kind === "observe") {
            this.emit("message", encodeWalletWorkerMessage(workerMessageSchema, {version: "1", generation: this.generation,
              kind: "observation_start", id: command.id, proposalCount: 0, sessionCount: 1, revision: "1"}));
            this.emit("message", encodeWalletWorkerMessage(workerMessageSchema, {version: "1", generation: this.generation,
              kind: "observation_session", id: command.id, index: 0, session: {status: "valid", source: {
                sourceId: source.sourceId, candidateId: source.candidateId, topicDigest: source.topicDigest}, expiry: Math.floor(Date.now() / 1000) + 86_400,
                namespaces: {eip155: {accounts: ["eip155:4663:0x1111111111111111111111111111111111111111"], chains: ["eip155:4663"],
                  methods: outcome === "full" ? ["eth_sendTransaction"] : ["personal_sign"], events: ["accountsChanged", "chainChanged"]}}}}));
            this.emit("message", encodeWalletWorkerMessage(workerMessageSchema, {version: "1", generation: this.generation,
              kind: "observed", id: command.id}));
          } else if (command.kind === "contain_pending") {
            this.emit("message", encodeWalletWorkerMessage(workerMessageSchema, {version: "1", generation: this.generation,
              kind: "acknowledged", id: command.id}));
          } else if (command.kind === "shutdown") queueMicrotask(() => this.emit("close"));
        }
        kill(): boolean {return false;}
        ready(): void {this.emit("message", encodeWalletWorkerMessage(workerMessageSchema,
          {version: "1", generation: this.generation, kind: "ready", id: 1}));}
        fail(): void {this.emit("message", encodeWalletWorkerMessage(workerMessageSchema,
          {version: "1", generation: this.generation, kind: "failure", id: 1, code: "sdk"}));}
      }
      const driver = new Driver();
      const runtime = new AbortController();
      if (outcome === "acquisition_deadline") vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
      const application = await createWalletOwnerApplicationFactory((suppliedWallet, signal) =>
        new WalletSdkWorkerClient(suppliedWallet, signal, {spawn: () => driver as unknown as ChildProcess}))({
        wallet, signal: runtime.signal, startupResources: createResourceOwnershipScope().resources,
        routes: createRuntimeRouteRegistry({controlVerifier: createControlCredentialVerifier(credential)}),
        supportManifest: createInitialRuntimeSupportManifest(configuration.chain)});
      cleanup.push(async () => {await application.shutdown();});
      try {
        expect(driver.commands).toEqual(["bootstrap"]);
        expect(await application.walletOperations.get(operationId)).toEqual(predecessor);
        expect((await application.activeWallet.capture()).connection.status).toBe("unknown");
        expect(wallet.operations.read(operationId)).toEqual(predecessor);
        if (outcome === "runtime_stop") {
          runtime.abort();
          await Promise.resolve();
          await Promise.resolve();
          expect(wallet.operations.read(operationId)).toEqual(predecessor);
          await application.shutdown();
          expect(wallet.operations.read(operationId)).toEqual(predecessor);
        } else {
          if (outcome === "sdk_failure") driver.fail();
          else if (outcome === "acquisition_deadline") await vi.advanceTimersByTimeAsync(300_000);
          else driver.ready();
          const terminal = await application.walletOperations.get(operationId);
          expect(terminal).toMatchObject(outcome === "full" ? {state: "completed", result: {kind: "connected", connectionId: source.sourceId}} :
            {state: "failed", failure: {error: {code: outcome === "confirmed_partial" ? "wallet_session_unusable" : "runtime_state_unavailable"}}});
          expect(wallet.projection.read()).toMatchObject({productRecovery: null,
            cleanupRecovery: outcome === "unconfirmed_partial" || outcome === "sdk_failure" || outcome === "acquisition_deadline" ? {kind: "management", operationId} : null});
          if (outcome === "sdk_failure" || outcome === "acquisition_deadline") {
            driver.ready();
            expect(await application.walletOperations.get(operationId)).toEqual(terminal);
          }
          if (outcome === "confirmed_partial") {
            expect((await application.activeWallet.resolveAccount({chainId: configuration.chain.chainId, requiredMethods: ["personal_sign"]})).account.address)
              .toBe("0x1111111111111111111111111111111111111111");
          }
        }
        expect(driver.commands.filter((kind) => ["connect", "disconnect", "cancel", "request"].includes(kind))).toEqual([]);
      } finally {
        await application.shutdown();
        if (outcome === "acquisition_deadline") vi.useRealTimers();
      }
    },
  );

  it("initializes the pinned SDK offline, retains its exclusive store until actual close, and admits a successor", async () => {
    const relay = await createWorkerRelay(new URL("../package.json", distRoot)); cleanup.push(relay.close);
    const { wallet, store } = await bootstrap();
    let child!: ChildProcess;
    const client = new WalletSdkWorkerClient(wallet, new AbortController().signal, { relayUrl: relay.url,
      spawn: (entry) => (child = fork(fileURLToPath(entry), [], { stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: ["--import", fileURLToPath(new URL("./worker-egress.mjs", import.meta.url))], env: { LITTLEJOHN_MCP_TEST_RELAY_PORT: String(relay.port) } })) });
    cleanup.push(() => client.contain());
    const starting = ready(client);
    await expect(client.observe()).rejects.toMatchObject({ code: "observation" });
    await starting;
    expect((await client.observe()).sessions).toEqual([]);
    await expect(openWalletConnectStorage(store)).rejects.toThrow("unavailable");
    const attempt = await client.startConnection();
    expect(attempt.qr.size).toBeGreaterThanOrEqual(21);
    expect(relay.methods).toContain("wc_proposeSession");
    await client.contain();
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    const successor = await openWalletConnectStorage(store); successor.close();
  }, 30_000);

  it("holds one SDK request lane across local waiting and IPC, then releases only on original settlement or actual child close", async () => {
    const { wallet } = await bootstrap();
    let child!: ChildProcess;
    const client = new WalletSdkWorkerClient(wallet, new AbortController().signal, {
      spawn: () => (child = fork(fileURLToPath(new URL("./worker-request-entry.mjs", import.meta.url)), [], { stdio: ["ignore", "ignore", "ignore", "ipc", "pipe"], execArgv: [], env: { NODE_ENV: "test" } })) });
    cleanup.push(() => client.contain());
    await ready(client);
    const source = (await client.observe()).sessions[0]!.source;
    expect(source.sourceId).toBe(wallet.sourceAuthority.createSessionSource("3".repeat(64)).sourceId);
    const control = child.stdio[4] as Duplex;
    const requested = once(control, "data");
    const attempt = await client.startRequest(signingInput(source.sourceId));
    const [chunk] = await requested;
    const message = JSON.parse(String(chunk).trim());
    expect(message.input.request).toEqual({ method: "personal_sign", params: ["0x68656c6c6f", "0x1111111111111111111111111111111111111111"] });
    expect(client.hasPendingRequest()).toBe(true);
    await expect(client.startRequest(signingInput(source.sourceId, "typed_data"))).rejects.toMatchObject({ code: "local_admission" });
    control.write(JSON.stringify({ kind: "reject", code: 4001 }) + "\n");
    expect(await attempt.settlement).toEqual({ status: "wallet_rejected" });
    expect(attempt.originalOutcomes()).toEqual({response:"wallet_rejected",settlement:"wallet_rejected"});
    expect(client.hasPendingRequest()).toBe(false);
    const second = await client.startRequest(signingInput(source.sourceId, "typed_data"));
    await client.contain();
    expect(await second.settlement).toEqual({ status: "delivery_unknown", reason: "shutdown" });
    expect(second.originalOutcomes().settlement).toBeNull();
    expect(client.hasPendingRequest()).toBe(false);
  }, 15_000);
  it("releases a real partially acquired SDK only after actual worker close", async () => {
    const relay = await createWorkerRelay(new URL("../package.json", distRoot)); cleanup.push(relay.close);
    const { wallet, store, database, credential, configuration } = await bootstrap();
    let child!: ChildProcess;
    let initialized!: Promise<unknown[]>;
    const client = new WalletSdkWorkerClient(wallet, new AbortController().signal, { relayUrl: relay.url,
      spawn: (entry) => {
        child = fork(fileURLToPath(entry), [], { stdio: ["ignore", "ignore", "ignore", "ipc", "pipe"], execArgv: ["--import", fileURLToPath(new URL("./worker-egress.mjs", import.meta.url)), "--import", fileURLToPath(new URL("./worker-partial-init.mjs", import.meta.url))], env: { LITTLEJOHN_MCP_TEST_RELAY_PORT: String(relay.port) } });
        initialized = once(child.stdio[4] as Duplex, "data");
        return child;
      } });
    cleanup.push(() => client.contain());
    const spawned = new Promise<void>((resolve) => {
      const create = wallet.privateStoreDirectory.ensureDirectory;
      wallet.privateStoreDirectory.ensureDirectory = async () => { const path = await create(); queueMicrotask(() => resolve()); return path; };
    });
    await spawned;
    const { createWalletOwnerApplicationFactory } = await import(new URL("wallet/application.js", distRoot).href) as typeof import("../../src/wallet/application.js");
    const { createResourceOwnershipScope } = await import(new URL("runtime/resource-ownership.js", distRoot).href) as typeof import("../../src/runtime/resource-ownership.js");
    const { createRuntimeRouteRegistry } = await import(new URL("runtime/http-routing.js", distRoot).href) as typeof import("../../src/runtime/http-routing.js");
    const { createControlCredentialVerifier } = await import(new URL("runtime/control-credential.js", distRoot).href) as typeof import("../../src/runtime/control-credential.js");
    const { createInitialRuntimeSupportManifest } = await import(new URL("runtime/support-manifest.js", distRoot).href) as typeof import("../../src/runtime/support-manifest.js");
    const application = await createWalletOwnerApplicationFactory(() => client)({ wallet, signal: new AbortController().signal, routes: createRuntimeRouteRegistry({ controlVerifier: createControlCredentialVerifier(credential) }), startupResources: createResourceOwnershipScope().resources, supportManifest: createInitialRuntimeSupportManifest(configuration.chain) });
    const { createAddressTargetResolver } = await import(new URL("chain/address-target.js", distRoot).href) as typeof import("../../src/chain/address-target.js");
    const { createTokenCatalogApplication } = await import(new URL("token-catalog/application.js", distRoot).href) as typeof import("../../src/token-catalog/application.js");
    const addressTargets = createAddressTargetResolver({ chainId: configuration.chain.chainId, activeWallet: application.activeWallet });
    const unexpected = async (): Promise<never> => { throw new Error("This read does not authorize a Token decision."); };
    const queries = createTokenCatalogApplication({ dependencies: { addressTargets, store: database.tokenCatalogReadStore() }, operations: { prepareReview: async (): Promise<never> => {throw new Error("not used");}, getReviewSource: (): never => {throw new Error("not used");}, discardPreparedReview() {}, review: unexpected, decide: unexpected, getOperation: () => { throw new Error("Unexpected operation."); } } });
    const explicit = { kind: "address" as const, address: "0x1111111111111111111111111111111111111111" };
    expect(await queries.listSelections({ account: explicit, limit: 25 })).toMatchObject({ selections: [], nextCursor: null });
    const { walletConnectionCapability } = await import(new URL("wallet/connection-capability.js", distRoot).href) as typeof import("../../src/wallet/connection-capability.js");
    const bindings = new CapabilityBindingRegistry(new CapabilityRegistry([walletConnectionCapability]), [application.walletConnection.connection]);
    expect(await bindings.invoke(walletConnectionCapability, {}, { signal: new AbortController().signal })).toMatchObject({ ok: false, error: { code: "runtime_state_unavailable" } });
    const initializedData = await initialized;
    expect(String(initializedData[0]).trim()).toBe("sdk_initialized");
    await expect(client.observe()).rejects.toMatchObject({ code: "observation" });
    const actualClose = once(child, "close");
    await expect(application.shutdown()).resolves.toEqual({ kind: "released" });
    await actualClose;
    const successor = await openWalletConnectStorage(store); successor.close();
  }, 30_000);

  it("contains parent loss through real IPC disconnect and proves private-store reentry", async () => {
    const relay = await createWorkerRelay(new URL("../package.json", distRoot)); cleanup.push(relay.close);
    const { wallet, store } = await bootstrap();
    const child = fork(fileURLToPath(new URL("wallet/sdk-worker-entry.js", distRoot)), [], { stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: ["--import", fileURLToPath(new URL("./worker-egress.mjs", import.meta.url))], env: { LITTLEJOHN_MCP_TEST_RELAY_PORT: String(relay.port) } });
    const actualExit = once(child, "exit");
    cleanup.push(async () => { if (child.exitCode !== null || child.signalCode !== null) return; const closed = once(child, "close"); child.kill("SIGKILL"); await closed; });
    const initialized = new Promise<void>((resolve, reject) => {
      child.on("message", (input) => { const message = decodeWalletWorkerMessage(workerMessageSchema, input); if (message.kind === "ready") resolve(); else if (message.kind === "failure") reject(new Error(message.code)); });
      child.once("error", reject);
      child.once("close", (code, signal) => reject(new Error(`Worker exited before ready (${code ?? signal}).`)));
    });
    const { serializeWalletConnectConfiguration } = await import(new URL("wallet/walletconnect-configuration.js", distRoot).href) as typeof import("../../src/wallet/walletconnect-configuration.js");
    child.send(encodeWalletWorkerMessage(workerCommandSchema, { version: "1", generation: Buffer.alloc(32, 2).toString("base64url"), kind: "bootstrap", id: 1, directory: store, sourceKey: exportWalletSourceKey(wallet.sourceAuthority), storeSourceId: wallet.sourceAuthority.sdkStoreSourceId, configuration: serializeWalletConnectConfiguration(wallet.configuration), relayUrl: relay.url }));
    await initialized;
    child.disconnect();
    await actualExit;

    const successor = await openWalletConnectStorage(store); successor.close();
  }, 30_000);

  it("releases the durable send hold when the worker cannot read its session before SDK entry", async () => {
    const {wallet} = await bootstrap();
    const base = await createReceiptFixture();
    cleanup.push(() => base.close());
    let child!: ChildProcess;
    const client = new WalletSdkWorkerClient(wallet, new AbortController().signal, {
      spawn: () => (child = fork(fileURLToPath(new URL("./worker-request-entry.mjs", import.meta.url)), [], {
        stdio:["ignore","ignore","ignore","ipc","pipe"],execArgv:[],env:{NODE_ENV:"test",LITTLEJOHN_TEST_WALLET_ACCOUNT:base.reference.account.address},
      })),
    });
    cleanup.push(() => client.contain());
    await ready(client);
    const source = (await client.observe()).sessions[0]!.source;
    const input = walletRequestInputSchema.parse({kind:"transaction",request:base.original.privateRequest,reference:base.reference,
      sessionSourceId:source.sourceId,sendExpiresAt:new Date(Date.now()+60_000).toISOString()});
    if (input.kind !== "transaction") throw new Error("Transaction fixture required.");
    const control = child.stdio[4] as Duplex;
    const armed = once(control,"data");
    control.write(JSON.stringify({kind:"fail_next_session_read"}) + "\n");
    expect(JSON.parse(String((await armed)[0]))).toEqual({kind:"armed",calls:0});
    const request = async () => {
      const reservation = reserveFixtureSend(base.activity,base.reference.account);
      expect(base.activity.sendHold(base.reference.account)).toBe("unresolved");
      return observeExchangeResponse(await client.startRequest(input), base.reference, reservation, input.sendExpiresAt,
        wallet.capabilityAuthority.clock,base.activity,new AbortController().signal);
    };
    const first = await request();
    expect(await first.result).toEqual({status:"not_sent"});
    await first.settled;
    expect(base.activity.sendHold(base.reference.account)).toBe("clear");
    expect(base.activity.list(base.reference.account).records).toHaveLength(0);
    const sdkCall = once(control,"data");
    const second = await request();
    expect(JSON.parse(String((await sdkCall)[0]))).toMatchObject({kind:"requested", calls:1,input:{request:{method:"eth_sendTransaction"}}});
    control.write(JSON.stringify({kind:"reject",code:4001}) + "\n");
    expect(await second.result).toEqual({status:"wallet_rejected"});
    await second.settled;
    expect(base.activity.sendHold(base.reference.account)).toBe("clear");
  });

  it("refuses a transaction locally when the parent has not acquired the worker", async () => {
    const {wallet,database,credential,configuration} = await bootstrap();
    const base = await createReceiptFixture();
    cleanup.push(()=>base.close());
    database.configuredChainStore().insertConfiguredChainIfAbsent(configuration.chain.chainId);
    const {createWalletOwnerApplicationFactory} = await import(new URL("wallet/application.js",distRoot).href) as typeof import("../../src/wallet/application.js");
    const {createResourceOwnershipScope} = await import(new URL("runtime/resource-ownership.js",distRoot).href) as typeof import("../../src/runtime/resource-ownership.js");
    const {createRuntimeRouteRegistry} = await import(new URL("runtime/http-routing.js",distRoot).href) as typeof import("../../src/runtime/http-routing.js");
    const {createControlCredentialVerifier} = await import(new URL("runtime/control-credential.js",distRoot).href) as typeof import("../../src/runtime/control-credential.js");
    const {createInitialRuntimeSupportManifest} = await import(new URL("runtime/support-manifest.js",distRoot).href) as typeof import("../../src/runtime/support-manifest.js");
    const driver = new RequestWorkerDriver(false);
    const application = await createWalletOwnerApplicationFactory((owner,signal) =>
      new WalletSdkWorkerClient(owner,signal,{spawn:()=>driver as unknown as ChildProcess}))({
      wallet:{...wallet,reviews:database.walletReviewStore()},signal:new AbortController().signal,
      startupResources:createResourceOwnershipScope().resources,
      routes:createRuntimeRouteRegistry({controlVerifier:createControlCredentialVerifier(credential)}),
      supportManifest:createInitialRuntimeSupportManifest(configuration.chain),
    });
    const exchange = exchangeFor(base,application.walletRequests);
    try {
      const {prepared} = await confirmedSwap(base,exchange);
      expect(await prepared.execute()).toEqual({kind:"wallet_result",outcome:{status:"not_sent"}});
      await exchange.close();
      expect(ledgerState(base.path)).toEqual({holds:[],revisions:[],records:[]});
      expect(driver.requestCount).toBe(0);
    } finally {driver.emit("close"); await exchange.close(); await application.close();}
  });

  it("releases the send hold at SDK store capacity and admits a newly confirmed command in the successor worker", async () => {
    const {wallet} = await bootstrap();
    const topic = wallet.sourceAuthority.createSessionSource("3".repeat(64));
    const base = await createReceiptFixture("swap",topic.topicDigest);
    cleanup.push(()=>base.close());
    async function launch() {
      let child!: ChildProcess;
      const client = new WalletSdkWorkerClient(wallet,new AbortController().signal,{spawn:()=> {
        child = fork(fileURLToPath(new URL("./worker-request-entry.mjs",import.meta.url)),[],{
          stdio:["ignore","ignore","ignore","ipc","pipe"],execArgv:[],
          env:{NODE_ENV:"test", LITTLEJOHN_TEST_WALLET_NOW:base.deps.clock.now(), LITTLEJOHN_TEST_WALLET_ACCOUNT:base.reference.account.address},
        });
        return child;
      }});
      cleanup.push(()=>client.contain());
      await ready(client);
      expect((await client.observe()).sessions[0]!.source.sourceId).toBe(topic.sourceId);
      return {client,child, control:child.stdio[4] as Duplex,exchange:exchangeFor(base,client)};
    }
    const first = await launch();
    const ask = async (control: Duplex, kind: string) => {
      const answer = once(control,"data");
      control.write(JSON.stringify({kind})+"\n");
      return JSON.parse(String((await answer)[0]));
    };
    try {
      const {prepared} = await confirmedSwap(base,first.exchange);
      expect(await ask(first.control,"fill_request_capacity")).toEqual({kind:"at_capacity",keys:4096,calls:0});
      // Even at capacity both session checkpoints and the signer lookup still succeed.
      expect((await first.client.observe()).sessions[0]!.source.sourceId).toBe(topic.sourceId);
      const unexpectedCall = once(first.control,"data").then(([chunk]) => JSON.parse(String(chunk)));
      const result = await Promise.race([unexpectedCall, prepared.execute()]);
      expect(result).toEqual({kind:"wallet_result",outcome:{status:"not_sent"}});
      expect(await ask(first.control,"calls")).toEqual({kind:"calls",calls:0});
      await first.exchange.close();
      expect(ledgerState(base.path)).toEqual({holds:[],revisions:[],records:[]});
      await expect(first.client.observe()).rejects.toMatchObject({code:"observation"});
    } finally {await first.client.contain(); await first.exchange.close();}
    expect(first.child.exitCode !== null || first.child.signalCode !== null).toBe(true);
    const next = await launch();
    try {
      const {prepared} = await confirmedSwap(base,next.exchange);
      const sdkCall = once(next.control,"data");
      const result = prepared.execute();
      const delivered = await Promise.race([sdkCall.then(([chunk])=>JSON.parse(String(chunk))),result]);
      expect(delivered).toMatchObject({kind:"requested",calls:1,input:{request:{method:"eth_sendTransaction"}}});
      next.control.write(JSON.stringify({kind:"reject",code:4001})+"\n");
      expect(await result).toEqual({kind:"wallet_result",outcome:{status:"wallet_rejected"}});
    } finally {await next.client.contain(); await next.exchange.close();}
  },30_000);

  it.each(["response_only", "both", "worker_failure", "no_hash"] as const)("hands off the first hash independently of the failed IPC wait (%s)", async mode => {
    const receivedAt = "2026-09-08T00:00:10.000Z";
    let time = receivedAt;
    const {wallet} = await bootstrap(() => time);
    const base = await createReceiptFixture();
    cleanup.push(() => base.close());
    const driver = new RequestWorkerDriver();
    const client = new WalletSdkWorkerClient(wallet,new AbortController().signal,{spawn:()=>driver as unknown as ChildProcess});
    await ready(client);
    const reservation = reserveFixtureSend(base.activity,base.reference.account);
    const input = walletRequestInputSchema.parse({kind:"transaction",request:base.original.privateRequest,reference:base.reference,
      sessionSourceId:wallet.sourceAuthority.createSessionSource("3".repeat(64)).sourceId,sendExpiresAt:"2026-09-08T00:01:00.000Z"});
    if (input.kind !== "transaction") throw new Error("Transaction fixture required.");
    const write = vi.spyOn(base.activity,"recordWalletTransaction");
    const inspect = vi.spyOn(base.activity,"inspectWalletTransaction");
    const attempt = await client.startRequest(input);
    const hashFrame = (kind: "response" | "settlement") => driver.emit("message",encodeWalletWorkerMessage(workerMessageSchema,
      {version:"1",generation:driver.generation,id:driver.requestId,kind,outcome:{status:"hash_returned",transactionHash:base.hash}}));
    try {
      if (mode === "worker_failure") {
        driver.emit("message", encodeWalletWorkerMessage(workerMessageSchema, {version:"1",generation:driver.generation,
          id:driver.requestId,kind:"failure",code:"sdk"}));
      } else driver.emit("error",new Error("Parent transport failed while the child was live."));
      expect(await attempt.response).toEqual({status:"delivery_unknown",reason:"sdk_error"});
      // Install the consumer after the queued response in one case. Its input time is the parent's first receipt.
      if (mode === "response_only") hashFrame("response");
      time = "2026-09-08T00:00:12.000Z";
      const response = observeExchangeResponse(attempt,base.reference,reservation,input.sendExpiresAt,wallet.capabilityAuthority.clock,base.activity,new AbortController().signal);
      expect(await response.result).toEqual({status:"delivery_unknown"});
      if (mode === "both" || mode === "worker_failure") hashFrame("response");
      expect(client.hasPendingRequest()).toBe(true);
      if (mode !== "no_hash") {
        await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
        expect(base.activity.get(base.reference.account,base.hash)).toMatchObject({origin:{kind:"wallet",reference:base.reference},
          receivedAt:mode === "response_only" ? receivedAt : time});
        expect(base.activity.sendHold(base.reference.account)).toBe("clear");
      }
      if (mode === "both") hashFrame("settlement");
      driver.emit("close");
      await response.settled;
      expect(client.hasPendingRequest()).toBe(false);
      expect(write).toHaveBeenCalledTimes(mode === "no_hash" ? 0 : 1);
      if (mode === "no_hash") expect(base.activity.sendHold(base.reference.account)).toBe("unresolved");
      expect(inspect).not.toHaveBeenCalled();
      expect(driver.requestCount).toBe(1);
    } finally {driver.emit("close"); await client.contain();}
  });

  it.each(["open", "ended"] as const)("retains the exact undated hash for a live account, then holds across a fresh owner (%s wait)", async wait => {
    const {base,client,driver,exchange,result,hash} = await controlledSwap();
    const before = ledgerState(base.path);
    expect(before.holds).toHaveLength(1);
    expect(before.records).toEqual([]);
    const lookup = vi.spyOn(base.activity,"inspectWalletTransaction");
    const read = vi.spyOn(base.transactions,"readTransaction").mockResolvedValue({status:"not_found"});
    if (wait === "ended") {
      driver.emit("error",new Error("Interrupted IPC"));
      expect(await result).toMatchObject({outcome:{status:"delivery_unknown"}});
    }
    base.setTime(instant(0)); // The parent has already read 00:00:01.
    driver.frame("response",hash);
    if (wait === "open") expect(await result).toEqual({kind:"wallet_result",outcome:{
      status:"hash_returned", transactionHash:base.hash, recording:"failed",lookup:"not_started"}});
    base.setTime(instant(12));
    driver.frame("settlement",hash);
    await new Promise<void>(done=>setImmediate(done));
    expect(lookup).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(base.activity.sendHold(base.reference.account)).toBe("known_hash");
    expect(ledgerState(base.path)).toEqual(before);
    expect(await exchange.start(base.input.request,new AbortController().signal))
      .toMatchObject({state:"blocked",failure:{error:{code:"exchange_transaction_unobserved"}}});
    expect(read.mock.calls.map(([,target])=>target)).toEqual([base.hash]);
    expect(ledgerState(base.path)).toEqual(before);
    expect(driver.requestCount).toBe(1);
    driver.emit("close"); await client.contain(); await exchange.close();
    await base.reopen();
    const successor = exchangeFor(base,client);
    try {
      read.mockClear();
      expect(base.activity.sendHold(base.reference.account)).toBe("unresolved");
      expect(await successor.start(base.input.request,new AbortController().signal))
        .toMatchObject({state:"blocked",failure:{error:{code:"exchange_send_on_hold"}}});
      expect(read).not.toHaveBeenCalled();
      expect(driver.requestCount).toBe(1);
      expect(ledgerState(base.path)).toEqual(before);
    } finally {await successor.close();}
  });

  it.each([
    [29,29,"hash_returned",1], [29,31,"hash_returned",1], [30,30,"delivery_unknown",0],
    [31,31,"delivery_unknown",0], [29,28,"hash_returned",1],
  ] as const)("classifies receipt at %i with processing at %i", async (received,processed,status,lookups) => {
    const {base,driver,exchange,review,result,hash} = await controlledSwap();
    const write = vi.spyOn(base.activity,"recordWalletTransaction");
    const lookup = vi.spyOn(base.activity,"inspectWalletTransaction").mockImplementation(async () => {base.deps.clock.now();});
    base.setTime(instant(received));
    driver.frame("response",hash);
    base.setTime(instant(processed));
    driver.frame("settlement",hash);
    const outcome = await result;
    await exchange.close();
    expect(outcome).toEqual({kind:"wallet_result", outcome:status === "delivery_unknown" ? {status} : {
      status, transactionHash:base.hash, recording:"recorded",lookup:processed < received ? "failed" : "completed"}});
    expect(write).toHaveBeenCalledOnce();
    expect(lookup).toHaveBeenCalledTimes(lookups);
    expect(base.activity.get(base.reference.account,base.hash)).toMatchObject({receivedAt:instant(received),
      origin:{kind:"wallet",reference:{walletRequestCommitment:review.observation.data.walletRequestCommitment}}});
    expect(driver.requestCount).toBe(1);
  });

  it("keeps the receipt continuation alive when timer setup cannot read the clock", async () => {
    const base = await createReceiptFixture();
    cleanup.push(()=>base.close());
    const {wallet} = await bootstrap(()=>base.deps.clock.now());
    const driver = new RequestWorkerDriver();
    const client = new WalletSdkWorkerClient(wallet,new AbortController().signal,{spawn:()=>driver as unknown as ChildProcess});
    cleanup.push(async()=>{driver.emit("close"); await client.contain();});
    await ready(client);
    const reservation = reserveFixtureSend(base.activity,base.reference.account);
    const attempt = await client.startRequest({kind:"transaction",request:base.original.privateRequest,reference:base.reference,
      sessionSourceId:wallet.sourceAuthority.createSessionSource("3".repeat(64)).sourceId,sendExpiresAt:instant(30)});
    base.setTime(instant(0));
    const lookup = vi.spyOn(base.activity,"inspectWalletTransaction");
    const observer = observeExchangeResponse(attempt,base.reference,reservation,instant(30),wallet.capabilityAuthority.clock,base.activity,new AbortController().signal);
    expect(await observer.result).toEqual({status:"delivery_unknown"});
    base.setTime(instant(12));
    driver.frame("response",{status:"hash_returned",transactionHash:base.hash});
    driver.emit("close");
    await observer.settled;
    expect(base.activity.get(base.reference.account,base.hash)).toMatchObject({receivedAt:instant(12),origin:{reference:base.reference}});
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each(["wallet_rejected","not_sent","delivery_unknown"] as const)("preserves %s and its completion evidence during a clock regression", async status => {
    const {base,driver,exchange,result,unknown} = await controlledSwap();
    base.setTime(instant(0));
    if (status === "not_sent") driver.emit("message",encodeWalletWorkerMessage(workerMessageSchema,{
      kind:"failure",version:"1",generation:driver.generation,id:driver.requestId,code:"local_admission"}));
    else {
      const value = status === "delivery_unknown" ? unknown : {status};
      driver.frame("response",value); driver.frame("settlement",value);
    }
    expect(await result).toEqual({kind:"wallet_result",outcome:{status}});
    await vi.waitFor(()=>expect(base.activity.sendHold(base.reference.account)).toBe("clear"));
    expect(ledgerState(base.path).records).toEqual([]);
    base.setTime(instant(12));
    expect((await exchange.start(base.input.request,new AbortController().signal)).state).toBe("ready_for_wallet_review");
    expect(driver.requestCount).toBe(1);
  });

  it.each(["both","response","settlement","neither"] as const)("releases a substituted unknown only with both original hashless frames (%s)", async frames => {
    const {base,driver,exchange,result,unknown} = await controlledSwap();
    const initial = ledgerState(base.path);
    driver.emit("error",new Error("IPC error before the original response"));
    expect(await result).toEqual({kind:"wallet_result",outcome:{status:"delivery_unknown"}});
    if (frames === "both" || frames === "response") driver.frame("response",unknown);
    if (frames === "both" || frames === "settlement") driver.frame("settlement",unknown);
    driver.emit("close"); await exchange.close();
    await base.reopen();
    expect(ledgerState(base.path)).toEqual({...initial,holds:frames === "both" ? [] : initial.holds});
  });

  it.each([false,true])("records a settlement-only hash once after an actual timeout response (write failure %s)", async fail => {
    const {base,client,driver,exchange,review,result,hash} = await controlledSwap();
    const write = vi.spyOn(base.activity,"recordWalletTransaction");
    const lookup = vi.spyOn(base.activity,"inspectWalletTransaction");
    driver.frame("response",{status:"delivery_unknown",reason:"request_expired"});
    expect(await result).toEqual({kind:"wallet_result",outcome:{status:"delivery_unknown"}});
    expect(client.hasPendingRequest()).toBe(true);
    const raw = new Database(base.path);
    try {
      if (fail) raw.exec("CREATE TRIGGER refuse_hash BEFORE INSERT ON transaction_ledger BEGIN SELECT RAISE(ABORT,'local fault'); END");
      base.setTime(instant(35)); driver.frame("settlement",hash); base.setTime(instant(40));
      await exchange.close();
      expect(write).toHaveBeenCalledOnce(); expect(lookup).not.toHaveBeenCalled();
      expect(driver.requestCount).toBe(1);
      expect(client.hasPendingRequest()).toBe(false);
      if (fail) {
        expect(base.activity.get(base.reference.account,base.hash)).toBeNull();
        expect(base.activity.sendHold(base.reference.account)).toBe("known_hash");
      } else {
        expect(base.activity.get(base.reference.account,base.hash)).toMatchObject({receivedAt:instant(35),
          origin:{kind:"wallet",reference:{walletRequestCommitment:review.observation.data.walletRequestCommitment}}});
        expect(base.activity.sendHold(base.reference.account)).toBe("clear");
      }
    } finally {raw.close();}
  });

  it("keeps an uncertain request reserved after lost IPC and an unconfirmed kill until actual close", async () => {
    const { wallet } = await bootstrap();
    const driver = new RequestWorkerDriver();
    const client = new WalletSdkWorkerClient(wallet, new AbortController().signal, { spawn: () => driver as unknown as ChildProcess });
    const initialization = ready(client);
    await initialization;
    const source = wallet.sourceAuthority.createSessionSource("3".repeat(64));
    const attempt = await client.startRequest(signingInput(source.sourceId));
    driver.emit("message", "{}");
    expect(await attempt.response).toEqual({ status: "delivery_unknown", reason: "sdk_error" });
    expect(client.hasPendingRequest()).toBe(true);
    let actualSettled = false;
    void attempt.settlement.then(() => { actualSettled = true; });
    vi.useFakeTimers();
    try {
      const closing = client.contain();
      const failure = closing.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(await failure).toMatchObject({ name: "ProcessTerminalRequiredError" });
      expect(actualSettled).toBe(false);
      expect(driver.kills).toBe(2);
      driver.emit("close");
      expect(await attempt.settlement).toEqual({ status: "delivery_unknown", reason: "shutdown" });
      expect(client.hasPendingRequest()).toBe(false);
    } finally { driver.emit("close"); vi.useRealTimers(); }
  });

});
