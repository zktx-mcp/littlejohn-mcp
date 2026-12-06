import { canonicalRelativePath } from "./release-support.mjs";

/** @type {typeof import("./packaged-owner-worker-source.d.mts").renderPackagedOwnerWorkerSource} */
export const renderPackagedOwnerWorkerSource = (packageInstallRelativePath) => {
  const packageRoot = canonicalRelativePath(packageInstallRelativePath);
  if (!packageRoot.startsWith("node_modules/")) {
    throw new TypeError("Release worker package path is invalid.");
  }
  const packageModule = (path) =>
    JSON.stringify(`./${packageRoot}/dist/${canonicalRelativePath(path)}`);
  return String.raw`
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { createChainOwnerApplication } from ${packageModule("chain/application.js")};
import { createInterfaceOwnerApplication } from ${packageModule("interfaces/application.js")};
import { poolPricesInterface, stockTokenTradeHistoryInterface, marketAssetsInterface } from ${packageModule("interfaces/identities.js")};
import { LocalOperationClient } from ${packageModule("interfaces/operation-client.js")};
import { createSourcifyContractSourceVerification } from ${packageModule("intelligence/sourcify.js")};
import {
  createRobinhoodOfficialAssetSourceClient,
  officialAssetSourceDefinition,
} from ${packageModule("registry/index.js")};
import { ProductDatabase } from ${packageModule("runtime/database.js")};
import { LocalRuntime, productionRuntimeLocationSource } from ${packageModule("runtime/index.js")};
import { openWalletConnectStorage } from ${packageModule("wallet/walletconnect-storage.js")};
import { createWalletOwnerApplicationFactory } from ${packageModule("wallet/application.js")};

const dataDirectory = process.env.LITTLEJOHN_MCP_DATA_DIR;
const clockPath = process.env.LITTLEJOHN_MCP_RELEASE_CLOCK;
const assetSourceUrl = process.env.LITTLEJOHN_MCP_RELEASE_ASSET_SOURCE_URL;
const tradeHistoryArtifactPath = process.env.LITTLEJOHN_MCP_RELEASE_TRADE_HISTORY_ARTIFACT;
const largeTradeHistoryArtifactPath = process.env.LITTLEJOHN_MCP_RELEASE_LARGE_TRADE_HISTORY_ARTIFACT;
if (
  typeof dataDirectory !== "string" ||
  typeof clockPath !== "string" ||
  typeof assetSourceUrl !== "string" ||
  typeof tradeHistoryArtifactPath !== "string" ||
  typeof largeTradeHistoryArtifactPath !== "string"
) {
  throw new TypeError("Release worker environment is incomplete.");
}

const sessionTopic = "a".repeat(64);
const sessionAccount = "eip155:4663:0x1111111111111111111111111111111111111111";
// Match the pinned SDK restoration namespace; all request namespaces are volatile.
const sessionStoreKey = "wc@2:client:0.3//session";
const now = () => readFileSync(clockPath, "utf8").trim();
const sessionExpiry = () => Math.floor(Date.parse(now()) / 1000) + 7 * 24 * 60 * 60;

const retainedTradeHistoryArtifact = JSON.parse(readFileSync(tradeHistoryArtifactPath, "utf8")).artifacts.healthy;
const largeTradeHistoryArtifact = JSON.parse(readFileSync(largeTradeHistoryArtifactPath, "utf8")).artifact;
let tradeHistoryArtifact = retainedTradeHistoryArtifact;
const tradeHistoryBytes = (value) => Buffer.from(value, "base64");
let tradeHistoryRoot = tradeHistoryBytes(tradeHistoryArtifact.rootBase64);
let tradeHistoryAssets = new Map(tradeHistoryArtifact.assets.map((asset) => [
  asset.assetName,
  tradeHistoryBytes(asset.base64),
]));
const upstreamFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  if (typeof input !== "string") return upstreamFetch(input, init);
  const url = new URL(input);
  if (url.hostname === "api.dexscreener.com") {
    if (url.pathname !== "/token-pairs/v1/robinhood/0xaf3d76f1834a1d425780943c99ea8a608f8a93f9" || url.search !== "") {
      throw new TypeError("Release price fixture received an unexpected candidate request.");
    }
    return upstreamFetch(new URL("/pool-candidates", assetSourceUrl), init);
  }
  if (url.hostname === "api.github.com") {
    if (url.pathname.endsWith("/releases/tags/market-data-catalog")) {
      return new Response(JSON.stringify({ id: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname.endsWith("/releases/1/assets")) {
      const page = url.searchParams.get("page");
      return new Response(JSON.stringify(page === "1" ? [{
        name: tradeHistoryArtifact.rootName,
        size: tradeHistoryRoot.byteLength,
        state: "uploaded",
      }] : []), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new TypeError("Release trade-history fixture received an unexpected GitHub API request.");
  }
  if (url.hostname === "github.com") {
    const assetName = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
    const bytes = assetName === tradeHistoryArtifact.rootName
      ? tradeHistoryRoot
      : tradeHistoryAssets.get(assetName);
    if (bytes === undefined) return new Response(null, { status: 404 });
    const range = new Headers(init?.headers).get("range");
    if (range === null) {
      return new Response(bytes, {
        status: 200,
        headers: { "content-length": String(bytes.byteLength) },
      });
    }
    const match = /^bytes=([0-9]+)-([0-9]+)$/u.exec(range);
    if (match === null) throw new TypeError("Release trade-history fixture received an invalid Range.");
    const from = Number(match[1]);
    const until = Number(match[2]) + 1;
    return new Response(bytes.subarray(from, until), {
      status: 206,
      headers: {
        "content-length": String(until - from),
        "content-range": "bytes " + from + "-" + (until - 1) + "/" + bytes.byteLength,
      },
    });
  }
  return upstreamFetch(input, init);
};

let contractSourceVerificationRequestCount = 0;
const createContractSourceVerification = (clock) =>
  createSourcifyContractSourceVerification({
    clock,
    fetch: async (input, init) => {
      contractSourceVerificationRequestCount += 1;
      if (
        typeof input !== "string" ||
        init?.method !== "GET" ||
        init?.redirect !== "error"
      ) throw new TypeError("Release source verifier received an invalid request.");
      const url = new URL(input);
      const segments = url.pathname.split("/");
      const chainId = segments.at(-2);
      const address = segments.at(-1);
      if (
        url.protocol !== "https:" ||
        url.hostname !== "sourcify.dev" ||
        url.port !== "" ||
        chainId !== "4663" ||
        typeof address !== "string"
      ) throw new TypeError("Release source verifier received an unexpected identity.");
      return new Response(JSON.stringify({
        address,
        chainId,
        creationMatch: null,
        match: null,
        runtimeMatch: null,
      }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    },
  });

const session = (expiry = sessionExpiry(), account = sessionAccount) => Object.freeze({
  topic: sessionTopic,
  expiry,
  namespaces: Object.freeze({
    eip155: Object.freeze({
      chains: Object.freeze(["eip155:4663"]),
      accounts: Object.freeze([account]),
      methods: Object.freeze(["eth_sendTransaction"]),
      events: Object.freeze(["accountsChanged", "chainChanged"]),
    }),
  }),
});

const qr = Object.freeze({
  size: 21,
  rows: Object.freeze(Array.from({ length: 21 }, (_, row) =>
    Array.from({ length: 21 }, (_, column) => (row + column) % 2 === 0 ? "1" : "0").join("")
  )),
});

const admitStoredSessions = (value) => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 1) {
    throw new TypeError("Release WalletConnect fixture storage is invalid.");
  }
  return value.map((stored) => {
    const account = stored?.namespaces?.eip155?.accounts?.[0];
    if (
      typeof stored !== "object" || stored === null ||
      stored.topic !== sessionTopic ||
      !Number.isSafeInteger(stored.expiry) || stored.expiry <= 0 ||
      typeof account !== "string"
    ) throw new TypeError("Release WalletConnect fixture session is invalid.");
    return session(stored.expiry, account);
  });
};

const inspectPersistence = async () => {
  const database = await ProductDatabase.open(
    resolve(dataDirectory, "littlejohn.sqlite3"),
    now(),
  );
  try {
    return {
      owner: database.ownerStore().readOwner() ?? null,
      connection: database.walletStore().read(),
    };
  } finally {
    database.close();
  }
};

class FakeWalletConnectClient {
  constructor(storageOwner, createSessionSource, sessions) {
    this.storageOwner = storageOwner;
    this.createSessionSource = createSessionSource;
    this.sessions = sessions;
    this.nextSessionAccount = sessions[0]?.namespaces?.eip155?.accounts?.[0] ?? sessionAccount;
    this.listener = undefined;
    this.pending = undefined;
    this.contained = false;
  }

  publicSession(value) {
    return Object.freeze({
      status: "valid",
      source: this.createSessionSource(value.topic),
      expiry: value.expiry,
      namespaces: value.namespaces,
    });
  }

  async persistSessions() {
    if (this.contained) throw new Error("Release WalletConnect fixture is contained.");
    await this.storageOwner.storage.setItem(sessionStoreKey, this.sessions);
  }

  observe() {
    if (this.contained) throw new Error("Release WalletConnect fixture is contained.");
    const r0 = this.storageOwner.checkpoint();
    const sessions = Object.freeze(this.sessions.map((value) => this.publicSession(value)));
    const proposalCount = this.pending === undefined || this.pending.closed ? 0 : 1;
    const r1 = this.storageOwner.checkpoint();
    if (r0 !== r1) throw new Error("Release WalletConnect fixture observation changed.");
    return Object.freeze({ proposalCount, sessions, revision: r1 });
  }

  async startConnection() {
    if (this.contained || this.pending !== undefined || this.sessions.length !== 0) {
      throw new Error("A fake connection attempt cannot start.");
    }
    let resolveOutcome;
    const outcome = new Promise((resolve) => { resolveOutcome = resolve; });
    const pending = {
      resolve: resolveOutcome,
      closed: false,
    };
    this.pending = pending;
    return Object.freeze({
      qr,
      wait: () => outcome,
      cancel: async () => this.settlePending(pending, Object.freeze({ status: "cancelled" })),
    });
  }

  settlePending(pending, outcome) {
    if (pending.closed) return outcome;
    pending.closed = true;
    if (this.pending === pending) this.pending = undefined;
    pending.resolve(outcome);
    return outcome;
  }

  async containPendingConnectionState() {
    const pending = this.pending;
    if (pending !== undefined) {
      this.settlePending(pending, Object.freeze({ status: "cancelled" }));
    }
  }

  async approve() {
    const pending = this.pending;
    if (pending === undefined || pending.closed) throw new Error("No fake approval is pending.");
    const approved = session(sessionExpiry(), this.nextSessionAccount);
    this.sessions = [approved];
    await this.persistSessions();
    this.settlePending(
      pending,
      Object.freeze({ status: "approved", session: this.publicSession(approved) }),
    );
    return approved;
  }

  async touchSession() {
    if (this.sessions.length !== 1) throw new Error("No exact fake session is available.");
    const current = this.sessions[0];
    const account = current.namespaces.eip155.accounts[0];
    const changed = session(current.expiry + 120, account);
    this.sessions = [changed];
    await this.persistSessions();
    this.listener?.(Object.freeze({
      kind: "observation_changed",
      sessionSourceId: this.createSessionSource(sessionTopic).sourceId,
    }));
    return changed;
  }

  async deleteSession() {
    const existed = this.sessions.some((value) => value.topic === sessionTopic);
    this.sessions = this.sessions.filter((value) => value.topic !== sessionTopic);
    await this.persistSessions();
    if (existed) this.listener?.(Object.freeze({
      kind: "observation_changed",
      sessionSourceId: this.createSessionSource(sessionTopic).sourceId,
    }));
  }

  async disconnectSession(sessionSourceId) {
    const matched = this.sessions.find((value) =>
      this.createSessionSource(value.topic).sourceId === sessionSourceId);
    if (matched === undefined) throw new Error("No exact fake session is available.");
    this.sessions = this.sessions.filter((value) => value !== matched);
    await this.persistSessions();
    this.listener?.(Object.freeze({ kind: "observation_changed", sessionSourceId }));
  }

  activate(listener) {
    if (this.contained || this.listener !== undefined) {
      throw new Error("Fake wallet listener cannot be registered.");
    }
    this.listener = listener;
    let active = true;
    return Object.freeze({
      getAvailability: () => this.contained || !active ? "unavailable" : "available",
      initialObservation: Object.freeze({
        status: "available",
        observation: this.observe(),
      }),
      releaseEvents: () => undefined,
      unsubscribe: () => {
        if (!active) return;
        active = false;
        if (this.listener === listener) this.listener = undefined;
      },
    });
  }

  async contain() {
    if (this.contained) return;
    await this.containPendingConnectionState();
    this.contained = true;
    this.listener = undefined;
    this.storageOwner.close();
  }

  async close() {
    await this.contain();

  }
}

let client;
let officialAssetSourceAvailable = true;
let officialAssetSourceRequestCount = 0;
const createFakeClient = async (wallet, signal) => {
  const storage = await openWalletConnectStorage(await wallet.privateStoreDirectory.ensureDirectory());
  const stored = await storage.storage.getItem(sessionStoreKey);
  const created = new FakeWalletConnectClient(storage, (topic) => wallet.sourceAuthority.createSessionSource(topic), admitStoredSessions(stored));
  client = created;
  return Object.freeze({
    observe: async () => created.observe(),
    hasPendingRequest: () => false,
    startRequest: async () => { throw new Error("This package fixture does not authorize Wallet requests."); },
    startConnection: () => created.startConnection(),
    containPendingConnectionState: () => created.containPendingConnectionState(),
    disconnectSession: (sessionSourceId) => created.disconnectSession(sessionSourceId),
    activate: (listener) => created.activate(listener),
    contain: () => created.contain(),
  });
};

const runtime = await LocalRuntime.create({
  location: productionRuntimeLocationSource,
  environment: process.env,
  now,
  robinhoodOfficialAssetSourceClient: createRobinhoodOfficialAssetSourceClient({
    now: () => new Date(now()),
    fetch: (input, init) => {
      if (input !== officialAssetSourceDefinition.sourceUri) {
        throw new TypeError("Release source client requested an unexpected authority.");
      }
      officialAssetSourceRequestCount += 1;
      if (!officialAssetSourceAvailable) return Promise.resolve(new Response(null, { status: 503 }));
      return fetch(assetSourceUrl, init);
    },
  }),
  contractSourceVerificationFactory: createContractSourceVerification,
  walletApplicationFactory: createWalletOwnerApplicationFactory(createFakeClient),
  chainApplicationFactory: createChainOwnerApplication,
  interfaceApplicationFactory: createInterfaceOwnerApplication,
});
await runtime.start();

const send = (value) => {
  if (process.send !== undefined && process.connected) process.send(value);
};

const sendSettled = (value) => new Promise((resolveSend, rejectSend) => {
  if (process.send === undefined || !process.connected) {
    rejectSend(new Error("Release worker IPC is unavailable."));
    return;
  }
  process.send(value, (error) => {
    if (error === null) resolveSend();
    else rejectSend(error);
  });
});

let tail = Promise.resolve();
const handle = async (message) => {
  if (typeof message !== "object" || message === null || typeof message.requestId !== "string") {
    throw new TypeError("Release worker command is invalid.");
  }
  const requestId = message.requestId;
  if (message.command === "inspect") {
    send({
      requestId,
      ok: true,
      result: {
        ownerState: runtime.ownerState,
        contractSourceVerificationRequestCount,
        officialAssetSourceRequestCount,
      },
    });
    return;
  }
  if (message.command === "dispatch") {
    const response = await runtime.dispatchRuntimeRequest(message.request);
    send({ requestId, ok: true, result: { ownerState: runtime.ownerState, response } });
    return;
  }
  if (message.command === "set_official_asset_source_availability") {
    if (typeof message.available !== "boolean") throw new TypeError("Release source availability is invalid.");
    officialAssetSourceAvailable = message.available;
    send({ requestId, ok: true, result: null });
    return;
  }
  if (message.command === "set_trade_history_source_fixture") {
    if (message.fixture !== "retained" && message.fixture !== "large_transport") {
      throw new TypeError("Release History source fixture is invalid.");
    }
    tradeHistoryArtifact = message.fixture === "retained" ? retainedTradeHistoryArtifact : largeTradeHistoryArtifact;
    tradeHistoryRoot = tradeHistoryBytes(tradeHistoryArtifact.rootBase64);
    tradeHistoryAssets = new Map(tradeHistoryArtifact.assets.map((asset) => [asset.assetName, tradeHistoryBytes(asset.base64)]));
    send({ requestId, ok: true, result: null });
    return;
  }
  if (message.command === "market_read") {
    const identity = [poolPricesInterface, stockTokenTradeHistoryInterface, marketAssetsInterface]
      .find((candidate) => candidate.mcp.name === message.toolName);
    if (identity?.localReadIdentity === undefined) throw new TypeError("Release Market read identity is invalid.");
    let transport;
    const marketClient = new LocalOperationClient({ ownerSessions: {
      async openOwnerSession(signal) {
        const session = await runtime.openOwnerSession(signal);
        return {
          identity: session.identity,
          get usable() { return session.usable; },
          async send(request, callerSignal) {
            const sent = await session.send(request, callerSignal);
            transport = {
              request,
              outcome: sent.status,
              ...(sent.status === "response_received" ? { response: {
                statusCode: sent.response.statusCode,
                contentType: sent.response.contentType,
                cacheControl: sent.response.cacheControl,
                text: new TextDecoder("utf-8", { fatal: true }).decode(sent.response.bytes),
              } } : {}),
            };
            return sent;
          },
          close: () => session.close(),
        };
      },
    } });
    let result;
    try { result = await marketClient.invoke(identity.localReadIdentity, message.input); }
    finally { await marketClient.close(); }
    send({ requestId, ok: true, result: { ownerState: runtime.ownerState, result, transport } });
    return;
  }
  if (message.command === "open_owner_session") {
    const session = await runtime.openOwnerSession();
    try {
      send({ requestId, ok: true, result: { ownerState: runtime.ownerState, identity: session.identity } });
    } finally { await session.close(); }
    return;
  }
  if (message.command === "approve") {
    if (client === undefined) throw new Error("Fake wallet owner is unavailable.");
    send({ requestId, ok: true, result: await client.approve() });
    return;
  }
  if (message.command === "touch_session") {
    if (client === undefined) throw new Error("Fake wallet owner is unavailable.");
    send({ requestId, ok: true, result: await client.touchSession() });
    return;
  }
  if (message.command === "delete_session") {
    if (client === undefined) throw new Error("Fake wallet owner is unavailable.");
    await client.deleteSession();
    send({ requestId, ok: true, result: null });
    return;
  }
  if (message.command === "stop") {
    const outcome = await runtime.stop();
    if (outcome.kind !== "released") {
      throw new Error("Release fixture did not release its local resources.");
    }
    await sendSettled({ requestId, ok: true, result: null });
    process.exit(0);
    return;
  }
  if (message.command === "stop_and_inspect_persistence") {
    const outcome = await runtime.stop();
    if (outcome.kind !== "released") {
      throw new Error("Release fixture did not release its local resources.");
    }
    await sendSettled({ requestId, ok: true, result: await inspectPersistence() });
    process.exit(0);
    return;
  }
  throw new TypeError("Release worker command is unknown.");
};

process.on("message", (message) => {
  tail = tail.then(
    () => handle(message),
    () => handle(message),
  ).catch((error) => {
    send({
      requestId: typeof message === "object" && message !== null &&
        typeof message.requestId === "string" ? message.requestId : "invalid",
      ok: false,
      error: error instanceof Error ? error.message : "Release worker failed.",
    });
  });
});

process.on("disconnect", () => {
  void runtime.stop().then(
    () => process.exit(0),
    () => process.exit(1),
  );
});

send({ ready: true, result: { ownerState: runtime.ownerState } });
`;
};
