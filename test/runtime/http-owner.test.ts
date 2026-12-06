import { fork, type ChildProcess } from "node:child_process";
import { createHash, createHmac, hkdfSync } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  Server,
  type ServerResponse,
} from "node:http";
import { connect as connectSocket, Socket } from "node:net";
import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import {canonicalJsonStringify, parseUtcTimestamp, type CanonicalJson} from "../../src/core/index.js";
import {parseEvmChainId} from "../../src/evm/identities.js";
import {
  readConfiguredRpcEndpoint,
  readRuntimeConfiguration,
  type RuntimeConfiguration,
} from "../../src/runtime/configuration.js";
import {
  deriveRuntimeConfigurationMac,
  loadOrCreateControlCredential,
} from "../../src/runtime/control-credential.js";
import { ProductDatabase } from "../../src/runtime/database.js";
import { RuntimeOperationError } from "../../src/runtime/errors.js";
import {
  RuntimeHttpOwner,
  type HttpOwnerApplication,
  type HttpOwnerOptions,
  type RuntimeDispatchResponse,
} from "../../src/runtime/http-owner.js";
import type { RuntimeOwnerSession } from "../../src/runtime/owner-session.js";
import { requireProcessTermination, runtimeReleased, type RuntimeShutdownOutcome } from "../../src/runtime/shutdown.js";
import type { RuntimeApplicationContext } from "../../src/runtime/application-context.js";
import { createResourceOwnershipScope } from "../../src/runtime/resource-ownership.js";
import type { OwnerIdentity } from "../../src/runtime/runtime-identity.js";
import { allocateRuntimeEndpoint } from "./runtime-endpoint.js";
import { productionRuntimeEndpoint } from "../../src/runtime/http-boundary.js";
import { openAuthenticatedOwnerChannel } from "../../src/runtime/owner-transport.js";
import {
  internalResponseLimitBytes,
  publicReadResponseLimitBytes,
} from "../../src/runtime/http-limits.js";
import { ensureOwnerOnlyDirectory, runtimePaths } from "../../src/runtime/paths.js";

const retryClock = vi.hoisted(() => ({
  now: undefined as number | undefined,
  waits: [] as number[],
  earlyWake: false,
}));
vi.mock("node:crypto", async (loadOriginal) => {
  const original = await loadOriginal<typeof import("node:crypto")>();
  return {
    ...original,
    randomInt: (minimum: number, maximum: number) => retryClock.now === undefined
      ? original.randomInt(minimum, maximum)
      : minimum,
  };
});
vi.mock("node:timers/promises", async (loadOriginal) => {
  const original = await loadOriginal<typeof import("node:timers/promises")>();
  return {
    ...original,
    setTimeout: async (milliseconds: number, value?: unknown, options?: { signal?: AbortSignal }) => {
      if (retryClock.now === undefined) return original.setTimeout(milliseconds, value, options);
      if (options?.signal?.aborted === true) throw new DOMException("Aborted", "AbortError");
      retryClock.waits.push(milliseconds);
      const early = retryClock.earlyWake && milliseconds === 16;
      retryClock.now += early ? 8 : milliseconds;
      if (early) retryClock.earlyWake = false;
      return value;
    },
  };
});

// One endpoint for this file: contention cases share it across owners and processes.
const endpoint = await allocateRuntimeEndpoint();
const directories: string[] = [];
const owners: RuntimeHttpOwner[] = [];
const databases: ProductDatabase[] = [];
const servers: Server[] = [];
const processWorkers: ProcessWorker[] = [];
const now = parseUtcTimestamp("2026-07-12T10:16:02.000Z");
const ownerIdentityPath = "/api/v1/runtime-identity";
const ownerOperationMethod = "GET";
const ownerOperationPath = "/api/v1/internal/control/example";
const independentWalletConnectProjectId = "cd33d6deaa901b3c96185d9cb1f320ef";

type ReleasedHttpOwnerOptions = Omit<HttpOwnerOptions, "applicationFactory"> & Readonly<{
  applicationFactory?: (
    context: RuntimeApplicationContext,
  ) => Promise<HttpOwnerApplication> | HttpOwnerApplication;
}>;

const createReleasedRuntimeHttpOwner = (options: ReleasedHttpOwnerOptions): RuntimeHttpOwner => {
  const { applicationFactory, ...ownerOptions } = options;
  return new RuntimeHttpOwner({
    ...ownerOptions,
    ...(applicationFactory === undefined ? {} : {
      applicationFactory: async (context: RuntimeApplicationContext) => {
        const application = await applicationFactory(context);
        return Object.freeze({
          ...application,
          async shutdown() {
            await application.close();
            return runtimeReleased;
          },
        });
      },
    }),
  });
};

const exactFileIdentity = async (path: string) => {
  const details = await lstat(path, { bigint: true });
  return Object.freeze({ device: details.dev, inode: details.ino });
};

type RawPeerRequestKind = "identity" | "operation" | "unrelated";

const classifyRawPeerRequest = (request: Pick<IncomingMessage, "method" | "url">): RawPeerRequestKind => {
  if (request.method === "GET" && request.url === ownerIdentityPath) return "identity";
  if (request.method === ownerOperationMethod && request.url === ownerOperationPath) return "operation";
  return "unrelated";
};

const rejectRawPeerRequest = (response: ServerResponse): void => {
  response.writeHead(404, {
    "Content-Length": "0",
    "Cache-Control": "no-store",
    Connection: "close",
  });
  response.end();
};

