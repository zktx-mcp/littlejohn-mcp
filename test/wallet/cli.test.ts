import {createPresentationSnapshot} from "../../src/runtime/presentation-snapshot-server.js";
import {connectedAccountResult} from "./connection-result-fixture.js";
import {eligibleWalletAccounts} from "../../src/wallet/account-admission.js";
import {parseEvmChainId} from "../../src/evm/identities.js";
import {accountAssetsPresentationFixture} from "../account-assets/presentation-fixture.js";
import { describe, expect, it } from "vitest";

import {
  canonicalJsonStringify,
  captureCanonicalJson,
  type CanonicalJson,
} from "../../src/core/index.js";
import {
  runCli,
  type CliDependencies,
  type CliRuntimePort,
  type CliTerminalPort,
} from "../../src/cli.js";
import { operationControlResources } from "../../src/interfaces/operation-bindings.js";
import { accountAssetInterfaceBindings } from "../../src/interfaces/identities.js";
import { accountAssetInterfaceErrorMappings, createAccountAssetFailure } from "../../src/account-assets/index.js";
import { toProblemDetails } from "../../src/runtime/index.js";
import {
  runtimeReleased,
  type RuntimeShutdownOutcome,
} from "../../src/runtime/shutdown.js";
import type {
  RuntimeDispatchRequest,
  RuntimeDispatchResponse,
} from "../../src/runtime/index.js";
import {
  parseWalletManagementOperation,
  parseWalletReview,
  walletReviewDigest,
  type WalletManagementOperation,
  type WalletReview,
} from "../../src/wallet/contracts.js";
import { walletInterfaceErrorMappings } from "../../src/wallet/errors.js";
import type { TerminalQrRendering } from "../../src/wallet/terminal-qr.js";
import { openTestOwnerSession } from "../interfaces/owner-session-harness.js";

const operationId = Buffer.alloc(32, 21).toString("base64url");
const sourceId = `wallet-session:${Buffer.alloc(32, 22).toString("base64url")}`;
const disconnected = Object.freeze({ status: "disconnected" as const, reason: "no_session" as const });
const connected = Object.freeze({
  status: "connected" as const,
  connectionId: sourceId,
  namespaces: [{key: "eip155", accounts: ["eip155:1:0x1111111111111111111111111111111111111111"], methods: ["eth_sendTransaction"], events: ["accountsChanged", "chainChanged"]}],
  expiresAt: "2026-07-15T00:00:00.000Z",
});
const qr = Object.freeze({
  size: 21,
  rows: Object.freeze(Array.from({ length: 21 }, (_unused, row) =>
    Array.from({ length: 21 }, (_other, column) => (row + column) % 2 === 0 ? "1" : "0").join(""))),
});

const review = (kind: "connect" | "disconnect"): WalletReview => {
  const common = {
    contractVersion: "1" as const,
    domain: "wallet" as const,
    operationId,
    createdAt: "2026-07-14T00:00:00.000Z",
    actionExpiresAt: "2026-07-14T00:05:00.000Z",
    target: { chainId: "eip155:4663" },
  };
  const withoutDigest = kind === "connect"
    ? {
        ...common,
        kind,
        decision: {
          requiredMethods: ["eth_sendTransaction"] as const,
          optionalMethods: ["personal_sign", "eth_signTypedData_v4"] as const,
          requiredEvents: ["accountsChanged", "chainChanged"] as const,
        },
        precondition: { connectionRevision: "3", connection: disconnected },
        fixedEvidence: { sessionSourceIds: [] as const },
      }
    : {
        ...common,
        kind,
        decision: { action: "disconnect_session" as const },
        precondition: { connectionRevision: "3", targetSet: {kind: "inline" as const, targets: [{status: "available" as const, sourceId, connection: connected}]} },
      };
  return parseWalletReview({ ...withoutDigest, reviewDigest: walletReviewDigest(withoutDigest) });
};

const operation = (
  kind: "connect" | "disconnect",
  state: WalletManagementOperation["state"],
): WalletManagementOperation => {
  const admittedReview = review(kind);
  return parseWalletManagementOperation({
    contractVersion: "1",
    domain: "wallet",
    operationId,
    kind,
    initiatedBy: "cli",
    review: admittedReview,
    state,
    terminationTarget: state === "cancelling" ? "cancelled" : null,
    result: state === "completed"
      ? kind === "connect"
        ? { kind: "connected", connectionRevision: "4", connectionId: sourceId }
        : {
            kind: "disconnected", connectionRevision: "4",
          }
      : null,
    failure: null,
    peerRefusalCode: state === "rejected" ? 5000 : null,
  });
};

const successResponse = (body: unknown): RuntimeDispatchResponse => Object.freeze({
  status: 200,
  body: captureCanonicalJson(body),
});

class FakeRuntime implements CliRuntimePort {
  readonly requests: RuntimeDispatchRequest[] = [];
  readonly #handle: (request: RuntimeDispatchRequest) =>
    RuntimeDispatchResponse | Promise<RuntimeDispatchResponse>;
  startCount = 0;
  stopCount = 0;

  constructor(handle: (request: RuntimeDispatchRequest) =>
    RuntimeDispatchResponse | Promise<RuntimeDispatchResponse>) {
    this.#handle = handle;
  }

  async start(): Promise<void> { this.startCount += 1; }

  presentationPublicationKeys(): never {throw new Error("CLI does not publish MCP cards.");}

  presentationSnapshotStore(): ReturnType<CliRuntimePort["presentationSnapshotStore"]> {
    throw new Error("Wallet CLI must not request the MCP snapshot store.");
  }

  async dispatchRuntimeRequest(request: RuntimeDispatchRequest): Promise<RuntimeDispatchResponse> {
    this.requests.push(Object.freeze({ ...request }));
    return await this.#handle(request);
  }

  openOwnerSession(signal?: AbortSignal) { return openTestOwnerSession(this, signal); }

  async stop(): Promise<RuntimeShutdownOutcome> {
    this.stopCount += 1;
    return runtimeReleased;
  }
}

interface FakeTerminal {
  readonly terminal: CliTerminalPort;
  readonly output: string[];
  readonly errors: string[];
  readonly prompts: string[];
  readonly qrEvents: string[];
}

const fakeTerminal = (input: Readonly<{
  inputIsTTY?: boolean;
  outputIsTTY?: boolean;
  answer?: string;
}> = {}): FakeTerminal => {
  const output: string[] = [];
  const errors: string[] = [];
  const prompts: string[] = [];
  const qrEvents: string[] = [];
  const controller = new AbortController();
  return Object.freeze({
    output,
    errors,
    prompts,
    qrEvents,
    terminal: Object.freeze({
      inputIsTTY: input.inputIsTTY ?? true,
      outputIsTTY: input.outputIsTTY ?? true,
      columns: 120,
      rows: 80,
      interruptSignal: controller.signal,
      writeOutput(value: string): void { output.push(value); },
      writeError(value: string): void { errors.push(value); },
      writeSignature: async () => { throw new Error("This command must not deliver a signature."); },
      async showQr(_rendering: TerminalQrRendering) { qrEvents.push("show"); return "written" as const; },
      hideQr(): void { qrEvents.push("hide"); },
      async readLine(prompt: string): Promise<string> {
        prompts.push(prompt);
        return input.answer ?? "n";
      },
      dispose(): void { qrEvents.push("dispose"); },
    }),
  });
};

const dependencies = (
  runtime: FakeRuntime,
  terminal: FakeTerminal,
): CliDependencies => Object.freeze({
  createRuntime: async () => runtime,
  terminal: terminal.terminal,
  waitForPoll: async () => undefined,
  createMcp: () => { throw new Error("Wallet CLI must not create MCP."); },
});

const bodyOf = (request: RuntimeDispatchRequest): CanonicalJson | undefined =>
  request.method === "POST" ? request.body : undefined;