afterEach(async () => {
  retryClock.now = undefined;
  retryClock.waits.length = 0;
  retryClock.earlyWake = false;
  await Promise.all(processWorkers.splice(0).map((worker) => worker.terminate()));
  await Promise.all(owners.splice(0).map((owner) => owner.stop().catch(() => undefined)));
  for (const database of databases.splice(0)) {
    try { database.close(); } catch { /* Preserve test cleanup. */ }
  }
  await Promise.all(servers.splice(0).map((server) => close(server).catch(() => undefined)));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const fixture = async (knownBytes?: Uint8Array) => {
  const directory = await mkdtemp(resolve(tmpdir(), "littlejohn-owner-"));
  directories.push(directory);
  await ensureOwnerOnlyDirectory(directory);
  const paths = runtimePaths(directory);
  if (knownBytes !== undefined) {
    await writeFile(paths.controlCredential, `${Buffer.from(knownBytes).toString("base64url")}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }
  const credential = await loadOrCreateControlCredential(directory, paths.controlCredential);
  const database = await ProductDatabase.open(paths.database, now);
  const configuration = readRuntimeConfiguration({});
  const configurationMac = deriveRuntimeConfigurationMac(credential, configuration);
  databases.push(database);
  return { directory, paths, credential, database, configuration, configurationMac };
};

type OwnerFixture = Awaited<ReturnType<typeof fixture>>;

const ownerTestOptions = (
  test: OwnerFixture,
  database = test.database,
  configuration: RuntimeConfiguration = test.configuration,
): Omit<HttpOwnerOptions, "applicationFactory"> => ({
  endpoint,
  ownerStore: database.ownerStore(),
  credential: test.credential,
  configurationMac: deriveRuntimeConfigurationMac(test.credential, configuration),
  now: () => now,
  onPortOwnershipAcquired: () => {
    database.configuredChainStore().insertConfiguredChainIfAbsent(configuration.chain.chainId);
  },
});

const startupCleanupFixture = async (cleanupFailure?: Error) => {
  const test = await fixture();
  const startupFailure = new Error("application initialization failed");
  let beginCleanup!: () => void;
  let releaseCleanup!: () => void;
  const beganCleanup = new Promise<void>((resolveCleanup) => { beginCleanup = resolveCleanup; });
  const cleanup = new Promise<void>((resolveCleanup) => { releaseCleanup = resolveCleanup; });
  let factories = 0;
  let cleanupCalls = 0;
  let executions = 0;
  const owner = createReleasedRuntimeHttpOwner({
    ...ownerTestOptions(test),
    applicationFactory: ({ routes, startupResources }) => {
      factories += 1;
      if (factories === 1) {
        startupResources.register({
          async close() {
            cleanupCalls += 1;
            beginCleanup();
            await cleanup;
            if (cleanupCalls === 1 && cleanupFailure !== undefined) throw cleanupFailure;
          },
        });
        throw startupFailure;
      }
      return {
        routes: routes.extend([{
          method: "GET",
          pathPattern: "/api/v1/cleanup-example",
          mutation: "none",
          successStatus: 200,
          handler: async () => {
            executions += 1;
            return { ok: true as const, body: { executions } };
          },
        }]),
        close: () => undefined,
      };
    },
  });
  owners.push(owner);
  return {
    owner, test, startupFailure, beganCleanup, releaseCleanup,
    get factories() { return factories; },
    get cleanupCalls() { return cleanupCalls; },
    get executions() { return executions; },
  };
};

const listen = (server: Server): Promise<void> => new Promise((resolveListen, reject) => {
  server.once("error", reject);
  server.listen(endpoint.port, endpoint.host, resolveListen);
});

const close = (server: Server): Promise<void> => new Promise((resolveClose, reject) => {
  if (!server.listening) return resolveClose();
  server.close((error) => error === undefined ? resolveClose() : reject(error));
  server.closeAllConnections();
});

const requestJson = (
  path: string,
  method = "GET",
  headers: Record<string, string> = {},
  body?: Uint8Array | string,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: unknown }> =>
  new Promise((resolveResponse, reject) => {
    const request = httpRequest({
      host: endpoint.host,
      port: endpoint.port,
      path,
      method,
      headers: { Host: endpoint.hostHeader, ...headers },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        try {
          resolveResponse({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
          });
        } catch (error) { reject(error); }
      });
    });
    request.on("error", reject);
    request.end(body);
  });

const requestText = (
  path: string,
  method = "GET",
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> =>
  new Promise((resolveResponse, reject) => {
    const request = httpRequest({
      host: endpoint.host,
      port: endpoint.port,
      path,
      method,
      headers: { Host: endpoint.hostHeader, ...headers },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolveResponse({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    request.on("error", reject);
    request.end();
  });

const credentialAuthorization = async (path: string): Promise<string> =>
  `Bearer ${(await readFile(path, "utf8")).slice(0, -1)}`;

interface IndependentProofFields {
  readonly profileId: string;
  readonly ownerInstanceId: string;
  readonly configurationMac: string;
  readonly challenge: string;
  readonly ownerRevision: string;
  readonly packageName: string;
  readonly packageVersion: string;
  readonly controlProtocolVersion: string;
  readonly role: string;
  readonly phase: string;
}

// These expected compatibility values are independent of the proof implementation.
const independentPackage = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { name: string; version: string };
const independentBackendIdentity = {
  packageName: independentPackage.name, packageVersion: independentPackage.version,
  controlProtocolVersion: "1", role: "backend", phase: "running",
};

const independentProofPayload = (identity: IndependentProofFields): Uint8Array => {
  const fields = [
    identity.profileId,
    identity.ownerInstanceId,
    identity.configurationMac,
    identity.challenge,
    identity.ownerRevision,
    identity.packageName, identity.packageVersion, identity.controlProtocolVersion,
    identity.role, identity.phase,
  ].map((value) => Buffer.from(value, "utf8"));
  const bytes = Buffer.alloc(fields.reduce((sum, value) => sum + 4 + value.length, 0));
  let offset = 0;
  for (const field of fields) {
    bytes.writeUInt32BE(field.length, offset);
    offset += 4;
    field.copy(bytes, offset);
    offset += field.length;
  }
  return bytes;
};

const independentProof = (key: Uint8Array, identity: IndependentProofFields): string =>
  createHmac("sha256", key).update(independentProofPayload(identity)).digest("base64url");

const independentConfigurationMac = (
  credential: Uint8Array,
  configuration: RuntimeConfiguration,
  chainId: string,
): string => {
  const fields = [
    chainId,
    readConfiguredRpcEndpoint(configuration.rpc.endpoint).exactUri,
    independentWalletConnectProjectId,
  ].map((value) => Buffer.from(value, "utf8"));
  const payload = Buffer.alloc(fields.reduce((sum, value) => sum + 4 + value.length, 0));
  let offset = 0;
  for (const field of fields) {
    payload.writeUInt32BE(field.length, offset);
    offset += 4;
    field.copy(payload, offset);
    offset += field.length;
  }
  const key = hkdfSync(
    "sha256",
    credential,
    Buffer.alloc(0),
    Buffer.from("littlejohn/runtime-configuration/v1", "utf8"),
    32,
  );
  return createHmac("sha256", Buffer.from(key)).update(payload).digest("base64url");
};

const canonicalResponse = (
  response: ServerResponse, status: number, value: CanonicalJson,
  contentType = status >= 400 ? "application/problem+json" : "application/json",
): void => {
  const body = `${canonicalJsonStringify(value)}\n`;
  response.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  response.end(body);
};

const formattedJsonResponse = (response: ServerResponse, status: number, value: unknown): void => {
  const body = JSON.stringify(value, null, 2);
  response.writeHead(status, {
    "Content-Type": status >= 400 ? "application/problem+json" : "application/json",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  response.end(body);
};

interface ProcessWorkerSnapshot {
  readonly processId: number;
  readonly state: "stopped" | "starting" | "owner" | "deferred" | "stopping";
  readonly profileId: string;
  readonly credentialDigest: string;
  readonly applicationFactoryCalls: number;
  readonly recordedOwnerProcessId: number | null;
  readonly recordedOwnerRevision: string | null;
}

interface ProcessWorkerStartResult extends ProcessWorkerSnapshot {
  readonly outcome: "owner" | "deferred";
}

interface ProcessWorkerOperationResult extends ProcessWorkerSnapshot {
  readonly response: {
    readonly status: number;
    readonly body: unknown;
  };
}

interface ProcessWorkerResponse {
  readonly requestId: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: {
    readonly name?: unknown; readonly message?: unknown; readonly cause?: unknown;
    readonly processId?: unknown; readonly state?: unknown;
    readonly socketState?: unknown;
  };
}

const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

class ProcessWorker {
  readonly child: ChildProcess;
  readonly ready: Promise<void>;
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  readonly #pending = new Map<string, {
    readonly resolve: (value: unknown) => void;
    readonly reject: (error: Error) => void;
    readonly timer: NodeJS.Timeout;
  }>();
  #nextRequestId = 0;
  #stderr = "";
  #readySettled = false;
  #exited = false;

  private constructor(child: ChildProcess) {
    this.child = child;
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    this.ready = new Promise<void>((resolvePromise, rejectPromise) => {
      resolveReady = resolvePromise;
      rejectReady = rejectPromise;
    });
    let resolveExit!: (result: { readonly code: number | null; readonly signal: NodeJS.Signals | null }) => void;
    this.exited = new Promise((resolvePromise) => { resolveExit = resolvePromise; });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      this.#stderr = `${this.#stderr}${chunk.toString()}`.slice(-8_192);
    });
    child.on("message", (message: unknown) => {
      if (isObjectRecord(message) && message["ready"] === true) {
        if (!this.#readySettled) {
          this.#readySettled = true;
          resolveReady();
        }
        return;
      }
      if (!isObjectRecord(message) || typeof message["requestId"] !== "string" || typeof message["ok"] !== "boolean") {
        return;
      }
      const response = message as unknown as ProcessWorkerResponse;
      const pending = this.#pending.get(response.requestId);
      if (pending === undefined) return;
      clearTimeout(pending.timer);
      this.#pending.delete(response.requestId);
      if (response.ok) pending.resolve(response.result);
      else {
        const detail = typeof response.error?.message === "string"
          ? response.error.message
          : "Child process operation failed.";
        pending.reject(new Error(`${detail} (process=${String(response.error?.processId)}, ` +
          `state=${String(response.error?.state)})\n` +
          `Endpoint TCP metadata: ${String(response.error?.socketState)}\n` +
          `${this.#stderr.length === 0 ? "" : this.#stderr}`, {
          ...(typeof response.error?.cause === "string" ? { cause: new Error(response.error.cause) } : {}),
        }));
      }
    });
    child.once("error", (error) => {
      if (!this.#readySettled) {
        this.#readySettled = true;
        rejectReady(error);
      }
      this.#rejectPending(error);
    });
    child.once("exit", (code, signal) => {
      this.#exited = true;
      if (!this.#readySettled) {
        this.#readySettled = true;
        rejectReady(new Error(`Child process exited before readiness (${String(code)}/${String(signal)}).\n${this.#stderr}`));
      }
      this.#rejectPending(new Error(`Child process exited (${String(code)}/${String(signal)}).\n${this.#stderr}`));
      resolveExit({ code, signal });
    });
  }

  static async launch(path: string): Promise<ProcessWorker> {
    const worker = new ProcessWorker(fork(path, [String(endpoint.port)], {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      // Native TCP diagnostics contain no HTTP headers or control credential.
      env: { ...process.env, NODE_DEBUG: "net" },
    }));
    await worker.ready;
    return worker;
  }

  get diagnostics(): string {
    return `Process ${String(this.child.pid)} (exited: ${String(this.#exited)}):\n${this.#stderr}`;
  }

  request<Result>(command: Readonly<Record<string, unknown>>, timeout = 10_000): Promise<Result> {
    if (this.#exited || !this.child.connected) return Promise.reject(new Error("Child process is unavailable."));
    const requestId = `${process.pid}-${this.child.pid ?? "unknown"}-${this.#nextRequestId++}`;
    return new Promise<Result>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId);
        rejectPromise(new Error(`Child process request timed out.\n${this.#stderr}`));
      }, timeout);
      this.#pending.set(requestId, {
        resolve: (value) => resolvePromise(value as Result),
        reject: rejectPromise,
        timer,
      });
      this.child.send({ ...command, requestId }, (error) => {
        if (error === null) return;
        const pending = this.#pending.get(requestId);
        if (pending === undefined) return;
        clearTimeout(pending.timer);
        this.#pending.delete(requestId);
        pending.reject(error);
      });
    });
  }

  async killOwner(): Promise<void> {
    if (!this.#exited && !this.child.kill("SIGKILL")) throw new Error("Child process could not be killed.");
    const result = await this.exited;
    if (result.signal !== "SIGKILL" && process.platform !== "win32") {
      throw new Error(`Child process did not exit by SIGKILL (${String(result.code)}/${String(result.signal)}).`);
    }
  }

  async terminate(): Promise<void> {
    if (this.#exited) return;
    try { await this.request<null>({ command: "stop" }, 3_000); }
    catch {
      if (!this.#exited) this.child.kill("SIGKILL");
    }
    await Promise.race([
      this.exited,
      new Promise<void>((resolveTimeout) => setTimeout(resolveTimeout, 3_000)),
    ]);
    if (!this.#exited) this.child.kill("SIGKILL");
  }

  #rejectPending(error: Error): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
  }
}

const readProcessDatabase = (path: string): {
  readonly profileId: string;
  readonly ownerProcessId: number;
  readonly ownerRevision: string;
} => {
  const database = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const profile = database.prepare("SELECT profile_id AS profileId FROM local_profile WHERE singleton = 1").get() as {
      profileId: string;
    };
    const owner = database.prepare(
      "SELECT process_id AS processId, owner_revision AS ownerRevision FROM runtime_owner WHERE singleton = 1",
    ).get() as { processId: number; ownerRevision: string };
    return Object.freeze({
      profileId: profile.profileId,
      ownerProcessId: owner.processId,
      ownerRevision: owner.ownerRevision,
    });
  } finally { database.close(); }
};

describe.sequential("endpoint owner lifecycle and authenticated operations", () => {
  it("rejects hostile runtime method and body combinations before transport", async () => {
    const test = await fixture();
    const candidate = createReleasedRuntimeHttpOwner({ ...ownerTestOptions(test) });
    owners.push(candidate);
    const dispatchUntrusted = candidate.dispatchRuntimeRequest.bind(candidate) as unknown as
      (request: unknown) => ReturnType<RuntimeHttpOwner["dispatchRuntimeRequest"]>;

    await expect(dispatchUntrusted({
      requestClass: "local_control",
      method: "POST",
      path: ownerOperationPath,
    })).rejects.toThrow("POST runtime dispatch requests require a canonical JSON body.");
    for (const method of ["GET", "DELETE"] as const) {
      await expect(dispatchUntrusted({
        requestClass: "local_control",
        method,
        path: ownerOperationPath,
        body: {},
      })).rejects.toThrow("GET and DELETE runtime dispatch requests cannot contain a body.");
    }
  });

  it("elects one real process and performs one crash takeover under simultaneous demand", async () => {
    const directory = await mkdtemp(resolve(tmpdir(), "littlejohn-owner-processes-"));
    directories.push(directory);
    const paths = runtimePaths(directory);
    const workerPath = fileURLToPath(new URL("./http-owner-process-worker.ts", import.meta.url));
    const workers = await Promise.all([
      ProcessWorker.launch(workerPath),
      ProcessWorker.launch(workerPath),
      ProcessWorker.launch(workerPath),
    ]);
    processWorkers.push(...workers);

    const preparedStarts = await Promise.all(workers.map((worker) => worker.request<{ readonly processId: number }>({
      command: "prepare_start",
      dataDirectory: directory,
      now,
    })));
    expect(preparedStarts.map((prepared) => prepared.processId).sort((left, right) => left - right)).toEqual(
      workers.map((worker) => worker.child.pid as number).sort((left, right) => left - right),
    );
    const firstStartBarrier = Date.now() + 100;
    const startResults = await Promise.all(workers.map((worker) => worker.request<ProcessWorkerStartResult>({
      command: "release_start",
      notBeforeEpochMs: firstStartBarrier,
    }, 20_000)));
    expect(startResults.map((result) => result.outcome).sort()).toEqual(["deferred", "deferred", "owner"]);
    const initialOwnerIndex = startResults.findIndex((result) => result.outcome === "owner");
    expect(initialOwnerIndex).toBeGreaterThanOrEqual(0);
    const initialOwner = startResults[initialOwnerIndex] as ProcessWorkerStartResult;
    expect(startResults.map((result) => result.profileId)).toEqual([
      initialOwner.profileId,
      initialOwner.profileId,
      initialOwner.profileId,
    ]);
    expect(startResults.map((result) => result.credentialDigest)).toEqual([
      initialOwner.credentialDigest,
      initialOwner.credentialDigest,
      initialOwner.credentialDigest,
    ]);
    expect(startResults.map((result) => result.recordedOwnerProcessId)).toEqual([
      initialOwner.processId,
      initialOwner.processId,
      initialOwner.processId,
    ]);
    expect(startResults.map((result) => result.applicationFactoryCalls)).toEqual(
      startResults.map((result) => result.outcome === "owner" ? 1 : 0),
    );

    const credentialContent = await readFile(paths.controlCredential, "utf8");
    expect(credentialContent).toMatch(/^[A-Za-z0-9_-]{43}\n$/);
    const credentialDigest = createHash("sha256")
      .update(`Bearer ${credentialContent.slice(0, -1)}`, "utf8")
      .digest("hex");
    expect(credentialDigest).toBe(initialOwner.credentialDigest);
    const credentialIdentity = await exactFileIdentity(paths.controlCredential);
    const databaseIdentity = await exactFileIdentity(paths.database);
    const initialDatabase = readProcessDatabase(paths.database);
    expect(initialDatabase).toEqual({
      profileId: initialOwner.profileId,
      ownerProcessId: initialOwner.processId,
      ownerRevision: initialOwner.recordedOwnerRevision,
    });
    expect((await readdir(directory)).filter((entry) => entry.includes(".pending-"))).toEqual([]);
    await expect(lstat(paths.walletConnectDirectory)).rejects.toMatchObject({ code: "ENOENT" });

    await workers[initialOwnerIndex]?.killOwner();
    const survivingWorkers = workers.filter((_worker, index) => index !== initialOwnerIndex);
    const preparedOperations = await Promise.all(survivingWorkers.map((worker) =>
      worker.request<{ readonly processId: number; readonly state: string }>({ command: "prepare_operate" })));
    expect(preparedOperations.map((prepared) => prepared.processId).sort((left, right) => left - right)).toEqual(
      survivingWorkers.map((worker) => worker.child.pid as number).sort((left, right) => left - right),
    );
    expect(preparedOperations.map((prepared) => prepared.state)).toEqual(["deferred", "deferred"]);
    const takeoverBarrier = Date.now() + 100;
    const outcomes = await Promise.allSettled(survivingWorkers.map((worker) =>
      worker.request<ProcessWorkerOperationResult>({
        command: "release_operate",
        notBeforeEpochMs: takeoverBarrier,
      }, 20_000)));
    const failures = outcomes.flatMap((outcome) => outcome.status === "rejected" ? [outcome.reason as unknown] : []);
    if (failures.length > 0) {
      const snapshots = await Promise.allSettled(survivingWorkers.map((worker) =>
        worker.request<ProcessWorkerSnapshot>({ command: "inspect" })));
      // Vitest flattens AggregateError and omits its diagnostic message.
      throw new Error(
        `Concurrent takeover outcomes: ${JSON.stringify(outcomes)}\n` +
        `Surviving processes: ${JSON.stringify(snapshots)}\n` +
        survivingWorkers.map((worker) => worker.diagnostics).join("\n"),
        { cause: new AggregateError(failures, "Concurrent takeover failed.") });
    }
    const operationResults = outcomes.map((outcome) => {
      if (outcome.status !== "fulfilled") throw new Error("Takeover result was not settled successfully.");
      return outcome.value;
    });
    for (const result of operationResults) expect(result.response.status).toBe(200);
    const operationBodies = operationResults.map((result) => result.response.body as {
      readonly processId: number;
      readonly executionCount: number;
    });
    expect(new Set(operationBodies.map((body) => body.processId)).size).toBe(1);
    expect(operationBodies.map((body) => body.executionCount).sort((left, right) => left - right)).toEqual([1, 2]);
    const takeoverOwnerProcessId = operationBodies[0]?.processId;
    expect(typeof takeoverOwnerProcessId).toBe("number");
    expect(survivingWorkers.map((worker) => worker.child.pid)).toContain(takeoverOwnerProcessId);

    const finalSnapshots = await Promise.all(survivingWorkers.map((worker) =>
      worker.request<ProcessWorkerSnapshot>({ command: "inspect" })));
    expect(finalSnapshots.map((snapshot) => snapshot.state).sort()).toEqual(["deferred", "owner"]);
    expect(finalSnapshots.map((snapshot) => snapshot.recordedOwnerProcessId)).toEqual([
      takeoverOwnerProcessId,
      takeoverOwnerProcessId,
    ]);
    expect(finalSnapshots.map((snapshot) => snapshot.profileId)).toEqual([
      initialOwner.profileId,
      initialOwner.profileId,
    ]);
    expect(finalSnapshots.map((snapshot) => snapshot.credentialDigest)).toEqual([
      credentialDigest,
      credentialDigest,
    ]);
    expect(finalSnapshots.map((snapshot) => snapshot.applicationFactoryCalls).sort()).toEqual([0, 1]);
    const finalOwner = finalSnapshots.find((snapshot) => snapshot.state === "owner");
    expect(finalOwner?.processId).toBe(takeoverOwnerProcessId);

    expect(await exactFileIdentity(paths.controlCredential)).toEqual(credentialIdentity);
    expect(await exactFileIdentity(paths.database)).toEqual(databaseIdentity);
    expect(await readFile(paths.controlCredential, "utf8")).toBe(credentialContent);
    const finalDatabase = readProcessDatabase(paths.database);
    expect(finalDatabase.profileId).toBe(initialDatabase.profileId);
    expect(finalDatabase.ownerProcessId).toBe(takeoverOwnerProcessId);
    expect(BigInt(finalDatabase.ownerRevision)).toBe(BigInt(initialDatabase.ownerRevision) + 1n);
    expect((await readdir(directory)).filter((entry) => entry.includes(".pending-"))).toEqual([]);
    await expect(lstat(paths.walletConnectDirectory)).rejects.toMatchObject({ code: "ENOENT" });

    await Promise.all(survivingWorkers.map((worker) => worker.terminate()));
    const releaseProbe = createServer();
    servers.push(releaseProbe);
    await listen(releaseProbe);
    await close(releaseProbe);
  }, 45_000);

  it("produces the current owner proof from the exact independent BE32 vector", async () => {
    const key = new Uint8Array(32).fill(1);
    const test = await fixture(key);
    const owner = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
    });
    owners.push(owner);
    expect(await owner.start()).toBe("owner");
    const challenge = Buffer.alloc(32, 3).toString("base64url");
    const response = await requestJson("/api/v1/runtime-identity", "GET", { "Littlejohn-Identity-Challenge": challenge });
    expect(response.status).toBe(200);
    const identity = response.body as OwnerIdentity;
    const { proof, ...withoutProof } = identity;
    expect(proof).toBe(independentProof(key, withoutProof));
    expect(JSON.stringify(response.body)).not.toContain(Buffer.from(key).toString("base64url"));
  });

  it("defers only to an owner with byte-identical runtime configuration", async () => {
    const credentialBytes = new Uint8Array(32).fill(2);
    const test = await fixture(credentialBytes);
    const owner = createReleasedRuntimeHttpOwner({ ...ownerTestOptions(test) });
    owners.push(owner);
    expect(await owner.start()).toBe("owner");

    const configurations: readonly RuntimeConfiguration[] = [
      readRuntimeConfiguration({ LITTLEJOHN_MCP_RPC_URL: "https://rpc.example/alternate" }),
      readRuntimeConfiguration({ LITTLEJOHN_MCP_WALLETCONNECT_PROJECT_ID: "1".repeat(32) }),
    ];

    const compatibleDatabase = await ProductDatabase.open(test.paths.database, now);
    databases.push(compatibleDatabase);
    const compatible = createReleasedRuntimeHttpOwner({ ...ownerTestOptions(test, compatibleDatabase) });
    owners.push(compatible);
    expect(await compatible.start()).toBe("deferred");

    for (const configuration of configurations) {
      const database = await ProductDatabase.open(test.paths.database, now);
      databases.push(database);
      const candidate = createReleasedRuntimeHttpOwner({ ...ownerTestOptions(test, database, configuration) });
      owners.push(candidate);
      await expect(candidate.start()).rejects.toMatchObject({
        failure: { error: { code: "port_conflict" } },
      });
      expect(candidate.state).toBe("stopped");
    }
    const alternateChainId = parseEvmChainId("eip155:1");
    const alternateChainDatabase = await ProductDatabase.open(test.paths.database, now);
    databases.push(alternateChainDatabase);
    const alternateChain = createReleasedRuntimeHttpOwner({
      endpoint,
      ownerStore: alternateChainDatabase.ownerStore(),
      credential: test.credential,
      configurationMac: independentConfigurationMac(
        credentialBytes,
        test.configuration,
        alternateChainId,
      ) as never,
      now: () => now,
      onPortOwnershipAcquired: () => {
        alternateChainDatabase.configuredChainStore().insertConfiguredChainIfAbsent(alternateChainId);
      },
    });
    owners.push(alternateChain);
    await expect(alternateChain.start()).rejects.toMatchObject({
      failure: { error: { code: "port_conflict" } },
    });
    expect(alternateChain.state).toBe("stopped");
    const inspection = new Database(test.paths.database, { readonly: true });
    expect(inspection.prepare("SELECT chain_id AS chainId FROM chain ORDER BY chain_id").all())
      .toEqual([{ chainId: "eip155:4663" }]);
    inspection.close();
  });

  it("runs port ownership setup only for the owner and before application creation", async () => {
    const test = await fixture();
    const secondDatabase = await ProductDatabase.open(test.paths.database, now);
    databases.push(secondDatabase);
    const events: string[] = [];
    const ownerOptions = ownerTestOptions(test);
    const owner = createReleasedRuntimeHttpOwner({
      ...ownerOptions,
      onPortOwnershipAcquired: () => {
        events.push("ownership");
        expect(test.database.ownerStore().readOwner()).toMatchObject({
          configurationMac: test.configurationMac,
        });
        ownerOptions.onPortOwnershipAcquired();
      },
      applicationFactory: ({ routes }) => {
        events.push("application");
        return { routes, close: () => undefined };
      },
    });
    let deferredOwnershipCalls = 0;
    const peer = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test, secondDatabase),
      onPortOwnershipAcquired: () => { deferredOwnershipCalls += 1; },
    });
    owners.push(owner, peer);

    expect(await owner.start()).toBe("owner");
    expect(events).toEqual(["ownership", "application"]);
    expect(await peer.start()).toBe("deferred");
    expect(deferredOwnershipCalls).toBe(0);
  });

  it("closes the listener and never constructs the application when port ownership setup fails", async () => {
    const test = await fixture();
    const failure = new Error("configured chain insertion failed");
    let applicationCalls = 0;
    const owner = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
      onPortOwnershipAcquired: () => { throw failure; },
      applicationFactory: ({ routes }) => {
        applicationCalls += 1;
        return { routes, close: () => undefined };
      },
    });
    owners.push(owner);

    await expect(owner.start()).rejects.toBe(failure);
    expect(applicationCalls).toBe(0);
    expect(owner.state).toBe("stopped");
    const releaseProbe = createServer();
    servers.push(releaseProbe);
    await listen(releaseProbe);
    await close(releaseProbe);
  });

  it("serializes startup cleanup reentry and retries only resources not proven closed", async () => {
    const scope = createResourceOwnershipScope();
    const failure = new Error("first cleanup failed");
    let failingCalls = 0;
    let successfulCalls = 0;
    let reentered: Promise<void> | undefined;
    scope.resources.register({
      close(): void {
        failingCalls += 1;
        if (failingCalls === 1) throw failure;
      },
    });
    scope.resources.register({
      close(): void {
        successfulCalls += 1;
        reentered = scope.close();
      },
    });

    const first = scope.close();
    await expect(first).rejects.toBe(failure);
    expect(reentered).toBe(first);
    expect(failingCalls).toBe(1);
    expect(successfulCalls).toBe(1);
    expect(scope.empty).toBe(false);

    await expect(scope.close()).resolves.toBeUndefined();
    expect(failingCalls).toBe(2);
    expect(successfulCalls).toBe(1);
    expect(scope.empty).toBe(true);
  });

  it("keeps replacement ownership across active cleanup and retries only the replacement", async () => {
    const scope = createResourceOwnershipScope();
    let originalCloses = 0;
    let replacementCloses = 0;
    let unrelatedCloses = 0;
    let releaseOriginal!: () => void;
    let originalEntered!: () => void;
    const originalGate = new Promise<void>((resolveGate) => { releaseOriginal = resolveGate; });
    const entered = new Promise<void>((resolveEntered) => { originalEntered = resolveEntered; });
    const original = {
      async close(): Promise<void> {
        originalCloses += 1;
        originalEntered();
        await originalGate;
      },
    };
    const registration = scope.resources.register(original);
    scope.resources.register({ close(): void { unrelatedCloses += 1; } });

    const firstClose = scope.close();
    await entered;
    registration.replace(original, { close(): void { replacementCloses += 1; } });
    expect(() => registration.transfer()).toThrow(
      "Owned resource registration is unavailable.",
    );
    releaseOriginal();
    await firstClose;

    expect(originalCloses).toBe(1);
    expect(unrelatedCloses).toBe(1);
    expect(replacementCloses).toBe(0);
    expect(scope.empty).toBe(false);
    await scope.close();
    expect(originalCloses).toBe(1);
    expect(unrelatedCloses).toBe(1);
    expect(replacementCloses).toBe(1);
    expect(scope.empty).toBe(true);
  });

  it("retains a replacement and its dependencies when the replaced cleanup fails", async () => {
    const scope = createResourceOwnershipScope();
    const events: string[] = [];
    let releaseOriginal!: () => void;
    let originalEntered!: () => void;
    const originalGate = new Promise<void>((resolveGate) => { releaseOriginal = resolveGate; });
    const entered = new Promise<void>((resolveEntered) => { originalEntered = resolveEntered; });
    scope.resources.register({ close(): void { events.push("dependency:close"); } });
    const original = {
      async close(): Promise<void> {
        events.push("original:close");
        originalEntered();
        await originalGate;
        throw new Error("original cleanup failed");
      },
    };
    const registration = scope.resources.register(original);

    const first = scope.close();
    await entered;
    registration.replace(original, { close(): void { events.push("replacement:close"); } });
    releaseOriginal();
    await expect(first).rejects.toThrow("original cleanup failed");
    expect(events).toEqual(["original:close"]);

    scope.seal();
    await scope.close();
    expect(events).toEqual(["original:close", "replacement:close", "dependency:close"]);
  });

  it("seals acquisition ownership and cannot revive a closed registration", async () => {
    const scope = createResourceOwnershipScope();
    let closes = 0;
    const original = { close(): void { closes += 1; } };
    const registration = scope.resources.register(original);
    scope.seal();
    expect(scope.sealed).toBe(true);
    expect(() => scope.resources.register({ close(): void {} })).toThrow("scope is sealed");
    expect(() => registration.replace(original, { close(): void {} }))
      .toThrow("registration is unavailable");
    expect(() => registration.transfer()).toThrow("registration is unavailable");
    await scope.close();
    expect(closes).toBe(1);
    expect(scope.empty).toBe(true);
    expect(() => registration.replace(original, { close(): void {} }))
      .toThrow("registration is unavailable");
  });

  it("rejects duplicate identity and close-getter reentry without changing ownership", async () => {
    const duplicateScope = createResourceOwnershipScope();
    let duplicateCloses = 0;
    const duplicate = { close(): void { duplicateCloses += 1; } };
    duplicateScope.resources.register(duplicate);
    expect(() => duplicateScope.resources.register(duplicate)).toThrow("already registered");
    duplicateScope.seal();
    await duplicateScope.close();
    expect(duplicateCloses).toBe(1);

    const registerScope = createResourceOwnershipScope();
    expect(() => registerScope.resources.register({
      get close(): () => void {
        registerScope.seal();
        return () => undefined;
      },
    })).toThrow("mutation is active");
    expect(registerScope.sealed).toBe(false);
    expect(registerScope.empty).toBe(true);

    const replaceScope = createResourceOwnershipScope();
    let originalCloses = 0;
    let replacementCloses = 0;
    const original = { close(): void { originalCloses += 1; } };
    const registration = replaceScope.resources.register(original);
    expect(() => registration.replace(original, {
      get close(): () => void {
        registration.transfer();
        return () => { replacementCloses += 1; };
      },
    })).toThrow("mutation is active");
    expect(replaceScope.size).toBe(1);
    replaceScope.seal();
    await replaceScope.close();
    expect(originalCloses).toBe(1);
    expect(replacementCloses).toBe(0);
  });

  it("rejects a replacement for a different resource without losing ownership", async () => {
    const scope = createResourceOwnershipScope();
    const events: string[] = [];
    const original = { close(): void { events.push("original:close"); } };
    const unrelated = { close(): void { events.push("unrelated:close"); } };
    const replacement = { close(): void { events.push("replacement:close"); } };
    const registration = scope.resources.register(original);

    expect(() => registration.replace(unrelated, replacement))
      .toThrow("does not own the expected resource");
    scope.seal();
    await scope.close();

    expect(events).toEqual(["original:close"]);
  });

  it("closes acquired dependencies in reverse order and retains earlier dependencies after failure", async () => {
    const scope = createResourceOwnershipScope();
    const events: string[] = [];
    let dependentCalls = 0;
    scope.resources.register({ close(): void { events.push("dependency:close"); } });
    scope.resources.register({
      close(): void {
        events.push("dependent:close");
        dependentCalls += 1;
        if (dependentCalls === 1) throw new Error("dependent close failed");
      },
    });
    scope.seal();

    await expect(scope.close()).rejects.toThrow("dependent close failed");
    expect(events).toEqual(["dependent:close"]);
    await scope.close();
    expect(events).toEqual(["dependent:close", "dependent:close", "dependency:close"]);
  });

  it("keeps the application and endpoint owned until a failed shutdown is retried", async () => {
    const test = await fixture();
    const peerDatabase = await ProductDatabase.open(test.paths.database, now);
    databases.push(peerDatabase);
    const closeFailure = new Error("application close failed");
    let closeCalls = 0;
    const owner = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
      applicationFactory: ({ routes }) => ({
        routes,
        close(): void {
          closeCalls += 1;
          if (closeCalls === 1) throw closeFailure;
        },
      }),
    });
    const peer = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test, peerDatabase),
    });
    owners.push(owner, peer);
    await owner.start();

    const first = owner.stop();
    expect(owner.stop()).toBe(first);
    await expect(first).rejects.toBe(closeFailure);
    expect(owner.state).toBe("stopping");
    expect(closeCalls).toBe(1);
    await expect(owner.openOwnerSession()).rejects.toMatchObject({ failure: { error: { code: "request_aborted" } } });
    await expect(owner.dispatchRuntimeRequest({
      requestClass: "public_read", method: "GET", path: "/api/v1/dispatch-example",
    })).rejects.toMatchObject({ failure: { error: { code: "request_aborted" } } });
    await expect(peer.start()).resolves.toBe("deferred");
    expect(peer.state).toBe("deferred");

    const retry = owner.stop();
    expect(retry).not.toBe(first);
    await retry;
    expect(closeCalls).toBe(2);
    expect(owner.state).toBe("stopped");

    const releaseProbe = createServer();
    servers.push(releaseProbe);
    await listen(releaseProbe);
    await close(releaseProbe);
  });

  it("proves not-ready identity after SQLite closes and continues a surviving caller after release", async () => {
    const test = await fixture(new Uint8Array(32).fill(41));
    const peerDatabase = await ProductDatabase.open(test.paths.database, now);
    databases.push(peerDatabase);
    let release!: () => void;
    let beginShutdown!: () => void;
    const draining = new Promise<void>((resolve) => { beginShutdown = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let executions = 0;
    let factoryCalls = 0;
    const owner = new RuntimeHttpOwner({
      ...ownerTestOptions(test),
      applicationFactory: ({ routes }) => ({
        routes,
        close: () => undefined,
        async shutdown() {
          test.database.close();
          beginShutdown();
          await pending;
          return runtimeReleased;
        },
      }),
    });
    const peer = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test, peerDatabase),
      applicationFactory: ({ routes }) => {
        factoryCalls += 1;
        return {
          routes: routes.extend([{
            method: "GET", pathPattern: ownerOperationPath, mutation: "none", successStatus: 200,
            handler: async () => ({ ok: true, body: { executions: ++executions } }),
          }]),
          close: () => undefined,
        };
      },
    });
    owners.push(owner, peer);
    await owner.start();
    const stopping = owner.stop();
    await draining;
    const challenge = Buffer.alloc(32, 42).toString("base64url");
    const identity = await requestJson(ownerIdentityPath, "GET", { "Littlejohn-Identity-Challenge": challenge });
    expect(identity.status).toBe(503);
    expect(identity.headers["content-type"]).toBe("application/json");
    expect(identity.headers["cache-control"]).toBe("no-store");
    const { proof, ...fields } = identity.body as OwnerIdentity;
    expect(proof).toBe(independentProof(new Uint8Array(32).fill(41), fields));
    expect(fields.challenge).toBe(challenge);
    await expect(peer.start()).resolves.toBe("deferred");

    let observedWaiting!: () => void;
    const waiting = new Promise<void>((resolve) => { observedWaiting = resolve; });
    const emit = Server.prototype.emit;
    const observing = vi.spyOn(Server.prototype, "emit").mockImplementation(function (this: Server, event: string | symbol, ...args: unknown[]) {
      if (event === "request" && (args[0] as IncomingMessage).url === ownerIdentityPath) observedWaiting();
      return Reflect.apply(emit, this, [event, ...args]) as boolean;
    });
    const caller = new AbortController();
    const cancelled = peer.openOwnerSession(caller.signal).then(
      () => { throw new Error("Canceled session was returned."); },
      (error: unknown) => error,
    );
    const continuing = peer.dispatchRuntimeRequest({
      requestClass: "local_control", method: "GET", path: ownerOperationPath,
    });
    try {
      await waiting;
      expect(executions).toBe(0);
      expect(factoryCalls).toBe(0);
      caller.abort();
      expect(await cancelled).toMatchObject({ failure: { error: { code: "request_aborted" } } });
      release();
      await stopping;
      expect(await continuing).toEqual({ status: 200, body: { executions: 1 } });
      expect(factoryCalls).toBe(1);
      expect(peer.state).toBe("owner");
    } finally {
      observing.mockRestore();
      release();
      await Promise.allSettled([stopping, continuing, cancelled]);
    }
  });

  it("cleans a canceled late listener and admits the next explicit demand without a Runtime stop", async () => {
    const test = await fixture();
    let setups = 0;
    let factories = 0;
    const candidate = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
      onPortOwnershipAcquired: () => {
        setups += 1;
        return ownerTestOptions(test).onPortOwnershipAcquired();
      },
      applicationFactory: ({ routes }) => { factories += 1; return { routes, close: () => undefined }; },
    });
    owners.push(candidate);
    const listenNormally = Server.prototype.listen;
    let beginListen!: () => void;
    const began = new Promise<void>((resolve) => { beginListen = resolve; });
    let releaseListen!: () => void;
    const listening = vi.spyOn(Server.prototype, "listen").mockImplementationOnce(function (this: Server, ...args) {
      let released = false;
      releaseListen = () => {
        if (released) return;
        released = true;
        Reflect.apply(listenNormally, this, args);
      };
      beginListen();
      return this;
    });
    const caller = new AbortController();
    const opening = candidate.openOwnerSession(caller.signal);
    const cancelled = expect(opening).rejects.toMatchObject({ failure: { error: { code: "request_aborted" } } });
    let next: Promise<import("../../src/runtime/owner-session.js").RuntimeOwnerSession> | undefined;
    try {
      await began;
      caller.abort();
      await cancelled;
      expect(setups).toBe(0);
      expect(factories).toBe(0);
      const waitingCaller = new AbortController();
      const waiting = candidate.openOwnerSession(waitingCaller.signal);
      const cancelledWaiting = expect(waiting).rejects.toMatchObject({ failure: { error: { code: "request_aborted" } } });
      waitingCaller.abort();
      await cancelledWaiting;
      // A new demand joins cleanup, rather than reopening over the old socket.
      next = candidate.openOwnerSession();
      releaseListen();
      const session = await next;
      try {
        expect(session.usable).toBe(true);
        expect(candidate.state).toBe("owner");
        expect(setups).toBe(1);
        expect(factories).toBe(1);
        expect(test.database.ownerStore().readOwner()?.ownerRevision).toBe("1");
      } finally { await session.close(); }
    } finally {
      listening.mockRestore();
      releaseListen?.();
      const settled = await Promise.allSettled([opening, ...(next === undefined ? [] : [next])]);
      for (const result of settled) if (result.status === "fulfilled") await result.value.close();
    }
  });

  it("admits new dispatch and session callers after startup cleanup has begun", async () => {
    const test = await startupCleanupFixture();
    const opening = expect(test.owner.openOwnerSession()).rejects.toMatchObject({
      failure: { error: { code: "runtime_state_unavailable" } },
    });
    await test.beganCleanup;
    const dispatch = test.owner.dispatchRuntimeRequest({
      requestClass: "public_read", method: "GET", path: "/api/v1/cleanup-example",
    });
    const session = test.owner.openOwnerSession();
    const outcomes = Promise.allSettled([dispatch, session] as const);
    try {
      expect(test.owner.state).toBe("stopping");
      const cancelledCaller = new AbortController();
      const cancelled = test.owner.openOwnerSession(cancelledCaller.signal);
      const cancellation = expect(cancelled).rejects.toMatchObject({ failure: { error: { code: "request_aborted" } } });
      cancelledCaller.abort();
      await cancellation;
      expect(await requestJson("/api/v1/cleanup-example")).toMatchObject({
        body: { code: "runtime_state_unavailable" },
      });
      expect(test.factories).toBe(1);
      expect(test.executions).toBe(0);
      test.releaseCleanup();
      await opening;
      const [read, opened] = await outcomes;
      expect(read).toEqual({ status: "fulfilled", value: { status: 200, body: { executions: 1 } } });
      expect(opened.status).toBe("fulfilled");
      if (opened.status !== "fulfilled") throw opened.reason;
      expect(opened.value.usable).toBe(true);
      expect(opened.value.identity.ownerRevision).toBe("2");
      expect(test.factories).toBe(2);
      expect(test.cleanupCalls).toBe(1);
    } finally {
      test.releaseCleanup();
      await opening;
      const [, opened] = await outcomes;
      if (opened.status === "fulfilled") await opened.value.close();
    }
  });

  it("admits new callers while closing a canceled listener that opened late", async () => {
    const test = await fixture();
    let setups = 0;
    const candidate = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
      onPortOwnershipAcquired: () => {
        setups += 1;
        return ownerTestOptions(test).onPortOwnershipAcquired();
      },
      applicationFactory: ({ routes }) => ({
        routes: routes.extend([{
          method: "GET", pathPattern: "/api/v1/cleanup-example", mutation: "none", successStatus: 200,
          handler: async () => ({ ok: true as const, body: { released: true } }),
        }]),
        close: () => undefined,
      }),
    });
    owners.push(candidate);
    const listenNormally = Server.prototype.listen;
    const closeNormally = Server.prototype.close;
    let beginListen!: () => void;
    let releaseListen!: () => void;
    let beginClose!: () => void;
    let releaseClose!: () => void;
    const beganListen = new Promise<void>((resolveListen) => { beginListen = resolveListen; });
    const beganClose = new Promise<void>((resolveClose) => { beginClose = resolveClose; });
    const listening = vi.spyOn(Server.prototype, "listen").mockImplementationOnce(function (this: Server, ...args) {
      let released = false;
      releaseListen = () => {
        if (released) return;
        released = true;
        Reflect.apply(listenNormally, this, args);
      };
      beginListen();
      return this;
    });
    const closing = vi.spyOn(Server.prototype, "close").mockImplementationOnce(function (this: Server, ...args) {
      let released = false;
      releaseClose = () => {
        if (released) return;
        released = true;
        Reflect.apply(closeNormally, this, args);
      };
      beginClose();
      return this;
    });
    const caller = new AbortController();
    const opening = expect(candidate.openOwnerSession(caller.signal)).rejects.toMatchObject({
      failure: { error: { code: "request_aborted" } },
    });
    let outcomes: Promise<[PromiseSettledResult<RuntimeDispatchResponse>, PromiseSettledResult<RuntimeOwnerSession>]> | undefined;
    try {
      await beganListen;
      caller.abort();
      await opening;
      releaseListen();
      await beganClose;
      expect(candidate.state).toBe("stopping");
      outcomes = Promise.allSettled([
        candidate.dispatchRuntimeRequest({ requestClass: "public_read", method: "GET", path: "/api/v1/cleanup-example" }),
        candidate.openOwnerSession(),
      ] as const);
      expect(setups).toBe(0);
      releaseClose();
      const [read, session] = await outcomes;
      expect(read).toEqual({ status: "fulfilled", value: { status: 200, body: { released: true } } });
      expect(session.status).toBe("fulfilled");
      if (session.status !== "fulfilled") throw session.reason;
      expect(session.value.usable).toBe(true);
      expect(session.value.identity.ownerRevision).toBe("1");
      expect(setups).toBe(1);
    } finally {
      releaseListen?.();
      releaseClose?.();
      await opening;
      if (outcomes !== undefined) {
        const [, session] = await outcomes;
        if (session.status === "fulfilled") await session.value.close();
      }
      listening.mockRestore();
      closing.mockRestore();
    }
  });

  it.each(["cleanup_failure", "process_terminal"] as const)("keeps new callers unavailable after %s during startup cleanup", async (kind) => {
    const cleanupFailure = kind === "process_terminal" ? requireProcessTermination() : new Error("cleanup failed");
    const test = await startupCleanupFixture(cleanupFailure);
    const listenNormally = Server.prototype.listen;
    let retainedServer!: Server;
    const listening = vi.spyOn(Server.prototype, "listen").mockImplementationOnce(function (this: Server, ...args) {
      retainedServer = this;
      servers.push(this);
      return Reflect.apply(listenNormally, this, args);
    });
    const opening = test.owner.start().then(() => undefined, (error: unknown) => error);
    await test.beganCleanup;
    const unavailable = Promise.all([
      expect(test.owner.openOwnerSession()).rejects.toMatchObject({ failure: { error: { code: "runtime_state_unavailable" } } }),
      expect(test.owner.dispatchRuntimeRequest({
        requestClass: "public_read", method: "GET", path: "/api/v1/cleanup-example",
      })).rejects.toMatchObject({ failure: { error: { code: "runtime_state_unavailable" } } }),
    ]);
    try {
      test.releaseCleanup();
      const startupFailure = await opening;
      if (kind === "process_terminal") expect(startupFailure).toBe(test.startupFailure);
      else expect(startupFailure).toMatchObject({ errors: [test.startupFailure, cleanupFailure] });
      await unavailable;
      await expect(test.owner.openOwnerSession()).rejects.toMatchObject({ failure: { error: { code: "runtime_state_unavailable" } } });
      expect(retainedServer.listening).toBe(true);
      expect(test.owner.state).toBe("stopping");
      expect(test.factories).toBe(1);
      expect(test.cleanupCalls).toBe(1);
      expect(test.executions).toBe(0);
      if (kind === "process_terminal") {
        await expect(test.owner.stop()).resolves.toEqual({ kind: "process_terminal" });
        expect(retainedServer.listening).toBe(true);
        expect(test.cleanupCalls).toBe(1);
      }
    } finally {
      test.releaseCleanup();
      await Promise.allSettled([opening, unavailable]);
      listening.mockRestore();
    }
  });

  it("preserves an explicit Runtime stop while internal cleanup releases its resources", async () => {
    const test = await startupCleanupFixture();
    const opening = expect(test.owner.start()).rejects.toBe(test.startupFailure);
    await test.beganCleanup;
    const cancelled = Promise.all([
      expect(test.owner.openOwnerSession()).rejects.toMatchObject({ failure: { error: { code: "request_aborted" } } }),
      expect(test.owner.dispatchRuntimeRequest({
        requestClass: "public_read", method: "GET", path: "/api/v1/cleanup-example",
      })).rejects.toMatchObject({ failure: { error: { code: "request_aborted" } } }),
    ]);
    const stopping = test.owner.stop();
    try {
      await cancelled;
      expect(test.factories).toBe(1);
      expect(test.executions).toBe(0);
      test.releaseCleanup();
      await opening;
      await expect(stopping).resolves.toEqual({ kind: "released" });
      expect(test.owner.state).toBe("stopped");
      expect(test.factories).toBe(1);
    } finally {
      test.releaseCleanup();
      await Promise.allSettled([opening, cancelled, stopping]);
    }
  });

  it("admits only authenticated exact management resources before application readiness and during drain", async () => {
    const test = await fixture();
    let releaseStartup!: () => void;
    let releaseDrain!: () => void;
    const startup = new Promise<void>(resolve => { releaseStartup = resolve; });
    const drain = new Promise<void>(resolve => { releaseDrain = resolve; });
    let shutdown: Promise<RuntimeShutdownOutcome> | undefined;
    let closed = 0;
    const owner = createReleasedRuntimeHttpOwner({ ...ownerTestOptions(test),
      onShutdownRequested: () => { shutdown ??= owner.stop(); },
      applicationFactory: async ({ routes }) => {
        await startup;
        return { routes, close: async () => { closed += 1; await drain; } };
      },
    });
    owners.push(owner);
    const starting = owner.startExclusive();
    const startResult = starting.then(value => ({ value }), error => ({ error }));
    const statusPath = "/api/v1/internal/control/runtime/status";
    const stopPath = "/api/v1/internal/control/runtime/shutdown";
    const auth = { Authorization: await credentialAuthorization(test.paths.controlCredential) };
    try {
      await vi.waitFor(async () => { expect((await requestJson(statusPath, "GET", auth)).status).toBe(200); });
      const initial = await requestJson(statusPath, "GET", auth);
      expect(initial.body).toMatchObject({ phase: "starting" });
      const target = (initial.body as { target: Record<string, string> }).target;
      expect((await requestJson(statusPath)).status).toBe(401);
      expect((await requestJson(statusPath, "GET", { ...auth, Origin: "https://foreign.invalid" })).status).toBe(403);
      expect((await requestJson(statusPath + "?other=1", "GET", auth)).status).toBe(400);
      expect((await requestJson(ownerOperationPath, "GET", auth)).status).toBe(503);
      const stop = (value: Record<string, string>) => {
        const body = JSON.stringify(value);
        return requestJson(stopPath, "POST", { ...auth, "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) }, body);
      };
      expect((await stop({ ...target, ownerRevision: String(BigInt(target["ownerRevision"]!) + 1n) })).status).toBe(409);
      expect(shutdown).toBeUndefined();
      expect((await stop(target)).body).toEqual({ status: "stopping", target });
      expect((await requestJson(statusPath, "GET", auth)).body).toMatchObject({ phase: "stopping", target });
      // Repeated admission observes the same stop, without a second drain.
      expect((await stop(target)).body).toEqual({ status: "stopping", target });
      releaseStartup();
      await vi.waitFor(() => { expect(closed).toBe(1); });
      expect((await requestJson(statusPath, "GET", auth)).body).toMatchObject({ phase: "stopping", target });
      releaseDrain();
      await expect(shutdown).resolves.toEqual(runtimeReleased);
      expect("error" in await startResult).toBe(true);
      expect(closed).toBe(1);
    } finally {
      releaseStartup(); releaseDrain();
      await Promise.allSettled([startResult, ...(shutdown ? [shutdown] : [])]);
    }
  });

  it("shares the original not-ready deadline and independently bounded retry schedule", async () => {
    const key = new Uint8Array(32).fill(43);
    const test = await fixture(key);
    const record = test.database.ownerStore().publishOwner(
      Buffer.alloc(16, 44).toString("base64url"), test.configurationMac, now,
    );
    const probes: number[] = [];
    const authorizations: string[] = [];
    let operationRequests = 0;
    let lateOutcome: Promise<PromiseSettledResult<unknown>> | undefined;
    const compatible = createServer((request, response) => {
      if (typeof request.headers.authorization === "string") authorizations.push(request.headers.authorization);
      if (classifyRawPeerRequest(request) !== "identity") {
        operationRequests += 1;
        return rejectRawPeerRequest(response);
      }
      if (retryClock.now !== undefined) probes.push(retryClock.now);
      if (retryClock.now === 511) lateOutcome = candidate.openOwnerSession().then(
        (value) => ({ status: "fulfilled", value }),
        (reason: unknown) => ({ status: "rejected", reason }),
      );
      const fields = {
        ...independentBackendIdentity, phase: "starting",
        profileId: record.profileId, ownerInstanceId: record.ownerInstanceId,
        configurationMac: record.configurationMac, ownerRevision: record.ownerRevision,
        challenge: request.headers["littlejohn-identity-challenge"] as string,
      };
      canonicalResponse(response, 503, { ...fields, proof: independentProof(key, fields) } as unknown as CanonicalJson, "application/json");
    });
    servers.push(compatible);
    await listen(compatible);
    const candidate = createReleasedRuntimeHttpOwner(ownerTestOptions(test));
    owners.push(candidate);
    await expect(candidate.start()).resolves.toBe("deferred");
    retryClock.now = 0;
    retryClock.earlyWake = true;
    vi.spyOn(performance, "now").mockImplementation(() => retryClock.now ?? 0);
    const outcomes = await Promise.allSettled([
      candidate.openOwnerSession(),
      candidate.dispatchRuntimeRequest({ requestClass: "local_control", method: "GET", path: ownerOperationPath }),
    ]);
    expect(lateOutcome).toBeDefined();
    expect([...outcomes, await lateOutcome]).toEqual(Array.from({ length: 3 }, () => ({
      status: "rejected", reason: expect.objectContaining({
        failure: expect.objectContaining({ error: expect.objectContaining({ code: "runtime_state_unavailable" }) }),
      }),
    })));
    // Literal times follow the independently specified geometric minimum,
    // not a schedule copied from the owning implementation.
    expect(probes).toEqual([0, 1, 3, 7, 15, 31, 63, 127, 255, 511, 1_023]);
    expect(retryClock.waits).toEqual([1, 2, 4, 8, 16, 8, 32, 64, 128, 256, 512, 977]);
    expect(operationRequests).toBe(0);
    expect(authorizations).toEqual([]);
    expect(candidate.state).toBe("deferred");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(probes).toHaveLength(11);
    retryClock.now = undefined;
  });

  it.each(["start", "dispatch"] as const)("bounds zero-byte transport retries for %s and releases every socket", async (entry) => {
    const test = await fixture();
    let probes = 0;
    const sockets = new Set<Socket>();
    const unavailable = createServer((request) => {
      probes += 1;
      expect(request.headers.authorization).toBeUndefined();
      expect(request.url).toBe(ownerIdentityPath);
      request.socket.destroy();
    });
    unavailable.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    servers.push(unavailable);
    await listen(unavailable);
    const candidate = createReleasedRuntimeHttpOwner(ownerTestOptions(test));
    owners.push(candidate);
    retryClock.now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => retryClock.now ?? 0);
    await expect(entry === "start" ? candidate.start() : candidate.dispatchRuntimeRequest({
      requestClass: "local_control", method: "GET", path: ownerOperationPath,
    })).rejects.toMatchObject({ failure: { error: { code: "runtime_state_unavailable" } } });
    expect(probes).toBe(entry === "start" ? 11 : 12);
    expect(candidate.state).toBe("stopped");
    const before = probes;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(probes).toBe(before);
    await close(unavailable);
    expect(sockets.size).toBe(0);
    retryClock.now = undefined;
  });

  it.each(["garbage", "partial", "truncated"] as const)("rejects received %s identity protocol bytes without retrying", async (kind) => {
    const test = await fixture();
    let probes = 0;
    const foreign = createServer();
    const sockets = new Set<Socket>();
    foreign.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.once("data", () => {
        probes += 1;
        const bytes = kind === "garbage" ? "this is not HTTP\r\n"
          : kind === "partial" ? "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
            : "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\nCache-Control: no-store\r\n\r\n{";
        socket.end(bytes);
      });
    });
    servers.push(foreign);
    await listen(foreign);
    const candidate = createReleasedRuntimeHttpOwner(ownerTestOptions(test));
    owners.push(candidate);
    try {
      await expect(candidate.start()).rejects.toMatchObject({ failure: { error: { code: "port_conflict" } } });
      expect(probes).toBe(1);
      expect(candidate.state).toBe("stopped");
    } finally { for (const socket of sockets) socket.destroy(); }
  });

  it("installs the shared stop promise before synchronous abort listeners can reenter", async () => {
    const test = await fixture();
    let owner!: RuntimeHttpOwner;
    let reentered: Promise<RuntimeShutdownOutcome> | undefined;
    let closeCalls = 0;
    owner = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
      applicationFactory: ({ routes, signal }) => {
        signal.addEventListener("abort", () => { reentered = owner.stop(); }, { once: true });
        return { routes, close: () => { closeCalls += 1; } };
      },
    });
    owners.push(owner);
    await owner.start();

    const stopping = owner.stop();
    await stopping;
    expect(reentered).toBe(stopping);
    expect(closeCalls).toBe(1);
  });

  it("requires the exact application-close permit before releasing the endpoint", async () => {
    const test = await fixture();
    const owner = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
    });
    owners.push(owner);
    await owner.start();

    await expect(owner.releaseListener({ generation: 0 } as never)).rejects.toMatchObject({
      failure: { error: { code: "state_conflict" } },
    });
    expect(owner.state).toBe("owner");

    const closing = owner.closeApplication();
    expect(owner.closeApplication()).toBe(closing);
    const shutdown = await closing;
    expect(shutdown.outcome).toBe(runtimeReleased);
    if (!("permit" in shutdown)) throw new Error("Released owner did not issue a listener permit.");
    const permit = shutdown.permit;
    expect(owner.state).toBe("stopping");
    const releasing = owner.releaseListener(permit);
    expect(owner.releaseListener(permit)).toBe(releasing);
    await expect(owner.releaseListener({ generation: permit.generation } as never)).rejects.toMatchObject({
      failure: { error: { code: "state_conflict" } },
    });
    await releasing;
    expect(owner.state).toBe("stopped");
  });

  it("seals the startup registry when application production completes", async () => {
    const test = await fixture();
    let retainedRegistry!: RuntimeApplicationContext["startupResources"];
    const owner = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
      applicationFactory: ({ routes, startupResources }) => {
        retainedRegistry = startupResources;
        return { routes, close: () => undefined };
      },
    });
    owners.push(owner);
    await owner.start();

    expect(() => retainedRegistry.register({ close(): void {} })).toThrow("scope is sealed");
    await owner.stop();
  });

  it("rejects an application that leaves startup ownership behind and closes every retained resource", async () => {
    const test = await fixture();
    const events: string[] = [];
    const owner = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
      applicationFactory: ({ routes, startupResources }) => {
        startupResources.register({ close(): void { events.push("startup:close"); } });
        return { routes, close: () => { events.push("application:close"); } };
      },
    });
    owners.push(owner);

    await expect(owner.start()).rejects.toThrow("retained startup resources");
    expect(events).toEqual(["application:close", "startup:close"]);
    expect(owner.state).toBe("stopped");
  });

  it("keeps the listener owned when startup cleanup fails and retries only unreleased resources", async () => {
    const test = await fixture();
    const peerDatabase = await ProductDatabase.open(test.paths.database, now);
    databases.push(peerDatabase);
    const cleanupFailure = new Error("application cleanup failed");
    let applicationCloseCalls = 0;
    let dependencyCloseCalls = 0;
    const owner = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
      applicationFactory: ({ routes, startupResources }) => {
        startupResources.register({ close: () => { dependencyCloseCalls += 1; } });
        return {
          routes,
          close(): void {
            applicationCloseCalls += 1;
            if (applicationCloseCalls === 1) throw cleanupFailure;
          },
        };
      },
    });
    const peer = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test, peerDatabase),
    });
    owners.push(owner, peer);

    const startupFailure = await owner.start().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(startupFailure).toBeInstanceOf(AggregateError);
    if (!(startupFailure instanceof AggregateError)) throw startupFailure;
    expect(startupFailure.errors).toEqual([
      expect.objectContaining({ message: "HTTP owner application retained startup resources." }),
      cleanupFailure,
    ]);
    expect(applicationCloseCalls).toBe(1);
    expect(dependencyCloseCalls).toBe(1);
    expect(owner.state).toBe("stopping");
    await expect(peer.start()).resolves.toBe("deferred");

    await owner.stop();
    expect(applicationCloseCalls).toBe(2);
    expect(dependencyCloseCalls).toBe(1);
    expect(owner.state).toBe("stopped");
  });

  it("does not close the same application twice when a factory registers and returns it", async () => {
    const test = await fixture();
    let closeCalls = 0;
    const owner = new RuntimeHttpOwner({
      ...ownerTestOptions(test),
      applicationFactory: ({ routes, startupResources }) => {
        const application = {
          routes,
          shutdown: async () => { closeCalls += 1; return runtimeReleased; },
          close: () => { closeCalls += 1; },
        };
        startupResources.register(application);
        return application;
      },
    });
    owners.push(owner);

    await expect(owner.start()).rejects.toThrow("already registered");
    expect(closeCalls).toBe(1);
    expect(owner.state).toBe("stopped");
  });

  it("classifies EADDRINUSE only when the endpoint listen itself fails", async () => {
    const test = await fixture();
    const applicationFailure = Object.assign(new Error("application startup failed"), { code: "EADDRINUSE" });
    const owner = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
      applicationFactory: () => { throw applicationFailure; },
    });
    owners.push(owner);

    await expect(owner.start()).rejects.toBe(applicationFailure);
    expect(owner.state).toBe("stopped");
  });

  it("aborts and awaits initial deferred-owner authentication during stop", async () => {
    const test = await fixture();
    test.database.ownerStore().publishOwner(
      Buffer.alloc(16, 12).toString("base64url"),
      test.configurationMac,
      now,
    );
    let resolveAuthentication!: () => void;
    const authenticationStarted = new Promise<void>((resolveStarted) => { resolveAuthentication = resolveStarted; });
    const foreign = createServer((request, response) => {
      if (classifyRawPeerRequest(request) !== "identity") {
        rejectRawPeerRequest(response);
        return;
      }
      resolveAuthentication();
    });
    servers.push(foreign);
    await listen(foreign);
    const candidate = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
    });
    owners.push(candidate);
    const startOutcome = candidate.start().then((value) => value, (error: unknown) => error);
    await authenticationStarted;
    const stopping = candidate.stop();
    expect(await startOutcome).toMatchObject({ failure: { error: { code: "request_aborted" } } });
    await stopping;
    expect(candidate.state).toBe("stopped");
  });

  it("dispatches explicit request classes through one verified owner and takes over before delivery", async () => {
    const test = await fixture();
    const secondDatabase = await ProductDatabase.open(test.paths.database, now);
    databases.push(secondDatabase);
    let executions = 0;
    const applicationFactory = ({ routes }: RuntimeApplicationContext) => ({
      routes: routes.extend([
        {
          method: "GET",
          pathPattern: "/api/v1/internal/control/example",
          mutation: "none" as const,
          successStatus: 200,
          handler: async () => {
            executions += 1;
            return { ok: true as const, body: { executions, resource: "control" } };
          },
        },
        {
          method: "GET",
          pathPattern: "/api/v1/dispatch-example",
          mutation: "none" as const,
          successStatus: 200,
          handler: async () => {
            executions += 1;
            return { ok: true as const, body: { executions, resource: "public" } };
          },
        },
      ]),
      close: () => undefined,
    });
    const first = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test), applicationFactory,
    });
    const second = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test, secondDatabase), applicationFactory,
    });
    owners.push(first, second);
    expect(await first.start()).toBe("owner");
    expect(await second.start()).toBe("deferred");
    expect(await second.dispatchRuntimeRequest({
      requestClass: "public_read",
      method: "GET",
      path: "/api/v1/dispatch-example",
    })).toEqual({ status: 200, body: { executions: 1, resource: "public" } });
    expect(await second.dispatchRuntimeRequest({
      requestClass: "public_read",
      method: "GET",
      path: "/api/v1/internal/control/example",
    })).toMatchObject({ status: 401, body: { code: "unauthorized" } });
    expect(await second.dispatchRuntimeRequest({
      requestClass: "local_control",
      method: "GET",
      path: "/api/v1/dispatch-example",
    })).toMatchObject({ status: 401, body: { code: "unauthorized" } });
    expect(executions).toBe(1);
    expect(await second.dispatchRuntimeRequest({
      requestClass: "local_control",
      method: "GET",
      path: "/api/v1/internal/control/example",
    })).toEqual({ status: 200, body: { executions: 2, resource: "control" } });
    await first.stop();
    expect(await second.dispatchRuntimeRequest({
      requestClass: "public_read",
      method: "GET",
      path: "/api/v1/dispatch-example",
    })).toEqual({ status: 200, body: { executions: 3, resource: "public" } });
    expect(second.state).toBe("owner");
  });

  it("acquires an owner session after the compatible owner stops", async () => {
    const test = await fixture();
    const secondDatabase = await ProductDatabase.open(test.paths.database, now);
    databases.push(secondDatabase);
    let executions = 0;
    const applicationFactory = ({ routes }: RuntimeApplicationContext): HttpOwnerApplication => ({
      routes: routes.extend([{
        method: "GET", pathPattern: ownerOperationPath, mutation: "none", successStatus: 200,
        handler: async () => ({ ok: true, body: { executions: ++executions } }),
      }]),
      close: () => undefined,
    });
    const first = createReleasedRuntimeHttpOwner({ ...ownerTestOptions(test), applicationFactory });
    const second = createReleasedRuntimeHttpOwner({ ...ownerTestOptions(test, secondDatabase), applicationFactory });
    owners.push(first, second);
    expect(await first.start()).toBe("owner");
    expect(await second.start()).toBe("deferred");
    const initialOwner = secondDatabase.ownerStore().readOwner();
    await first.stop();
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(second.openOwnerSession(cancelled.signal)).rejects.toMatchObject({
      failure: { error: { code: "request_aborted" } },
    });
    expect(second.state).toBe("deferred");
    const sessions = await Promise.all([second.openOwnerSession(), second.openOwnerSession()]);
    try {
      const session = sessions[0]!;
      expect(second.state).toBe("owner");
      expect(session.identity.ownerInstanceId).not.toBe(initialOwner?.ownerInstanceId);
      expect(sessions[1]?.identity).toEqual(session.identity);
      expect(executions).toBe(0);
      const result = await session.send({
        method: "GET", path: ownerOperationPath,
        maximumResponseBytes: 1_024, responseDeadlineMilliseconds: 1_000,
      });
      expect(result.status).toBe("response_received");
      if (result.status !== "response_received") throw new Error("Expected authenticated response.");
      expect(result.response.statusCode).toBe(200);
      expect(JSON.parse(new TextDecoder().decode(result.response.bytes))).toEqual({ executions: 1 });
    } finally { for (const session of sessions) session.close(); }
  });

  it.skipIf(process.platform !== "linux").each(["session", "dispatch"] as const)("resets a real TCP self-connection before %s takeover", async (method) => {
    const test = await fixture();
    const peerDatabase = await ProductDatabase.open(test.paths.database, now);
    databases.push(peerDatabase);
    let executions = 0;
    const original = createReleasedRuntimeHttpOwner(ownerTestOptions(test));
    const peer = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test, peerDatabase),
      applicationFactory: ({ routes }) => ({
        routes: routes.extend([{
          method: "GET", pathPattern: ownerOperationPath, mutation: "none", successStatus: 200,
          handler: async () => ({ ok: true, body: { executions: ++executions } }),
        }]),
        close: () => undefined,
      }),
    });
    owners.push(original, peer);
    expect(await original.start()).toBe("owner");
    expect(await peer.start()).toBe("deferred");
    const initialRevision = peerDatabase.ownerStore().readOwner()?.ownerRevision;
    await original.stop();

    // Select the endpoint port as the client's source port instead of relying on
    // Linux's ephemeral-port allocator to select it by chance. The kernel,
    // connection admission, reset, bind, authentication and dispatch are real.
    const realConnect = Socket.prototype.connect;
    let connections = 0;
    let selfConnection: Socket | undefined;
    let endpoints: readonly (string | number | undefined)[] | undefined;
    let selfClosed = false;
    let closedBeforeListen = false;
    const connecting = vi.spyOn(Socket.prototype, "connect").mockImplementation(function (this: Socket, ...args) {
      connections += 1;
      if (connections === 1) {
        selfConnection = this;
        this.once("close", () => { selfClosed = true; });
        this.once("connect", () => {
          endpoints = [this.localAddress, this.localPort, this.remoteAddress, this.remotePort];
        });
        return Reflect.apply(realConnect, this, [{ host: endpoint.host, port: endpoint.port, localPort: endpoint.port }]) as Socket;
      }
      return Reflect.apply(realConnect, this, args) as Socket;
    });
    const resetting = vi.spyOn(Socket.prototype, "resetAndDestroy");
    const realListen = Server.prototype.listen;
    const listening = vi.spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args) {
      closedBeforeListen = selfClosed;
      return Reflect.apply(realListen, this, args) as Server;
    });
    try {
      if (method === "dispatch") {
        expect(await peer.dispatchRuntimeRequest({
          requestClass: "local_control", method: "GET", path: ownerOperationPath,
        })).toEqual({ status: 200, body: { executions: 1 } });
      } else {
        const session = await peer.openOwnerSession();
        try {
          const response = await session.send({
            method: "GET", path: ownerOperationPath,
            maximumResponseBytes: 1_024, responseDeadlineMilliseconds: 1_000,
          });
          expect(response.status).toBe("response_received");
          if (response.status !== "response_received") throw new Error("Expected authenticated response.");
          expect(response.response.statusCode).toBe(200);
        } finally { session.close(); }
      }
      expect(endpoints).toEqual([endpoint.host, endpoint.port, endpoint.host, endpoint.port]);
      expect(resetting).toHaveBeenCalledTimes(1);
      expect(selfConnection?.bytesWritten).toBe(0);
      expect(closedBeforeListen).toBe(true);
      expect(connections).toBe(2);
      expect(executions).toBe(1);
      expect(peer.state).toBe("owner");
      expect(peerDatabase.ownerStore().readOwner()?.ownerRevision).not.toBe(initialRevision);
    } finally {
      connecting.mockRestore();
      resetting.mockRestore();
      listening.mockRestore();
    }
  });

  it.each(["session", "dispatch"] as const)("authenticates the winner after a lost %s bind and refused identity connection", async (method) => {
    const test = await fixture();
    const peerDatabase = await ProductDatabase.open(test.paths.database, now);
    databases.push(peerDatabase);
    let executions = 0;
    const applicationFactory = ({ routes }: RuntimeApplicationContext) => ({
      routes: routes.extend([{
        method: "GET", pathPattern: ownerOperationPath, mutation: "none" as const, successStatus: 200,
        handler: async () => ({ ok: true as const, body: { executions: ++executions } }),
      }]),
      close: () => undefined,
    });
    const original = createReleasedRuntimeHttpOwner(ownerTestOptions(test));
    const peer = createReleasedRuntimeHttpOwner(ownerTestOptions(test, peerDatabase));
    const winner = createReleasedRuntimeHttpOwner({ ...ownerTestOptions(test), applicationFactory });
    owners.push(original, peer, winner);
    expect(await original.start()).toBe("owner");
    expect(await peer.start()).toBe("deferred");
    const initialRevision = peerDatabase.ownerStore().readOwner()?.ownerRevision;
    await original.stop();

    // Reproduce the recorded EADDRINUSE -> ECONNREFUSED boundary without
    // depending on the operating system's scheduling between bind and listen.
    const listening = vi.spyOn(Server.prototype, "listen").mockImplementationOnce(function (this: Server) {
      process.nextTick(() => this.emit("error", Object.assign(new Error("Lost endpoint bind."), { code: "EADDRINUSE" })));
      return this;
    });
    const realConnect = Socket.prototype.connect;
    let connections = 0;
    let refusal: string | undefined;
    let winnerStarted: Promise<"owner" | "deferred"> | undefined;
    const connecting = vi.spyOn(Socket.prototype, "connect").mockImplementation(function (this: Socket, ...args) {
      connections += 1;
      if (connections === 2) this.once("error", (error: NodeJS.ErrnoException) => {
        refusal = error.code;
        winnerStarted = winner.start();
        void winnerStarted.catch(() => undefined);
      });
      return Reflect.apply(realConnect, this, args) as Socket;
    });
    try {
      if (method === "dispatch") {
        const response = await peer.dispatchRuntimeRequest({
          requestClass: "local_control", method: "GET", path: ownerOperationPath,
        });
        expect(response).toEqual({ status: 200, body: { executions: 1 } });
      } else {
        const session = await peer.openOwnerSession();
        try {
          const response = await session.send({
            method: "GET", path: ownerOperationPath,
            maximumResponseBytes: 1_024, responseDeadlineMilliseconds: 1_000,
          });
          expect(response.status).toBe("response_received");
          if (response.status !== "response_received") throw new Error("Expected authenticated response.");
          expect(response.response.statusCode).toBe(200);
        } finally { session.close(); }
      }
      expect(refusal).toBe("ECONNREFUSED");
      expect(await winnerStarted).toBe("owner");
      expect(connections).toBe(3);
      expect(executions).toBe(1);
      expect(peer.state).toBe("deferred");
      expect(peerDatabase.ownerStore().readOwner()?.ownerRevision).not.toBe(initialRevision);
    } finally {
      listening.mockRestore();
      connecting.mockRestore();
    }
  });

  it("retries when both deferred callers initially lose bind without an authenticated winner", async () => {
    const test = await fixture();
    const peerDatabases = await Promise.all([0, 1].map(() => ProductDatabase.open(test.paths.database, now)));
    databases.push(...peerDatabases);
    let executions = 0;
    let factories = 0;
    const original = createReleasedRuntimeHttpOwner(ownerTestOptions(test));
    const peers = peerDatabases.map((database) => createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test, database),
      applicationFactory: ({ routes }) => {
        factories += 1;
        return {
          routes: routes.extend([{
            method: "GET", pathPattern: ownerOperationPath, mutation: "none", successStatus: 200,
            handler: async () => ({ ok: true, body: { executions: ++executions } }),
          }]),
          close: () => undefined,
        };
      },
    }));
    owners.push(original, ...peers);
    await original.start();
    await Promise.all(peers.map((peer) => peer.start()));
    const previous = test.database.ownerStore().readOwner();
    await original.stop();
    const lost = function (this: Server): Server {
      process.nextTick(() => this.emit("error", Object.assign(new Error("Lost endpoint bind."), { code: "EADDRINUSE" })));
      return this;
    };
    const listening = vi.spyOn(Server.prototype, "listen").mockImplementationOnce(lost).mockImplementationOnce(lost);
    try {
      const results = await Promise.all(peers.map((peer) => peer.dispatchRuntimeRequest({
        requestClass: "local_control", method: "GET", path: ownerOperationPath,
      })));
      expect(results.map((result) => result.status)).toEqual([200, 200]);
      expect(results.map((result) => result.body)).toEqual(expect.arrayContaining([{ executions: 1 }, { executions: 2 }]));
      expect(factories).toBe(1);
      expect(peers.map((peer) => peer.state).sort()).toEqual(["deferred", "owner"]);
      expect(test.database.ownerStore().readOwner()?.ownerRevision).toBe((BigInt(previous!.ownerRevision) + 1n).toString());
    } finally { listening.mockRestore(); }
  });

  it.each(["session", "dispatch"] as const)("releases failed %s takeover without awaiting its own caller", async (method) => {
    const test = await fixture();
    const secondDatabase = await ProductDatabase.open(test.paths.database, now);
    databases.push(secondDatabase);
    const failure = new RuntimeOperationError("internal_error");
    let factoryCalls = 0;
    let resourceCloses = 0;
    const first = createReleasedRuntimeHttpOwner(ownerTestOptions(test));
    const second = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test, secondDatabase),
      applicationFactory: ({ startupResources }) => {
        factoryCalls += 1;
        startupResources.register({ close: () => { resourceCloses += 1; } });
        throw failure;
      },
    });
    owners.push(first, second);
    expect(await first.start()).toBe("owner");
    expect(await second.start()).toBe("deferred");
    await first.stop();
    await expect(method === "session" ? second.openOwnerSession() : second.dispatchRuntimeRequest({
      requestClass: "local_control", method: "GET", path: ownerOperationPath,
    })).rejects.toBe(failure);
    expect(factoryCalls).toBe(1);
    expect(resourceCloses).toBe(1);
    expect(second.state).toBe("stopped");
    const probe = createServer();
    servers.push(probe);
    await listen(probe);
    await close(probe);
  });

  it("reports exact authenticated owner-session send provenance", async () => {
    const test = await fixture();
    let fastExecutions = 0;
    let enterAbort!: () => void;
    const abortEntered = new Promise<void>((resolveEnter) => { enterAbort = resolveEnter; });
    let releaseAbort!: () => void;
    const abortRelease = new Promise<void>((resolveRelease) => { releaseAbort = resolveRelease; });
    let enterTimeout!: () => void;
    const timeoutEntered = new Promise<void>((resolveEnter) => { enterTimeout = resolveEnter; });
    let releaseTimeout!: () => void;
    const timeoutRelease = new Promise<void>((resolveRelease) => { releaseTimeout = resolveRelease; });
    const owner = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
      applicationFactory: ({ routes }) => ({
        routes: routes.extend([
          {
            method: "GET",
            pathPattern: "/api/v1/internal/control/session-fast",
            mutation: "none" as const,
            successStatus: 200,
            handler: async () => {
              fastExecutions += 1;
              return { ok: true as const, body: { value: "complete" } };
            },
          },
          {
            method: "GET",
            pathPattern: "/api/v1/internal/control/session-abort",
            mutation: "none" as const,
            successStatus: 200,
            handler: async () => {
              enterAbort();
              await abortRelease;
              return { ok: true as const, body: { value: "late" } };
            },
          },
          {
            method: "GET",
            pathPattern: "/api/v1/internal/control/session-timeout",
            mutation: "none" as const,
            successStatus: 200,
            handler: async () => {
              enterTimeout();
              await timeoutRelease;
              return { ok: true as const, body: { value: "late" } };
            },
          },
        ]),
        close: () => undefined,
      }),
    });
    owners.push(owner);
    expect(await owner.start()).toBe("owner");

    const preAborted = new AbortController();
    preAborted.abort();
    const fastSession = await owner.openOwnerSession();
    expect(await fastSession.send({
      method: "GET",
      path: "/api/v1/internal/control/session-fast",
      maximumResponseBytes: 1_024,
      responseDeadlineMilliseconds: 1_000,
    }, preAborted.signal)).toEqual({
      status: "request_not_sent",
      reason: "request_aborted",
    });
    expect(fastExecutions).toBe(0);
    const received = await fastSession.send({
      method: "GET",
      path: "/api/v1/internal/control/session-fast",
      maximumResponseBytes: 1_024,
      responseDeadlineMilliseconds: 1_000,
    });
    expect(received.status).toBe("response_received");
    if (received.status !== "response_received") throw new Error("Expected owner response.");
    expect(received.response).toMatchObject({
      statusCode: 200,
      contentType: "application/json",
      cacheControl: "no-store",
    });
    expect(JSON.parse(new TextDecoder().decode(received.response.bytes))).toEqual({ value: "complete" });
    fastSession.close();

    const abortSession = await owner.openOwnerSession();
    const afterSendAbort = new AbortController();
    const aborted = abortSession.send({
      method: "GET",
      path: "/api/v1/internal/control/session-abort",
      maximumResponseBytes: 1_024,
      responseDeadlineMilliseconds: 1_000,
    }, afterSendAbort.signal);
    await abortEntered;
    afterSendAbort.abort();
    expect(await aborted).toEqual({ status: "response_unavailable_after_send_began" });
    abortSession.close();
    releaseAbort();

    const timeoutSession = await owner.openOwnerSession();
    const timedOut = timeoutSession.send({
      method: "GET",
      path: "/api/v1/internal/control/session-timeout",
      maximumResponseBytes: 1_024,
      responseDeadlineMilliseconds: 40,
    });
    await timeoutEntered;
    expect(await timedOut).toEqual({ status: "response_unavailable_after_send_began" });
    timeoutSession.close();
    releaseTimeout();
  });

  it("enforces the exact byte-counted public read response limit across a deferred owner", async () => {
    const test = await fixture();
    const secondDatabase = await ProductDatabase.open(test.paths.database, now);
    databases.push(secondDatabase);
    const envelopeBytes = Buffer.byteLength('{"value":"€"}\n');
    const value = `€${"x".repeat(publicReadResponseLimitBytes - envelopeBytes)}`;
    const oversizedValue = `${value}x`;
    expect(Buffer.byteLength(`${canonicalJsonStringify({ value })}\n`)).toBe(publicReadResponseLimitBytes);
    expect(Buffer.byteLength(`${canonicalJsonStringify({ value: oversizedValue })}\n`))
      .toBe(publicReadResponseLimitBytes + 1);
    expect(Buffer.byteLength(value)).toBeGreaterThan(internalResponseLimitBytes);
    const applicationFactory = ({ routes }: RuntimeApplicationContext) => ({
      routes: routes.extend([
        {
          method: "GET",
          pathPattern: "/api/v1/public-read-at-limit",
          mutation: "none" as const,
          successStatus: 200,
          handler: async () => ({ ok: true as const, body: { value } }),
        },
        {
          method: "GET",
          pathPattern: "/api/v1/public-read-over-limit",
          mutation: "none" as const,
          successStatus: 200,
          handler: async () => ({ ok: true as const, body: { value: oversizedValue } }),
        },
      ]),
      close: () => undefined,
    });
    const first = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test), applicationFactory,
    });
    const second = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test, secondDatabase), applicationFactory,
    });
    owners.push(first, second);

    expect(await first.start()).toBe("owner");
    expect(await second.start()).toBe("deferred");
    expect(await second.dispatchRuntimeRequest({
      requestClass: "public_read",
      method: "GET",
      path: "/api/v1/public-read-at-limit",
    })).toEqual({ status: 200, body: { value } });
    expect(await second.dispatchRuntimeRequest({
      requestClass: "public_read",
      method: "GET",
      path: "/api/v1/public-read-over-limit",
    })).toMatchObject({ status: 500, body: { code: "internal_error" } });
  });

  it.each([65_536, 131_081])("enforces the declared byte-counted internal response limit %i", async (responseBoundaryBytes) => {
    const test = await fixture();
    const envelopeBytes = Buffer.byteLength('{"value":""}\n');
    const value = "x".repeat(responseBoundaryBytes - envelopeBytes);
    const oversizedValue = `${value}x`;
    expect(Buffer.byteLength(`${canonicalJsonStringify({ value })}\n`))
      .toBe(responseBoundaryBytes);
    expect(Buffer.byteLength(`${canonicalJsonStringify({ value: oversizedValue })}\n`))
      .toBe(responseBoundaryBytes + 1);
    const owner = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
      applicationFactory: ({ routes }) => ({
        routes: routes.extend([
          {
            method: "GET",
            pathPattern: "/api/v1/internal/control/response-at-limit",
            mutation: "none" as const,
            successStatus: 200,
            ...(responseBoundaryBytes === 65_536 ? {} : { maximumResponseBytes: responseBoundaryBytes }),
            handler: async () => ({ ok: true as const, body: { value } }),
          },
          {
            method: "GET",
            pathPattern: "/api/v1/internal/control/response-over-limit",
            mutation: "none" as const,
            successStatus: 200,
            ...(responseBoundaryBytes === 65_536 ? {} : { maximumResponseBytes: responseBoundaryBytes }),
            handler: async () => ({ ok: true as const, body: { value: oversizedValue } }),
          },
        ]),
        close: () => undefined,
      }),
    });
    owners.push(owner);
    await owner.start();
    const authorization = await credentialAuthorization(test.paths.controlCredential);
    const exact = await requestJson(
      "/api/v1/internal/control/response-at-limit",
      "GET",
      { Authorization: authorization },
    );
    expect(exact).toEqual(expect.objectContaining({ status: 200, body: { value } }));
    expect(exact.headers["content-length"]).toBe(String(responseBoundaryBytes));
    const oversized = await requestJson(
      "/api/v1/internal/control/response-over-limit",
      "GET",
      { Authorization: authorization },
    );
    expect(oversized).toEqual(expect.objectContaining({ status: 500, body: expect.objectContaining({
      code: "internal_error",
    }) }));
    expect(Number(oversized.headers["content-length"])).toBeLessThan(responseBoundaryBytes);
  });

  it("accepts standard formatted JSON while pinning the operation to the authenticated socket", async () => {
    const key = new Uint8Array(32).fill(16);
    const test = await fixture(key);
    const record = test.database.ownerStore().publishOwner(
      Buffer.alloc(16, 17).toString("base64url"), test.configurationMac, now,
    );
    let identityRequests = 0;
    let authenticatedSocket: IncomingMessage["socket"] | undefined;
    let operationSocket: IncomingMessage["socket"] | undefined;
    const authorizations: string[] = [];
    const compatible = createServer((request, response) => {
      const requestKind = classifyRawPeerRequest(request);
      if (requestKind === "unrelated") {
        rejectRawPeerRequest(response);
        return;
      }
      if (requestKind === "identity") {
        identityRequests += 1;
        if (identityRequests === 2) authenticatedSocket = request.socket;
        const identityWithoutProof = {
        ...independentBackendIdentity,
          profileId: record.profileId,
          ownerInstanceId: record.ownerInstanceId,
          configurationMac: record.configurationMac,
          challenge: request.headers["littlejohn-identity-challenge"] as string,
          ownerRevision: record.ownerRevision,
        };
        formattedJsonResponse(response, 200, {
          ...identityWithoutProof,
          proof: independentProof(key, identityWithoutProof),
        });
        return;
      }
      operationSocket = request.socket;
      const authorization = request.headers["authorization"];
      if (typeof authorization === "string") authorizations.push(authorization);
      formattedJsonResponse(response, 200, { served: true });
    });
    servers.push(compatible);
    await listen(compatible);
    const candidate = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
    });
    owners.push(candidate);
    expect(await candidate.start()).toBe("deferred");
    expect(await candidate.dispatchRuntimeRequest({ requestClass: "local_control", method: "GET", path: "/api/v1/internal/control/example" }))
      .toEqual({ status: 200, body: { served: true } });
    expect(identityRequests).toBe(2);
    expect(authenticatedSocket).toBeDefined();
    expect(operationSocket).toBe(authenticatedSocket);
    expect(authorizations).toEqual([await credentialAuthorization(test.paths.controlCredential)]);
  });

  it("keeps an authenticated operation alive after its exact-socket dispatch deadline", async () => {
    const key = new Uint8Array(32).fill(22);
    const test = await fixture(key);
    const record = test.database.ownerStore().publishOwner(
      Buffer.alloc(16, 23).toString("base64url"), test.configurationMac, now,
    );
    let identityRequests = 0;
    let operationRequests = 0;
    const compatible = createServer((request, response) => {
      const requestKind = classifyRawPeerRequest(request);
      if (requestKind === "unrelated") {
        rejectRawPeerRequest(response);
        return;
      }
      if (requestKind === "identity") {
        identityRequests += 1;
        const identityWithoutProof = {
        ...independentBackendIdentity,
          profileId: record.profileId,
          ownerInstanceId: record.ownerInstanceId,
          configurationMac: record.configurationMac,
          challenge: request.headers["littlejohn-identity-challenge"] as string,
          ownerRevision: record.ownerRevision,
        };
        canonicalResponse(response, 200, {
          ...identityWithoutProof,
          proof: independentProof(key, identityWithoutProof),
        } as unknown as CanonicalJson);
        return;
      }
      operationRequests += 1;
      setTimeout(() => canonicalResponse(response, 200, { completed: true }), 2_250);
    });
    servers.push(compatible);
    await listen(compatible);
    const candidate = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
    });
    owners.push(candidate);
    expect(await candidate.start()).toBe("deferred");
    expect(await requestText(`/api/v1/examples/${"A".repeat(43)}`))
      .toMatchObject({ status: 404, body: "" });
    expect(await candidate.dispatchRuntimeRequest({ requestClass: "local_control", method: "GET", path: "/api/v1/internal/control/example" }))
      .toEqual({ status: 200, body: { completed: true } });
    expect(identityRequests).toBe(2);
    expect(operationRequests).toBe(1);
  });

  it("does not send or retry an operation on a replacement connection at the same port", async () => {
    const key = new Uint8Array(32).fill(18);
    const test = await fixture(key);
    const record = test.database.ownerStore().publishOwner(
      Buffer.alloc(16, 19).toString("base64url"), test.configurationMac, now,
    );
    let identityRequests = 0;
    let originalOperationRequests = 0;
    let replacementRequests = 0;
    let replacementMode = false;
    let authenticatedSocket: IncomingMessage["socket"] | undefined;
    const originalAuthorizations: string[] = [];
    const replacementAuthorizations: string[] = [];
    const original = createServer((request, response) => {
      const requestKind = classifyRawPeerRequest(request);
      if (requestKind === "unrelated") {
        rejectRawPeerRequest(response);
        return;
      }
      if (requestKind === "operation" && replacementMode && request.socket !== authenticatedSocket) {
        replacementRequests += 1;
        const authorization = request.headers["authorization"];
        if (typeof authorization === "string") replacementAuthorizations.push(authorization);
        request.socket.destroy();
        return;
      }
      if (requestKind === "operation") {
        originalOperationRequests += 1;
        const authorization = request.headers["authorization"];
        if (typeof authorization === "string") originalAuthorizations.push(authorization);
        request.socket.destroy();
        return;
      }
      identityRequests += 1;
      const identityWithoutProof = {
        ...independentBackendIdentity,
        profileId: record.profileId,
        ownerInstanceId: record.ownerInstanceId,
        configurationMac: record.configurationMac,
        challenge: request.headers["littlejohn-identity-challenge"] as string,
        ownerRevision: record.ownerRevision,
      };
      if (identityRequests === 1) {
        canonicalResponse(response, 200, {
          ...identityWithoutProof,
          proof: independentProof(key, identityWithoutProof),
        } as unknown as CanonicalJson);
        return;
      }
      const identitySocket = request.socket;
      authenticatedSocket = identitySocket;
      replacementMode = true;
      const body = `${canonicalJsonStringify({
        ...identityWithoutProof,
        proof: independentProof(key, identityWithoutProof),
      } as unknown as CanonicalJson)}\n`;
      response.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
        "Cache-Control": "no-store",
        Connection: "close",
      });
      response.once("finish", () => setTimeout(() => identitySocket.destroy(), 10));
      response.end(body);
    });
    servers.push(original);
    await listen(original);
    const candidate = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
    });
    owners.push(candidate);
    expect(await candidate.start()).toBe("deferred");
    const operation = candidate.dispatchRuntimeRequest({ requestClass: "local_control",
      method: "GET", path: "/api/v1/internal/control/example",
    }).then(
      (value) => ({ kind: "settled" as const, value }),
      (error: unknown) => ({ kind: "settled" as const, error }),
    );
    let resolveHarnessDeadline!: () => void;
    const harnessDeadline = new Promise<{ readonly kind: "harness_deadline" }>((resolveDeadline) => {
      resolveHarnessDeadline = () => resolveDeadline({ kind: "harness_deadline" });
    });
    const harnessTimer = setTimeout(resolveHarnessDeadline, 3_000);
    let resolveEarlyObservation!: () => void;
    const earlyObservation = new Promise<{ readonly kind: "early_unsettled" }>((resolveEarly) => {
      resolveEarlyObservation = () => resolveEarly({ kind: "early_unsettled" });
    });
    const earlyTimer = setTimeout(resolveEarlyObservation, 500);
    const earlyOutcome = await Promise.race([
      operation,
      earlyObservation,
    ]);
    clearTimeout(earlyTimer);
    expect(earlyOutcome).toEqual({ kind: "early_unsettled" });
    expect(identityRequests).toBe(2);
    expect(originalOperationRequests).toBe(0);
    expect(originalAuthorizations).toEqual([]);
    expect(replacementRequests).toBe(0);
    expect(replacementAuthorizations).toEqual([]);

    const finalOutcome = await Promise.race([operation, harnessDeadline]);
    clearTimeout(harnessTimer);
    expect(finalOutcome).toMatchObject({
      kind: "settled",
      error: { failure: { error: { code: "runtime_state_unavailable" } } },
    });
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 25));
    expect(identityRequests).toBe(2);
    expect(originalOperationRequests).toBe(0);
    expect(originalAuthorizations).toEqual([]);
    expect(replacementRequests).toBe(0);
    expect(replacementAuthorizations).toEqual([]);
  });

  it("rejects a foreign proof and a replayed identity without sending a control credential", async () => {
    const key = new Uint8Array(32).fill(4);
    const test = await fixture(key);
    const record = test.database.ownerStore().publishOwner(
      Buffer.alloc(16, 5).toString("base64url"), test.configurationMac, now,
    );
    let firstChallenge: string | undefined;
    const authorizations: string[] = [];
    const foreign = createServer((request, response) => {
      const requestKind = classifyRawPeerRequest(request);
      if (requestKind === "unrelated") {
        rejectRawPeerRequest(response);
        return;
      }
      const authorization = request.headers["authorization"];
      if (typeof authorization === "string") authorizations.push(authorization);
      if (requestKind === "operation") {
        rejectRawPeerRequest(response);
        return;
      }
      const current = request.headers["littlejohn-identity-challenge"] as string;
      firstChallenge ??= current;
      const identityWithoutProof = {
        ...independentBackendIdentity,
        profileId: record.profileId,
        ownerInstanceId: record.ownerInstanceId,
        configurationMac: record.configurationMac,
        challenge: firstChallenge,
        ownerRevision: record.ownerRevision,
      };
      canonicalResponse(response, 200, {
        ...identityWithoutProof,
        proof: independentProof(key, identityWithoutProof),
      } as unknown as CanonicalJson);
    });
    servers.push(foreign);
    await listen(foreign);
    const candidate = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
    });
    owners.push(candidate);
    expect(await candidate.start()).toBe("deferred");
    await expect(candidate.dispatchRuntimeRequest({ requestClass: "local_control", method: "GET", path: "/api/v1/internal/control/example" }))
      .rejects.toMatchObject({ failure: { error: { code: "port_conflict" } } });
    expect(authorizations).toEqual([]);
  });

  it("rejects every owner identity field and transport invariant before disclosing the credential", async () => {
    const key = new Uint8Array(32).fill(14);
    const test = await fixture(key);
    const record = test.database.ownerStore().publishOwner(
      Buffer.alloc(16, 15).toString("base64url"), test.configurationMac, now,
    );
    const cases: readonly {
      readonly name: string;
      readonly response: (
        request: IncomingMessage,
        response: ServerResponse,
        valid: IndependentProofFields,
      ) => void;
    }[] = [
      {
        name: "unsigned unavailable",
        response: (_request, response) => canonicalResponse(response, 503, { code: "runtime_busy" }),
      },
      {
        name: "unavailable proof",
        response: (_request, response, valid) => canonicalResponse(response, 503, {
          ...valid, proof: Buffer.alloc(32, 99).toString("base64url"),
        } as unknown as CanonicalJson, "application/json"),
      },
      {
        name: "challenge",
        response: (_request, response, valid) => {
          const changed = { ...valid, challenge: Buffer.alloc(32, 1).toString("base64url") };
          canonicalResponse(response, 200, { ...changed, proof: independentProof(key, changed) } as unknown as CanonicalJson);
        },
      },
      {
        name: "profile",
        response: (_request, response, valid) => {
          const changed = { ...valid, profileId: Buffer.alloc(16, 2).toString("base64url") };
          canonicalResponse(response, 200, { ...changed, proof: independentProof(key, changed) } as unknown as CanonicalJson);
        },
      },
      {
        name: "configuration MAC",
        response: (_request, response, valid) => {
          const changed = { ...valid, configurationMac: Buffer.alloc(32, 6).toString("base64url") };
          canonicalResponse(response, 200, { ...changed, proof: independentProof(key, changed) } as unknown as CanonicalJson);
        },
      },
      {
        name: "owner instance",
        response: (_request, response, valid) => {
          const changed = { ...valid, ownerInstanceId: Buffer.alloc(16, 3).toString("base64url") };
          canonicalResponse(response, 200, { ...changed, proof: independentProof(key, changed) } as unknown as CanonicalJson);
        },
      },
      {
        name: "owner revision",
        response: (_request, response, valid) => {
          const changed = { ...valid, ownerRevision: (BigInt(valid.ownerRevision) + 1n).toString(10) };
          canonicalResponse(response, 200, { ...changed, proof: independentProof(key, changed) } as unknown as CanonicalJson);
        },
      },
      ...Object.entries({ packageName: "foreign-product", packageVersion: "999.0.0",
        controlProtocolVersion: "2", role: "foreground", phase: "stopping" }).map(([field, value]) => ({
        name: field,
        response: (_request: IncomingMessage, response: ServerResponse, valid: IndependentProofFields) => {
          const changed = { ...valid, [field]: value };
          canonicalResponse(response, 200, { ...changed, proof: independentProof(key, changed) } as unknown as CanonicalJson);
        },
      })),
      {
        name: "proof",
        response: (_request, response, valid) => canonicalResponse(response, 200, {
          ...valid,
          proof: Buffer.alloc(32, 4).toString("base64url"),
        } as unknown as CanonicalJson),
      },
      {
        name: "extra field",
        response: (_request, response, valid) => canonicalResponse(response, 200, {
          ...valid,
          proof: independentProof(key, valid),
          extra: "forged",
        } as unknown as CanonicalJson),
      },
      {
        name: "content type",
        response: (_request, response, valid) => {
          const body = `${canonicalJsonStringify({ ...valid, proof: independentProof(key, valid) } as unknown as CanonicalJson)}\n`;
          response.writeHead(200, {
            "Content-Type": "text/plain",
            "Content-Length": Buffer.byteLength(body),
            "Cache-Control": "no-store",
          });
          response.end(body);
        },
      },
      {
        name: "cache policy",
        response: (_request, response, valid) => {
          const body = `${canonicalJsonStringify({ ...valid, proof: independentProof(key, valid) } as unknown as CanonicalJson)}\n`;
          response.writeHead(200, {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
          });
          response.end(body);
        },
      },
    ];

    for (const testCase of cases) {
      const authorizations: string[] = [];
      const foreign = createServer((request, response) => {
        const requestKind = classifyRawPeerRequest(request);
        if (requestKind === "unrelated") {
          rejectRawPeerRequest(response);
          return;
        }
        const authorization = request.headers["authorization"];
        if (typeof authorization === "string") authorizations.push(authorization);
        if (requestKind === "operation") {
          rejectRawPeerRequest(response);
          return;
        }
        const valid: IndependentProofFields = {
          ...independentBackendIdentity,
          profileId: record.profileId,
          ownerInstanceId: record.ownerInstanceId,
          configurationMac: record.configurationMac,
          challenge: request.headers["littlejohn-identity-challenge"] as string,
          ownerRevision: record.ownerRevision,
        };
        testCase.response(request, response, valid);
      });
      servers.push(foreign);
      await listen(foreign);
      const candidate = createReleasedRuntimeHttpOwner({
        ...ownerTestOptions(test),
      });
      owners.push(candidate);
      await expect(candidate.start(), testCase.name)
        .rejects.toMatchObject({ failure: { error: { code: "port_conflict" } } });
      expect(authorizations, testCase.name).toEqual([]);
      await candidate.stop();
      await close(foreign);
    }
  });

  it("closes an oversized identity stream before the server can deliver the full response", async () => {
    const test = await fixture();
    const chunk = Buffer.alloc(16_384, 0x61);
    const totalBytes = 4 * 1024 * 1024;
    let attemptedBytes = 0;
    let resolveClientClosed!: () => void;
    const clientClosed = new Promise<void>((resolveClosed) => { resolveClientClosed = resolveClosed; });
    let resolveStreaming!: () => void;
    let rejectStreaming!: (error: Error) => void;
    const streamingFinished = new Promise<void>((resolveFinished, rejectFinished) => {
      resolveStreaming = resolveFinished;
      rejectStreaming = rejectFinished;
    });
    const foreign = createServer((request, response) => {
      if (classifyRawPeerRequest(request) !== "identity") {
        rejectRawPeerRequest(response);
        return;
      }
      let closed = false;
      response.once("close", () => {
        closed = true;
        resolveClientClosed();
      });
      response.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      void (async () => {
        while (!closed && attemptedBytes < totalBytes) {
          const writable = response.write(chunk);
          attemptedBytes += chunk.length;
          await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
          if (!writable && !closed) {
            await new Promise<void>((resolveWritable) => {
              const done = (): void => {
                response.off("drain", done);
                response.off("close", done);
                resolveWritable();
              };
              response.once("drain", done);
              response.once("close", done);
            });
          }
        }
        if (!closed) response.end();
      })().then(resolveStreaming, (error: unknown) => {
        rejectStreaming(error instanceof Error ? error : new Error("Identity stream failed."));
      });
    });
    servers.push(foreign);
    await listen(foreign);
    const candidate = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
    });
    owners.push(candidate);
    await expect(candidate.start())
      .rejects.toMatchObject({ failure: { error: { code: "port_conflict" } } });
    await clientClosed;
    await streamingFinished;
    expect(attemptedBytes).toBeGreaterThan(65_536);
    expect(attemptedBytes).toBeLessThan(totalBytes);
  });

  it("does not resend an operation whose delivery result is uncertain", async () => {
    const key = new Uint8Array(32).fill(6);
    const test = await fixture(key);
    const record = test.database.ownerStore().publishOwner(
      Buffer.alloc(16, 7).toString("base64url"), test.configurationMac, now,
    );
    let identityRequests = 0;
    let operationRequests = 0;
    const foreign = createServer((request, response) => {
      const requestKind = classifyRawPeerRequest(request);
      if (requestKind === "unrelated") {
        rejectRawPeerRequest(response);
        return;
      }
      if (requestKind === "identity") {
        identityRequests += 1;
        const identityWithoutProof = {
        ...independentBackendIdentity,
          profileId: record.profileId,
          ownerInstanceId: record.ownerInstanceId,
          configurationMac: record.configurationMac,
          challenge: request.headers["littlejohn-identity-challenge"] as string,
          ownerRevision: record.ownerRevision,
        };
        canonicalResponse(response, 200, {
          ...identityWithoutProof,
          proof: independentProof(key, identityWithoutProof),
        } as unknown as CanonicalJson);
        return;
      }
      operationRequests += 1;
      request.socket.destroy();
    });
    servers.push(foreign);
    await listen(foreign);
    const candidate = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
    });
    owners.push(candidate);
    expect(await candidate.start()).toBe("deferred");
    await expect(candidate.dispatchRuntimeRequest({ requestClass: "local_control", method: "GET", path: "/api/v1/internal/control/example" }))
      .rejects.toMatchObject({ failure: { error: { code: "runtime_state_unavailable" } } });
    expect(identityRequests).toBe(2);
    expect(operationRequests).toBe(1);
  });

  it("stops a deferred operation during owner authentication without sending the credential", async () => {
    const key = new Uint8Array(32).fill(8);
    const test = await fixture(key);
    const record = test.database.ownerStore().publishOwner(
      Buffer.alloc(16, 9).toString("base64url"), test.configurationMac, now,
    );
    let identityRequests = 0;
    const authorizations: string[] = [];
    let resolveAuthentication!: () => void;
    const authenticationStarted = new Promise<void>((resolveStarted) => { resolveAuthentication = resolveStarted; });
    const foreign = createServer((request, response) => {
      const requestKind = classifyRawPeerRequest(request);
      if (requestKind === "unrelated") {
        rejectRawPeerRequest(response);
        return;
      }
      const authorization = request.headers["authorization"];
      if (typeof authorization === "string") authorizations.push(authorization);
      if (requestKind === "operation") {
        rejectRawPeerRequest(response);
        return;
      }
      identityRequests += 1;
      if (identityRequests === 2) {
        resolveAuthentication();
        return;
      }
      const identityWithoutProof = {
        ...independentBackendIdentity,
        profileId: record.profileId,
        ownerInstanceId: record.ownerInstanceId,
        configurationMac: record.configurationMac,
        challenge: request.headers["littlejohn-identity-challenge"] as string,
        ownerRevision: record.ownerRevision,
      };
      canonicalResponse(response, 200, {
        ...identityWithoutProof,
        proof: independentProof(key, identityWithoutProof),
      } as unknown as CanonicalJson);
    });
    servers.push(foreign);
    await listen(foreign);
    const candidate = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
    });
    owners.push(candidate);
    expect(await candidate.start()).toBe("deferred");
    const operationOutcome = candidate.dispatchRuntimeRequest({ requestClass: "local_control",
      method: "GET", path: "/api/v1/internal/control/example",
    }).then((value) => value, (error: unknown) => error);
    await authenticationStarted;
    await candidate.stop();
    const operationError = await operationOutcome;
    expect(operationError).toMatchObject({ failure: { error: { code: "request_aborted" } } });
    expect(candidate.state).toBe("stopped");
    expect(identityRequests).toBe(2);
    expect(authorizations).toEqual([]);
  });

  it("waits for an aborted delivered owner operation and never resends it during stop", async () => {
    const key = new Uint8Array(32).fill(10);
    const test = await fixture(key);
    const record = test.database.ownerStore().publishOwner(
      Buffer.alloc(16, 11).toString("base64url"), test.configurationMac, now,
    );
    let identityRequests = 0;
    let operationRequests = 0;
    let resolveDelivery!: () => void;
    const delivered = new Promise<void>((resolveDelivered) => { resolveDelivery = resolveDelivered; });
    const foreign = createServer((request, response) => {
      const requestKind = classifyRawPeerRequest(request);
      if (requestKind === "unrelated") {
        rejectRawPeerRequest(response);
        return;
      }
      if (requestKind === "identity") {
        identityRequests += 1;
        const identityWithoutProof = {
        ...independentBackendIdentity,
          profileId: record.profileId,
          ownerInstanceId: record.ownerInstanceId,
          configurationMac: record.configurationMac,
          challenge: request.headers["littlejohn-identity-challenge"] as string,
          ownerRevision: record.ownerRevision,
        };
        canonicalResponse(response, 200, {
          ...identityWithoutProof,
          proof: independentProof(key, identityWithoutProof),
        } as unknown as CanonicalJson);
        return;
      }
      operationRequests += 1;
      resolveDelivery();
    });
    servers.push(foreign);
    await listen(foreign);
    const candidate = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
    });
    owners.push(candidate);
    expect(await candidate.start()).toBe("deferred");
    let operationSettled = false;
    const operationOutcome = candidate.dispatchRuntimeRequest({ requestClass: "local_control",
      method: "GET", path: "/api/v1/internal/control/example",
    }).then(
      (value) => { operationSettled = true; return value; },
      (error: unknown) => { operationSettled = true; return error; },
    );
    await delivered;
    await candidate.stop();
    expect(operationSettled).toBe(true);
    expect(await operationOutcome).toMatchObject({ failure: { error: { code: "request_aborted" } } });
    expect(candidate.state).toBe("stopped");
    expect(identityRequests).toBe(2);
    expect(operationRequests).toBe(1);
  });

  it("cancels initialization and closes a late application before completing stop", async () => {
    const test = await fixture();
    let context: RuntimeApplicationContext | undefined;
    let release!: () => void;
    let closes = 0;
    const pending = new Promise<void>((resolvePending) => { release = resolvePending; });
    const owner = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
      applicationFactory: async (input) => {
        context = input;
        await pending;
        return { routes: input.routes, close: () => { closes += 1; } };
      },
    });
    owners.push(owner);
    const starting = owner.start();
    while (context === undefined) await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    const stopping = owner.stop();
    expect(context.signal.aborted).toBe(true);
    let stopSettled = false;
    void stopping.then(() => { stopSettled = true; });
    await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    expect(stopSettled).toBe(false);
    expect(closes).toBe(0);
    release();
    await expect(starting).rejects.toMatchObject({ failure: { error: { code: "request_aborted" } } });
    await stopping;
    expect(stopSettled).toBe(true);
    expect(closes).toBe(1);
    expect(owner.state).toBe("stopped");
  });

  it("reports late startup cleanup failure while concurrent stop retries the same application", async () => {
    const test = await fixture();
    let context: RuntimeApplicationContext | undefined;
    let release!: () => void;
    let closeCalls = 0;
    const closeFailure = new Error("late application close failed");
    const pending = new Promise<void>((resolvePending) => { release = resolvePending; });
    let application: {
      readonly routes: RuntimeApplicationContext["routes"];
      close(): void;
    } | undefined;
    const owner = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
      applicationFactory: async (input) => {
        context = input;
        application = {
          routes: input.routes,
          close(): void {
            closeCalls += 1;
            if (closeCalls === 1) throw closeFailure;
          },
        };
        await pending;
        return application;
      },
    });
    owners.push(owner);
    const starting = owner.start();
    while (context === undefined) await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    const stopping = owner.stop();
    release();

    const startupFailure = await starting.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(startupFailure).toBeInstanceOf(AggregateError);
    if (!(startupFailure instanceof AggregateError)) throw startupFailure;
    expect(startupFailure.errors).toHaveLength(2);
    expect(startupFailure.errors[0]).toMatchObject({ failure: { error: { code: "request_aborted" } } });
    expect(startupFailure.errors[1]).toBe(closeFailure);
    await stopping;
    expect(closeCalls).toBe(2);
    expect(owner.state).toBe("stopped");
    await owner.stop();
    expect(closeCalls).toBe(2);
  });

  it("awaits an abort-ignoring inbound handler before closing the application and completing stop", async () => {
    const test = await fixture();
    let release!: () => void;
    let entered!: (signal: AbortSignal) => void;
    const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
    const handlerEntered = new Promise<AbortSignal>((resolveEntered) => { entered = resolveEntered; });
    let handlerFinished = false;
    let applicationClosed = false;
    let handlerCalls = 0;
    const lifecycleEvents: string[] = [];
    const owner = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
      applicationFactory: ({ routes }) => ({
        routes: routes.extend([{
          method: "GET",
          pathPattern: "/api/v1/internal/control/example",
          mutation: "none" as const,
          successStatus: 200,
          handler: async ({ signal }) => {
            handlerCalls += 1;
            entered(signal);
            await gate;
            handlerFinished = true;
            lifecycleEvents.push("handler:finish");
            return { ok: true, body: {} };
          },
        }]),
        close: () => {
          applicationClosed = true;
          lifecycleEvents.push("application:close");
        },
      }),
    });
    owners.push(owner);
    await owner.start();
    const authorization = await credentialAuthorization(test.paths.controlCredential);
    const request = requestJson(
      "/api/v1/internal/control/example", "GET", { Authorization: authorization },
    ).then((value) => value, (error: unknown) => error);
    const handlerSignal = await handlerEntered;
    const stopping = owner.stop();
    let stopSettled = false;
    void stopping.then(() => { stopSettled = true; });
    await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    expect(handlerSignal.aborted).toBe(true);
    expect(stopSettled).toBe(false);
    expect(handlerFinished).toBe(false);
    expect(applicationClosed).toBe(false);
    expect(handlerCalls).toBe(1);
    const blocked = await requestJson(
      "/api/v1/internal/control/example", "GET", { Authorization: authorization },
    );
    expect(blocked).toMatchObject({ status: 408, body: { code: "request_aborted" } });
    expect(handlerCalls).toBe(1);
    release();
    await stopping;
    await request;
    expect(handlerFinished).toBe(true);
    expect(applicationClosed).toBe(true);
    expect(stopSettled).toBe(true);
    expect(lifecycleEvents).toEqual(["handler:finish", "application:close"]);
    expect(owner.state).toBe("stopped");
  });

  it("rejects malformed UTF-8 before the handler and derives the connection-attempt status", async () => {
    const test = await fixture();
    let handlerCalls = 0;
    const owner = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
      applicationFactory: ({ routes }) => ({
        routes: routes.extend([{
          method: "POST",
          pathPattern: "/api/v1/internal/control/examples",
          mutation: "declared_control" as const,
          successStatus: 201,
          handler: async () => {
            handlerCalls += 1;
            return { ok: true, body: { accepted: true } };
          },
        }]),
        close: () => undefined,
      }),
    });
    owners.push(owner);
    await owner.start();
    const authorization = await credentialAuthorization(test.paths.controlCredential);
    const malformedBody = Buffer.concat([
      Buffer.from('{"payload":"', "utf8"),
      Buffer.from([0xff]),
      Buffer.from('"}', "utf8"),
    ]);
    expect(JSON.parse(new TextDecoder().decode(malformedBody))).toEqual({ payload: "�" });
    const malformed = await requestJson(
      "/api/v1/internal/control/examples",
      "POST",
      {
        Authorization: authorization,
        "Content-Type": "application/json",
        "Content-Length": String(malformedBody.length),
      },
      malformedBody,
    );
    expect(malformed).toMatchObject({ status: 400, body: { code: "invalid_json" } });
    expect(handlerCalls).toBe(0);

    const body = "{}";
    const accepted = await requestJson(
      "/api/v1/internal/control/examples",
      "POST",
      { Authorization: authorization, "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) },
      body,
    );
    expect(accepted).toMatchObject({ status: 201, body: { accepted: true } });
    expect(handlerCalls).toBe(1);
  });

  it("admits an exact request body and rejects one valid JSON byte more", async () => {
    const test = await fixture();
    const requestBoundaryBytes = 65_536;
    let handlerCalls = 0;
    const owner = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
      applicationFactory: ({ routes }) => ({
        routes: routes.extend([{
          method: "POST",
          pathPattern: "/api/v1/internal/control/body-limit",
          mutation: "declared_control" as const,
          successStatus: 201,
          handler: async () => {
            handlerCalls += 1;
            return { ok: true, body: { accepted: true } };
          },
        }]),
        close: () => undefined,
      }),
    });
    owners.push(owner);
    await owner.start();
    const authorization = await credentialAuthorization(test.paths.controlCredential);
    const envelopeBytes = Buffer.byteLength('{"payload":""}', "utf8");
    const exactBody = `{"payload":"${"x".repeat(requestBoundaryBytes - envelopeBytes)}"}`;
    const oversizedBody = `${exactBody} `;
    expect(Buffer.byteLength(exactBody)).toBe(requestBoundaryBytes);
    expect(Buffer.byteLength(oversizedBody)).toBe(requestBoundaryBytes + 1);
    expect(JSON.parse(oversizedBody)).toEqual(JSON.parse(exactBody));

    expect(await requestJson(
      "/api/v1/internal/control/body-limit",
      "POST",
      {
        Authorization: authorization,
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(exactBody)),
      },
      exactBody,
    )).toEqual(expect.objectContaining({ status: 201, body: { accepted: true } }));
    expect(handlerCalls).toBe(1);

    expect(await requestJson(
      "/api/v1/internal/control/body-limit",
      "POST",
      {
        Authorization: authorization,
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(oversizedBody)),
      },
      oversizedBody,
    )).toEqual(expect.objectContaining({ status: 413, body: expect.objectContaining({
      code: "payload_too_large",
    }) }));
    expect(handlerCalls).toBe(1);
  });

  it("enforces the global envelope and matched-path request class before method errors", async () => {
    const test = await fixture();
    const owner = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
      applicationFactory: ({ routes }) => ({
        routes: routes.extend([{
          method: "GET",
          pathPattern: "/api/v1/internal/control/example",
          mutation: "none" as const,
          successStatus: 200,
          handler: async () => ({ ok: true, body: {} }),
        }]),
        close: () => undefined,
      }),
    });
    owners.push(owner);
    await owner.start();
    const authorization = await credentialAuthorization(test.paths.controlCredential);

    const invalidHost = await requestJson(
      "/api/v1/internal/control/example", "POST", { Host: `localhost:${endpoint.port}` },
    );
    expect(invalidHost).toMatchObject({ status: 400, body: { code: "invalid_host" } });
    // The owner admits only its composed endpoint, not the production endpoint.
    const productionHost = await requestJson(
      "/api/v1/internal/control/example", "POST", { Host: productionRuntimeEndpoint.hostHeader },
    );
    expect(productionHost).toMatchObject({ status: 400, body: { code: "invalid_host" } });
    // A client composed with the same endpoint authenticates to this owner
    // over a socket to that endpoint.
    const connection = await openAuthenticatedOwnerChannel({ ownerStore: test.database.ownerStore(),
      credential: test.credential, configurationMac: test.configurationMac, endpoint });
    try {
      expect(connection.ready).toBe(true);
      expect(connection.channel.endpoint).toBe(endpoint);
      expect([connection.channel.socket.remoteAddress, connection.channel.socket.remotePort]).toEqual([endpoint.host, endpoint.port]);
    } finally { await connection.channel.close(); }
    const invalidQuery = await requestJson("/api/v1/internal/control/example?x=1", "GET");
    expect(invalidQuery).toMatchObject({ status: 400, body: { code: "query_not_supported" } });
    const invalidMethodQuery = await requestJson(
      "/api/v1/internal/control/example?x=1",
      "POST",
    );
    expect(invalidMethodQuery).toMatchObject({
      status: 400,
      body: { code: "query_not_supported" },
    });
    const invalidOrigin = await requestJson(
      "/api/v1/internal/control/example", "POST", { Origin: endpoint.origin },
    );
    expect(invalidOrigin).toMatchObject({ status: 403, body: { code: "invalid_origin" } });
    const unauthorized = await requestJson("/api/v1/internal/control/example", "POST");
    expect(unauthorized).toMatchObject({ status: 401, body: { code: "unauthorized" } });
    const oversized = await requestJson(
      "/api/v1/internal/control/example",
      "POST",
      { "Content-Length": "65537" },
      Buffer.alloc(65_537),
    );
    expect(oversized).toMatchObject({ status: 413, body: { code: "payload_too_large" } });
    const method = await requestJson(
      "/api/v1/internal/control/example", "POST", { Authorization: authorization },
    );
    expect(method).toMatchObject({ status: 405, body: { code: "method_not_allowed" } });
    expect(method.headers["allow"]).toBe("GET");

    const unknownQuery = await requestJson("/api/v1/internal/control/unknown?x=1");
    expect(unknownQuery).toMatchObject({ status: 404, body: { code: "route_not_found" } });
    const unknown = await requestJson("/api/v1/internal/control/unknown");
    expect(unknown).toMatchObject({ status: 404, body: { code: "route_not_found" } });
  });

  it("does not invoke a handler after a request body is abandoned", async () => {
    const test = await fixture();
    let handlerCalls = 0;
    const owner = createReleasedRuntimeHttpOwner({
      ...ownerTestOptions(test),
      applicationFactory: ({ routes }) => ({
        routes: routes.extend([{
          method: "POST",
          pathPattern: "/api/v1/internal/control/examples",
          mutation: "declared_control" as const,
          successStatus: 201,
          handler: async () => {
            handlerCalls += 1;
            return { ok: true, body: {} };
          },
        }]),
        close: () => undefined,
      }),
    });
    owners.push(owner);
    await owner.start();
    const authorization = await credentialAuthorization(test.paths.controlCredential);
    const socket = connectSocket({ host: endpoint.host, port: endpoint.port });
    await new Promise<void>((resolveConnect, reject) => {
      socket.once("connect", resolveConnect);
      socket.once("error", reject);
    });
    socket.write([
      "POST /api/v1/internal/control/examples HTTP/1.1",
      `Host: ${endpoint.hostHeader}`,
      `Authorization: ${authorization}`,
      "Content-Type: application/json",
      "Content-Length: 20",
      "",
      "{",
    ].join("\r\n"));
    socket.destroy();
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    expect(handlerCalls).toBe(0);
  });
});