describe("wallet CLI final operation projection", () => {
  it("requires an interactive terminal before creating runtime or a Review", async () => {
    let runtimeCreated = false;
    const runtime = new FakeRuntime(() => { throw new Error("must not dispatch"); });
    const terminal = fakeTerminal({ inputIsTTY: false });
    const result = await runCli(["wallet", "connect"], {
      ...dependencies(runtime, terminal),
      createRuntime: async () => {
        runtimeCreated = true;
        return runtime;
      },
    });

    expect(result.exitCode).toBe(walletInterfaceErrorMappings.get("interactive_terminal_required").cliExitCode);
    expect(runtimeCreated).toBe(false);
    expect(runtime.requests).toEqual([]);
  });

  it("prints the complete immutable Review and decline creates no operation", async () => {
    const admittedReview = review("disconnect");
    const runtime = new FakeRuntime((request) => {
      expect(request.path).toBe(operationControlResources.wallet.reviews);
      return successResponse({ status: "review", review: admittedReview });
    });
    const terminal = fakeTerminal({ answer: "no" });

    const result = await runCli(["wallet", "disconnect"], dependencies(runtime, terminal));
    expect(result.exitCode).toBe(0);
    expect(runtime.requests).toHaveLength(1);
    expect(bodyOf(runtime.requests[0]!)).toEqual({ kind: "disconnect" });
    expect(terminal.output.join("\n")).not.toContain(admittedReview.reviewDigest);
    expect(terminal.output.join("\n")).toContain("Disconnect wallet");
    expect(terminal.output.join("\n")).toContain("Network: Ethereum Mainnet");
    expect(terminal.output.join("\n")).not.toContain("Robinhood Chain");
    expect(terminal.output.join("\n")).toContain("Not submitted. This CLI request sent no wallet request.");
  });

  it("shows every unresolved disconnect source before a direct decision", async () => {
    const { reviewDigest: _digest, ...base } = review("disconnect");
    const ids = [sourceId, `wallet-session:${Buffer.alloc(32, 10).toString("base64url")}`].sort();
    const input = { ...base,
      precondition: {connectionRevision: "3", targetSet: {kind: "inline", targets: ids.map(sourceId => ({status: "unavailable", sourceId, reason: "revalidation_required"}))}},
    };
    const admitted = parseWalletReview({ ...input, reviewDigest: walletReviewDigest(input) });
    const runtime = new FakeRuntime(() => successResponse({ status: "review", review: admitted }));
    const terminal = fakeTerminal({ answer: "n" });
    expect((await runCli(["wallet", "disconnect"], dependencies(runtime, terminal))).exitCode).toBe(0);
    const text = terminal.output.join("\n");
    expect(text).toContain("This disconnects the listed connections, including their approved accounts and networks.");
    for (const id of ids) expect(text).toContain(`Wallet: ${id}`);
    expect(text).not.toContain("Connected address:");
    expect(runtime.requests).toHaveLength(1);
  });

  const rhAccount = `eip155:4663:0x${"34".repeat(20)}`;
  const ethAccount = `eip155:1:0x${"34".repeat(20)}`;
  it.each([
    {accounts: [ethAccount], chain: undefined, failure: "wallet_account_unavailable", command: "littlejohn-mcp read assets --active --chain eip155:1"},
    {accounts: [ethAccount, `eip155:1:0x${"78".repeat(20)}`], chain: "eip155:1", failure: "wallet_account_selection_required", command: "littlejohn-mcp wallet select-account --chain eip155:1"},
    {accounts: [rhAccount], chain: "eip155:1", failure: "wallet_account_unavailable", command: null},
    {accounts: [ethAccount, rhAccount], chain: undefined, failure: null, command: null},
  ])("preserves the balance target and gives one applicable next action ($chain, $failure)", async ({accounts, chain, failure, command}) => {
    const {data: session} = await connectedAccountResult(accounts);
    if (session.status !== "connected") throw new Error("Expected an admitted session.");
    const runtime = new FakeRuntime(request => {
      if (request.path === operationControlResources.wallet.reviews) return successResponse({
        status: "current_connection", connectionRevision: "4", connectionId: session.connectionId});
      if (request.path !== accountAssetInterfaceBindings.collection.control.path) throw new Error("Unexpected follow-up.");
      const input = bodyOf(request) as {chainId?: string; account: unknown};
      expect(input.chainId).toBe(chain);
      expect(input.account).toEqual({kind: "active_wallet"});
      const eligible = eligibleWalletAccounts(session.namespaces, parseEvmChainId(input.chainId ?? "eip155:4663"), []);
      if (eligible.length === 1) return successResponse(accountAssetsPresentationFixture().result);
      const code = eligible.length === 0 ? "wallet_account_unavailable" : "wallet_account_selection_required";
      const problem = toProblemDetails(createAccountAssetFailure(code), accountAssetInterfaceErrorMappings);
      return {status: problem.status, body: captureCanonicalJson(problem)};
    });
    const terminal = fakeTerminal();
    expect((await runCli(["wallet", "connect", ...(chain ? ["--chain", chain] : [])], dependencies(runtime, terminal))).exitCode).toBe(0);
    expect(runtime.requests).toHaveLength(2);
    const error = terminal.errors.join("");
    if (command !== null) expect(error).toContain(command);
    expect(error.match(/littlejohn-mcp /g) ?? []).toHaveLength(command === null ? 0 : 1);
    if (failure === null) expect(terminal.output.join("")).toContain("Network: Robinhood Chain");
    else expect(error).toContain(`Error code: ${failure}`);
  });

  it("carries an explicit Ethereum balance network through connection and the retry hint", async () => {
    const problem = toProblemDetails(createAccountAssetFailure("state_conflict"), accountAssetInterfaceErrorMappings);
    const runtime = new FakeRuntime(request => {
      if (request.path === operationControlResources.wallet.reviews) return successResponse({
        status: "current_connection", connectionRevision: "4", connectionId: sourceId});
      if (request.path !== accountAssetInterfaceBindings.collection.control.path) throw new Error("Unexpected request.");
      expect(bodyOf(request)).toMatchObject({chainId: "eip155:1", account: {kind: "active_wallet"}});
      return {status: problem.status, body: captureCanonicalJson(problem)};
    });
    const terminal = fakeTerminal();
    await runCli(["wallet", "connect", "--chain", "eip155:1"], dependencies(runtime, terminal));
    expect(terminal.errors.join("")).toContain("Retry with: littlejohn-mcp read assets --active --chain eip155:1");
  });

  it.each(["new", "existing"] as const)(
    "hands the active account to asset reads after a %s connection without relabelling a read failure", async (mode) => {
      const completed = operation("connect", "completed");
      const failure = createAccountAssetFailure("state_conflict");
      const problem = toProblemDetails(failure, accountAssetInterfaceErrorMappings);
      let assetReads = 0;
      const runtime = new FakeRuntime((request) => {
        if (request.path === operationControlResources.wallet.reviews) return successResponse(mode === "new"
          ? { status: "review", review: review("connect") }
          : { status: "current_connection", connectionRevision: "4", connectionId: sourceId });
        if (request.path === operationControlResources.wallet.decisions) return successResponse(completed);
        if (request.path === accountAssetInterfaceBindings.collection.control.path) {
          assetReads += 1;
          expect(bodyOf(request)).toMatchObject({ account: { kind: "active_wallet" } });
          return { status: problem.status, body: captureCanonicalJson(problem) };
        }
        throw new Error(`Unexpected request ${request.path}`);
      });
      const terminal = fakeTerminal({ answer: "y" });
      const result = await runCli(["wallet", "connect"], dependencies(runtime, terminal));
      expect(result.exitCode).toBe(0);
      expect(assetReads).toBe(1);
      expect(terminal.errors.join("")).toBe("Request failed\nThe information used for this request has changed.\nError details\nError code: state_conflict\nReported reason: Local state changed before the request completed.\nRetry with: littlejohn-mcp read assets --active\n");
      expect(terminal.output.join("")).not.toContain(sourceId);
      if (mode === "new") expect(terminal.output.join("")).toContain("A wallet connection was established for this request.");
      expect(runtime.requests.filter((request) => request.path === operationControlResources.wallet.decisions)).toHaveLength(mode === "new" ? 1 : 0);
    },
  );

  it("uses the same Review/action owner, presents active QR, and observes only the exact operation", async () => {
    const admittedReview = review("connect");
    const awaiting = operation("connect", "awaiting_wallet_approval");
    const rejected = operation("connect", "rejected");
    let presentationReads = 0;
    const runtime = new FakeRuntime((request) => {
      if (request.path === operationControlResources.wallet.reviews) {
        return successResponse({ status: "review", review: admittedReview });
      }
      if (request.path === operationControlResources.wallet.decisions) return successResponse(awaiting);
      if (request.path === operationControlResources.wallet.presentation(operationId)) {
        presentationReads += 1;
        return successResponse(presentationReads === 1
          ? { operation: awaiting, qr }
          : { operation: rejected });
      }
      throw new Error(`Unexpected request ${request.method} ${request.path}`);
    });
    const terminal = fakeTerminal({ answer: "y" });

    const result = await runCli(["wallet", "connect"], dependencies(runtime, terminal));
    expect(result.exitCode).toBe(walletInterfaceErrorMappings.get("wallet_user_rejected").cliExitCode);
    expect(runtime.requests.map(({ path }) => path)).toEqual([
      operationControlResources.wallet.reviews,
      operationControlResources.wallet.decisions,
      operationControlResources.wallet.presentation(operationId),
      operationControlResources.wallet.presentation(operationId),
    ]);
    expect(bodyOf(runtime.requests[1]!)).toEqual({ review: admittedReview, initiatedBy: "cli" });
    expect(terminal.qrEvents).toEqual(["show", "hide", "dispose"]);
    expect(terminal.errors.join("")).toContain("wallet_user_rejected");
  });

  it("redraws a fitting resized QR and withdraws it below either dimension without changing its operation", async () => {
    const awaiting = operation("connect", "awaiting_wallet_approval");
    const rejected = operation("connect", "rejected");
    // The 21-module matrix and four-module quiet zone require 30 columns
    // (including the spare column) and 15 rows at two vertical modules per cell.
    const sizes = [[40, 20], [40, 20], [50, 25], [29, 25], [50, 14], [30, 15]] as const;
    let current = 0;
    let presentationReads = 0;
    const runtime = new FakeRuntime((request) => {
      if (request.path === operationControlResources.wallet.reviews) return successResponse({ status: "review", review: review("connect") });
      if (request.path === operationControlResources.wallet.decisions) return successResponse(awaiting);
      if (request.path === operationControlResources.wallet.presentation(operationId)) {
        current = presentationReads++;
        return successResponse(current < sizes.length ? { operation: awaiting, qr } : { operation: rejected });
      }
      throw new Error(`Unexpected request ${request.path}`);
    });
    const captured = fakeTerminal({ answer: "y" });
    const observed: string[] = [];
    const terminal: FakeTerminal = { ...captured, terminal: {
      ...captured.terminal,
      get columns() { return sizes[Math.min(current, sizes.length - 1)]![0]; },
      get rows() { return sizes[Math.min(current, sizes.length - 1)]![1]; },
      async showQr(rendering) { expect(rendering.minimum).toEqual({ columns: 30, rows: 15 }); observed.push(`show:${current}`); return "written" as const; },
      hideQr() { observed.push(`hide:${current}`); },
    } };
    const result = await runCli(["wallet", "connect"], dependencies(runtime, terminal));
    expect(result.exitCode).toBe(walletInterfaceErrorMappings.get("wallet_user_rejected").cliExitCode);
    expect(observed).toEqual(["show:0", "show:2", "hide:3", "show:5", "hide:6"]);
    expect(captured.output.join("")).toContain("Minimum terminal dimensions for this QR: 30 columns x 15 rows");
    expect(runtime.requests.filter(request => request.path === operationControlResources.wallet.decisions)).toHaveLength(1);
    expect(runtime.requests.every(request => [operationControlResources.wallet.reviews,
      operationControlResources.wallet.decisions, operationControlResources.wallet.presentation(operationId)].includes(request.path))).toBe(true);
  });

  it("cancels only after exact read and sends the complete correlation tuple", async () => {
    const awaiting = operation("connect", "awaiting_wallet_approval");
    const cancelled = operation("connect", "cancelled");
    const runtime = new FakeRuntime((request) => {
      if (request.path === operationControlResources.wallet.operation(operationId)) {
        return successResponse(awaiting);
      }
      if (request.path === operationControlResources.wallet.cancellation(operationId)) {
        return successResponse(cancelled);
      }
      throw new Error(`Unexpected request ${request.path}`);
    });
    const terminal = fakeTerminal({ answer: "y" });

    const result = await runCli(["wallet", "cancel", operationId], dependencies(runtime, terminal));
    expect(result.exitCode).toBe(0);
    expect(runtime.requests.map(({ path }) => path)).toEqual([
      operationControlResources.wallet.operation(operationId),
      operationControlResources.wallet.cancellation(operationId),
    ]);
    expect(bodyOf(runtime.requests[1]!)).toEqual({
      operationId,
      reviewDigest: awaiting.review.reviewDigest,
      expectedState: "awaiting_wallet_approval",
      connectionRevision: awaiting.review.precondition.connectionRevision,
    });
    expect(terminal.output.join("")).toContain("This connection request was cancelled in Little John MCP.");
  });

  it("keeps the reviewed Ethereum session in the disconnect result and its independent redisplay", async () => {
    const completed = operation("disconnect", "completed");
    const runtime = new FakeRuntime(request => {
      if (request.path === operationControlResources.wallet.reviews) return successResponse({status: "review", review: completed.review});
      if (request.path === operationControlResources.wallet.decisions || request.path === operationControlResources.wallet.operation(operationId)) return successResponse(completed);
      throw new Error("Only the reviewed operation may be accessed.");
    });
    const terminal = fakeTerminal({answer: "y"});
    expect((await runCli(["wallet", "disconnect"], dependencies(runtime, terminal))).exitCode).toBe(0);
    const firstOutput = terminal.output.join("");
    expect(firstOutput.match(/Network: Ethereum Mainnet/g)).toHaveLength(2);
    expect(firstOutput).not.toContain("Robinhood Chain");
    const other = fakeTerminal();
    expect((await runCli(["wallet", "operation", operationId], dependencies(runtime, other))).exitCode).toBe(0);
    for (const text of [firstOutput.slice(firstOutput.indexOf("Completed")), other.output.join("")]) {
      expect(text).toContain("The listed wallet connections were disconnected");
      expect(text).toContain(sourceId);
      expect(text).toContain("eip155:1:0x1111111111111111111111111111111111111111");
      expect(text).toContain("Network: Ethereum Mainnet");
      expect(text).not.toContain("Robinhood Chain");
    }
    expect(runtime.requests.map(request => request.path)).toEqual([operationControlResources.wallet.reviews,
      operationControlResources.wallet.decisions, operationControlResources.wallet.operation(operationId)]);
  });

  it("blocks confirmation on missing target facts but retains a completed disconnect on redisplay", async () => {
    const original = review("disconnect");
    if (original.kind !== "disconnect" || original.precondition.targetSet.kind !== "inline") throw new Error("Inline disconnect targets required.");
    const snapshot = (contractId: string, input: CanonicalJson, value: unknown) => {
      const saved = createPresentationSnapshot({contractId, contractVersion: "1", normalizedInput: input, admittedResult: captureCanonicalJson(value)});
      if (saved.status !== "available") throw new Error("Expected valid target snapshot.");
      return {snapshotId: saved.value.snapshotId, contractId, contractVersion: "1", resultDigest: saved.value.resultDigest, resultLength: saved.value.resultBytes.length};
    };
    const facts = snapshot("wallet.disconnect_target", {sourceId}, original.precondition.targetSet.targets[0]);
    const manifest = snapshot("wallet.disconnect_targets", {operationId, connectionRevision: "3"}, [{sourceId, facts}]);
    const {reviewDigest: _digest, ...base} = original;
    const unsigned = {...base, precondition: {...original.precondition, targetSet: {kind: "snapshot", reference: manifest}}};
    const saved = parseWalletReview({...unsigned, reviewDigest: walletReviewDigest(unsigned)});
    const completed = parseWalletManagementOperation({...operation("disconnect", "completed"), review: saved});
    let reads = 0;
    class MissingTargets extends FakeRuntime {
      override presentationSnapshotStore(): ReturnType<CliRuntimePort["presentationSnapshotStore"]> {
        const unused = (): never => {throw new Error("Expected only the target manifest read.");};
        return {read: unused, readMetadata: unused, readResultChunk: ({snapshotId}) => {
          expect(snapshotId).toBe(manifest.snapshotId);
          reads++;
          return {status: "unavailable", reason: "snapshot_missing"};
        }};
      }
    }
    const runtime = new MissingTargets(request => {
      if (request.path === operationControlResources.wallet.reviews) return successResponse({status: "review", review: saved});
      if (request.path === operationControlResources.wallet.operation(operationId)) return successResponse(completed);
      throw new Error("No new decision allowed.");
    });
    const before = fakeTerminal({answer: "y"});
    expect((await runCli(["wallet", "disconnect"], dependencies(runtime, before))).exitCode).not.toBe(0);
    expect(before.prompts).toEqual([]);
    const after = fakeTerminal();
    expect((await runCli(["wallet", "operation", operationId], dependencies(runtime, after))).exitCode).toBe(0);
    expect(after.output.join("")).toContain("The listed wallet connections were disconnected");
    expect(after.errors.join("")).toContain("Details unavailable");
    expect(reads).toBe(2);
    expect(runtime.requests.map(request => request.path)).toEqual([operationControlResources.wallet.reviews,
      operationControlResources.wallet.operation(operationId)]);
  });

  it("renders an exact durable terminal operation as lossless canonical JSON", async () => {
    const completed = operation("disconnect", "completed");
    const runtime = new FakeRuntime((request) => {
      expect(request.path).toBe(operationControlResources.wallet.operation(operationId));
      return successResponse(completed);
    });
    const terminal = fakeTerminal();

    const result = await runCli(
      ["wallet", "operation", operationId, "--json"],
      dependencies(runtime, terminal),
    );
    expect(result.exitCode).toBe(0);
    expect(terminal.output).toEqual([`${canonicalJsonStringify(completed as unknown as CanonicalJson)}\n`]);
  });

  it("does not resend a decision when its response and exact recovery read are unavailable", async () => {
    const admittedReview = review("disconnect");
    let decisionCalls = 0;
    const runtime = new FakeRuntime((request) => {
      if (request.path === operationControlResources.wallet.reviews) {
        return successResponse({ status: "review", review: admittedReview });
      }
      if (request.path === operationControlResources.wallet.decisions) {
        decisionCalls += 1;
        throw new Error("response unavailable after send");
      }
      if (request.path === operationControlResources.wallet.operation(operationId)) {
        throw new Error("exact recovery unavailable");
      }
      throw new Error(`Unexpected request ${request.path}`);
    });
    const terminal = fakeTerminal({ answer: "y" });

    const result = await runCli(["wallet", "disconnect"], dependencies(runtime, terminal));
    expect(result.exitCode).toBe(8);
    expect(decisionCalls).toBe(1);
    expect(runtime.requests.map(({ path }) => path)).toEqual([
      operationControlResources.wallet.reviews,
      operationControlResources.wallet.decisions,
      operationControlResources.wallet.operation(operationId),
    ]);
    expect(terminal.errors.join("")).toContain("Do not repeat it.");
  });
});
