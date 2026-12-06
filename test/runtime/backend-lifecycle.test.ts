import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { assertProductionEndpointAvailable } from "../../scripts/release/release-support.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createWorkerRelay } from "../wallet/worker-relay.js";
import { parseUtcTimestamp } from "../../src/core/index.js";
import { keccak256FromUtf8 } from "../../src/evm/keccak256.js";
import { createPresentationSnapshotResource } from "../../src/interfaces/mcp-app/contracts.js";
import { receiptApplicationContracts } from "../../src/receipt-activity/application-contracts.js";

const packageRoot = process.env["LITTLEJOHN_MCP_TEST_PACKAGE_ROOT"];
const dist = packageRoot ? new URL("dist/", pathToFileURL(`${packageRoot}/`)) : new URL("../../dist/", import.meta.url);
const { RuntimeClient } = await import(new URL("runtime/client.js", dist).href) as typeof import("../../src/runtime/client.js");
const { LocalOperationClient } = await import(new URL("interfaces/operation-client.js", dist).href) as typeof import("../../src/interfaces/operation-client.js");
const { operationInterfaceBindings: bindings, walletOperationPresentationIdentity } = await import(new URL("interfaces/operation-bindings.js", dist).href) as typeof import("../../src/interfaces/operation-bindings.js");
const { runRuntimeManagement } = await import(new URL("runtime/management-client.js", dist).href) as typeof import("../../src/runtime/management-client.js");
const { openRuntimeProfileReader, ProductDatabase } = await import(new URL("runtime/database.js", dist).href) as typeof import("../../src/runtime/database.js");
// The compiled backend is composed with the production location; the endpoint
// value and its admission come from the same compiled modules.
const { productionRuntimeEndpoint } = await import(new URL("runtime/http-boundary.js", dist).href) as typeof import("../../src/runtime/http-boundary.js");
const { createRuntimeLocation, productionRuntimeLocationSource } = await import(new URL("runtime/runtime-location.js", dist).href) as typeof import("../../src/runtime/runtime-location.js");
const cleanup: (() => Promise<unknown>)[] = [];
const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ESRCH") return false; throw error; }
};
// This file qualifies the compiled backend on the production runtime endpoint
// and refuses before any backend starts when another process holds it.
beforeAll(assertProductionEndpointAvailable);
afterEach(async () => {
  const failures: unknown[] = [];
  for (const close of cleanup.splice(0).reverse()) {
    try { await close(); } catch (error) { failures.push(error); }
  }
  if (failures.length !== 0) throw new AggregateError(failures, "Compiled backend qualification cleanup failed.");
});

const command = async (kind: "status" | "stop", directory: string, environment: Record<string, string> = {}) => {
  const call = await runRuntimeManagement({ kind, json: true },
    { location: productionRuntimeLocationSource, environment: { ...environment, LITTLEJOHN_MCP_DATA_DIR: directory } });
  try { return call.result; } finally { await call.close(); }
};

const backendFixture = async (delayBootstrap = false, environment: Record<string, string> = {}) => {
  const directory = await mkdtemp(join(tmpdir(), "littlejohn-backend-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const relay = await createWorkerRelay(packageRoot ? new URL("package.json", pathToFileURL(`${packageRoot}/`)) : undefined);
  cleanup.push(() => relay.close());
  const gate = join(directory, "bootstrap-gate");
  const createTransport = () => new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL("./backend-client-entry.mjs", import.meta.url))], stderr: "ignore",
    env: { ...environment, PATH: process.env["PATH"] ?? "", ...(packageRoot ? { LITTLEJOHN_MCP_TEST_PACKAGE_ROOT: packageRoot } : {}), LITTLEJOHN_MCP_DATA_DIR: directory,
      LITTLEJOHN_MCP_TEST_RELAY_PORT: String(relay.port),
      ...(delayBootstrap ? { LITTLEJOHN_MCP_TEST_BACKEND_GATE: gate } : {}) } });
  cleanup.push(async () => {
    if (delayBootstrap) await writeFile(gate, "continue");
    // Foreground cleanup precedes this step; a detached bootstrap may still be
    // finishing. Do not remove its profile after a premature port-absence read.
    let candidates: number[] = [];
    let backendAvailable = false;
    await vi.waitFor(async () => {
      candidates = (await readdir(directory)).filter(name => name.startsWith("backend-candidate-"))
        .map(name => Number(name.slice("backend-candidate-".length)));
      if (!candidates.some(alive)) { backendAvailable = false; return; }
      const status = await command("status", directory, environment);
      backendAvailable = "phase" in status;
      expect(backendAvailable).toBe(true);
    }, { timeout: 15000 });
    if (backendAvailable) {
      const result = await command("stop", directory, environment);
      expect("status" in result && result.status).toBe("released");
    }
    await vi.waitFor(() => { expect(candidates.some(alive)).toBe(false); }, { timeout: 10000 });
  });
  const connectClient = async (name: string, app = false) => {
    const transport = createTransport();
    const client = new Client({ name, version: "1" }, app ? {capabilities:{extensions:{
      "io.modelcontextprotocol/ui": {mimeTypes:["text/html;profile=mcp-app"]},
    }}} : undefined);
    cleanup.push(async () => { await client.close(); await transport.close(); });
    await client.connect(transport);
    return { client, transport };
  };
  const externalAttempts = async () => {
    const db = await openRuntimeProfileReader(join(directory, "littlejohn.sqlite3"));
    try {
      const owner = db.readOwner();
      if (!owner) throw new Error("The request requires its own independent backend.");
      return (await stat(join(directory, `backend-egress-${owner.processId}`))).size;
    } finally {
      db.close();
    }
  };
  return { directory, relay, gate, connectClient, externalAttempts };
};

describe("compiled independent backend", () => {
  it.each([
    {transfers:true,approvals:true},
    {transfers:false,approvals:true},
    {transfers:true,approvals:false},
  ])("displays ordinary Ethereum receipt coverage for transfers=$transfers and approvals=$approvals", async coverage => {
    const environment = {LITTLEJOHN_MCP_ETHEREUM_RPC_URL:"https://ethereum.invalid"};
    const {directory, connectClient, externalAttempts} = await backendFixture(false, environment);
    const rpc = join(directory,"offline-ethereum-rpc.json");
    const account = {chainId:"eip155:1",address:"0x"+"12".repeat(20)};
    const counterparty = "0x"+"56".repeat(20);
    const usdc = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
    const transactionHash = "0x"+"ab".repeat(32);
    const input = {account,transactionHash};
    const list = {account,cursor:null};
    const retiredUri = await (async () => {
      const db = await ProductDatabase.open(join(directory,"littlejohn.sqlite3"),parseUtcTimestamp(new Date().toISOString()));
      try {
        const snapshot = db.presentationSnapshotStore().commit({contractId:"activity.get_transaction",contractVersion:"6",
          normalizedInput:input,admittedResult:null});
        if (snapshot.status !== "available") throw new Error("Expected a stored snapshot from the retired contract.");
        return createPresentationSnapshotResource(snapshot.value,input).descriptor.snapshotUri;
      } finally {db.close();}
    })();
    const position = {blockNumber:"0x64",blockHash:"0x"+"cd".repeat(32),transactionIndex:"0x0"};
    const block = {number:position.blockNumber,hash:position.blockHash,timestamp:"0x68aa0000",transactions:[transactionHash]};
    const earlier = {number:"0x63",hash:"0x"+"ef".repeat(32),timestamp:"0x68a9fff0",transactions:[]};
    const transaction = {...position,hash:transactionHash,chainId:"0x1",from:account.address,to:counterparty,
      value:"0x0",input:"0x",nonce:"0x1",gas:"0x5208",type:"0x2",maxFeePerGas:"0x5",maxPriorityFeePerGas:"0x1",accessList:[]};
    const word = (n: number) => "0x"+n.toString(16).padStart(64,"0");
    const topic = (address: string) => "0x"+address.slice(2).padStart(64,"0");
    const transfer = (from: string, to: string, logIndex: string) => ({...position,transactionHash,address:usdc,logIndex,
      topics:["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",topic(from),topic(to)],data:word(20),removed:false});
    const approval = {...position,transactionHash,address:usdc,logIndex:"0x1",removed:false,
      topics:[keccak256FromUtf8("Approval(address,address,uint256)"),topic(account.address),topic(counterparty)],data:word(7)};
    const setProviderReceipt = async (changed: boolean) => {
      const receipt = {...position,transactionHash,from:account.address,to:counterparty,type:"0x2",status:"0x1",cumulativeGasUsed:"0x5208",
        gasUsed:"0x5208",effectiveGasPrice:"0x5",contractAddress:null,
        logs:[transfer(counterparty,account.address,"0x0"),approval,
          ...(!coverage.transfers || changed ? [{...transfer(account.address,counterparty,"0x2"),data:changed?word(20):"0x"}] : []),
          ...(!coverage.approvals ? [{...approval,logIndex:"0x3",data:"0x"}] : [])]};
      const entries = [
        {method:"eth_chainId",params:[],result:"0x1"},
        {method:"eth_getTransactionByHash",params:[transactionHash],result:transaction},
        {method:"eth_getTransactionReceipt",params:[transactionHash],result:receipt},
        {method:"eth_getBlockByHash",params:[block.hash,false],result:block},
        {method:"eth_getBlockByNumber",params:["latest",false],result:block},
        {method:"eth_getBlockByNumber",params:[block.number,false],result:block},
        {method:"eth_getBlockByNumber",params:[earlier.number,false],result:earlier},
        {method:"eth_getBlockByNumber",params:["safe",false],result:block},
        {method:"eth_getBlockByNumber",params:["finalized",false],result:changed?block:earlier},
        {method:"eth_call",params:[{to:usdc,data:"0x313ce567"},{blockHash:block.hash,requireCanonical:true}],result:word(6)},
      ];
      await writeFile(rpc,JSON.stringify(entries));
    };
    await setProviderReceipt(false);
    const {client} = await connectClient("ethereum-activity-package");
    const inspect = () => client.callTool({name:"activity_inspect_transaction",arguments:input});
    const get = () => client.callTool({name:"activity_get_transaction",arguments:input});
    const getList = () => client.callTool({name:"activity_list_transactions",arguments:list});
    const structured = (reply: Awaited<ReturnType<Client["callTool"]>>) => reply.structuredContent as Record<string, unknown> | undefined;
    const admitted = await inspect();
    expect(admitted.structuredContent, await readFile(rpc+".calls","utf8").catch(()=>"No offline RPC request reached the fixture.")).toMatchObject({
      status:"observed",observation:"included",recorded:true,failure:null,
    });
    const original = structured(await get())?.["value"];
    expect(original).toMatchObject({account,transactionHash,inspection:{meta:{contractVersion:"5"},data:{
      finality:{status:"safe"},usdcLogCoverage:coverage,effectComparison:"unavailable",
      movements:[{direction:"received",amount:{raw:"20",decimals:{status:"available",value:"6"}}}],
    }}});
    if (coverage.transfers && coverage.approvals) {
      await setProviderReceipt(true);
      expect((await inspect()).structuredContent).toMatchObject({status:"unavailable",observation:"included",recorded:true,
        failure:{error:{code:"source_inconsistent"}}});
    }
    const beforeReads = await readFile(rpc+".calls","utf8");
    expect(structured(await get())?.["value"]).toEqual(original);
    const page = {account,records:[original],nextCursor:null};
    expect((await getList()).structuredContent).toEqual(page);
    const cli = async (...args: string[]) => promisify(execFile)(process.execPath, [fileURLToPath(new URL("cli.js",dist)),
      "activity",...args,"--address",account.address,"--chain",account.chainId], {env:{...environment,
      PATH:process.env["PATH"]??"",LITTLEJOHN_MCP_DATA_DIR:directory},timeout:15000});
    expect(JSON.parse((await cli("get",transactionHash,"--json")).stdout)).toEqual(original);
    expect(JSON.parse((await cli("list","--json")).stdout)).toEqual(page);
    const checkDisplay = (text: string) => {
      expect(text).toContain(transactionHash);
      expect(text).toContain("Approved amount: 0.000007 USDC.");
      if (coverage.transfers) {
        expect(text).toContain("Received: 0.00002 USDC.");
        expect(text).not.toContain("USDC transfer coverage is incomplete.");
      } else {
        expect(text).toContain("Received from decoded USDC transfers (partial): 0.00002 USDC.");
        expect(text).toContain("USDC transfer coverage is incomplete.");
        expect(text).not.toContain("Received: 0.00002 USDC.");
      }
      if (coverage.approvals) expect(text).not.toContain("USDC approval coverage is incomplete.");
      else expect(text).toContain("USDC approval coverage is incomplete.");
    };
    checkDisplay((await cli("get",transactionHash)).stdout);
    const {transactionRecordSections,transactionListSections,transactionSectionsText} =
      await import(new URL("interfaces/exchange-presentation.js",dist).href) as typeof import("../../src/interfaces/exchange-presentation.js");
    const {client: app} = await connectClient("ethereum-activity-card-package",true);
    const retiredChunk = await app.callTool({name:"presentation_get_snapshot_chunk",arguments:{snapshotUri:retiredUri,index:0}});
    expect(retiredChunk.structuredContent).toMatchObject({kind:"presentation_unavailable",reason:"snapshot_inconsistent"});
    for (const [capabilityId, args, value] of [["activity.get_transaction",input,original],["activity.list_transactions",list,page]] as const) {
      const created = await app.callTool({name:"presentation_start_read",arguments:{capabilityId,input:args}});
      const cardId = structured(created)?.["cardId"];
      expect(typeof cardId).toBe("string");
      await vi.waitFor(async () => {
        const reply = await app.callTool({name:"presentation_get_card",arguments:{kind:"card",cardId}});
        const display = structured(reply)?.["display"] as {kind?:string;resource?:{descriptor:{contractVersion:string; snapshotUri:string; resultChunkCount:number}}};
        expect(display?.kind).toBe("snapshot");
        const descriptor = display.resource!.descriptor;
        expect(descriptor.contractVersion).toBe("7");
        const bytes: Buffer[] = [];
        for (let index=0; index<descriptor.resultChunkCount; index++) {
          const chunk = await app.callTool({name:"presentation_get_snapshot_chunk",arguments:{snapshotUri:descriptor.snapshotUri,index}});
          expect(structured(chunk)?.["kind"]).toBe("presentation_snapshot_chunk");
          bytes.push(Buffer.from(String(structured(chunk)?.["canonicalBase64"]),"base64"));
        }
        const stored: unknown = JSON.parse(Buffer.concat(bytes).toString("utf8"));
        expect(stored).toEqual(value);
        if (capabilityId === "activity.get_transaction") {
          const contract = receiptApplicationContracts.get;
          const record = contract.parsePublicSuccess(contract.parseInput(input),stored);
          if (!record) throw new Error("Expected a stored transaction.");
          checkDisplay(transactionSectionsText(transactionRecordSections(record)));
        } else {
          const contract = receiptApplicationContracts.list;
          checkDisplay(transactionSectionsText(transactionListSections(contract.parsePublicSuccess(contract.parseInput(list),stored))));
        }
      }, {timeout:5000});
    }
    expect(await readFile(rpc+".calls","utf8")).toBe(beforeReads);
    expect(beforeReads).not.toContain("debug_traceTransaction");
    expect(await externalAttempts()).toBe(0);
  }, 60000);

  it("resolves the registered Ethereum history market before any external request with no Ethereum RPC", async () => {
    const { connectClient, externalAttempts } = await backendFixture();
    const { client } = await connectClient("ethereum-history-test");
    const result = await client.callTool({
      name: "market_get_trade_history",
      arguments: { chainId: "eip155:1", native: true, period: { count: 1, unit: "day" } },
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: false, error: { code: "chain_response_unavailable" } });
    expect(await externalAttempts()).toBe(0);
  }, 60000);

  it.each(["absent", "flatCallTracer"] as const)("checks the Wallet for Ethereum swaps only with the configured trace source (%s)", async mode => {
    const { connectClient, externalAttempts } = await backendFixture(false, {
      LITTLEJOHN_MCP_ETHEREUM_RPC_URL: "https://ethereum.invalid",
      ...(mode === "flatCallTracer" ? { LITTLEJOHN_MCP_ETHEREUM_SWAP_TRACE: mode } : {}),
    });
    const { client } = await connectClient("ethereum-swap-test");
    await vi.waitFor(async () => {
      const wallet = await client.callTool({ name: "wallet_get_connection", arguments: {} });
      expect(wallet.structuredContent).toMatchObject({ ok: true, data: { status: "disconnected", reason: "no_session" } });
    }, { timeout: 20000 });
    const attempts = await externalAttempts();
    const result = await client.callTool({
      name: "exchange_start_review",
      arguments: {
        chainId: "eip155:1", account: { kind: "active_wallet" }, direction: "sell",
        poolId: "0x21c67e77068de97969ba93d4aab21826d33ca12bb9f565d8496e8fda8a82ca27",
        conditions: { basis: "sent", inputRelation: "equal", inputAmount: "1", outputRelation: "at_least", outputAmount: "1" },
        fees: { maxFeePerGas: "10", maxPriorityFeePerGas: "1" },
        deadline: new Date((Math.floor(Date.now() / 1000) + 60) * 1000).toISOString(),
      },
    });
    if (mode === "absent") {
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ state: "blocked", failure: { error: { code: "exchange_chain_action_unsupported" } } });
    } else {
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ ok: false, error: { code: "wallet_not_connected" } });
    }
    expect(await externalAttempts()).toBe(attempts);
  }, 60000);

  it.each(["EOF", "SIGTERM", "SIGKILL"] as const)("keeps the admitted Wallet connection and SDK source after launcher %s", async termination => {
    const { directory, relay, gate, connectClient } = await backendFixture(termination === "EOF");
    const { client, transport } = await connectClient("backend-lifetime-test");
    expect((await client.listTools()).tools.length > 0).toBe(true);
    // This fresh local ledger is available at application readiness and does
    // not require SDK readiness. Wallet evidence is admitted separately below.
    const localAccount = { chainId: "eip155:4663", address: "0x1111111111111111111111111111111111111111" };
    const readLocalLedger = (mcp: Client) => mcp.callTool({ name: "activity_list_transactions", arguments: { account: localAccount, cursor: null } });
    const initial = readLocalLedger(client);
    void initial.catch(() => undefined);
    let contender: Client | undefined;
    let competingCall: ReturnType<Client["callTool"]> | undefined;
    let candidatePids: number[] = [];
    if (termination === "EOF") {
      contender = (await connectClient("competing-client-test")).client;
      expect((await contender.listTools()).tools.length > 0).toBe(true);
      competingCall = readLocalLedger(contender);
      void competingCall.catch(() => undefined);
      await vi.waitFor(async () => {
        candidatePids = (await readdir(directory)).filter(name => name.startsWith("bootstrap-gate.waiting-"))
          .map(name => Number(name.slice("bootstrap-gate.waiting-".length)));
        expect(candidatePids).toHaveLength(2);
      }, { timeout: 10000 });
      // Simulate slow startup with both candidates waiting at the bootstrap gate.
      await delay(2001);
      await writeFile(gate, "continue");
    }
    const initialResult = await initial;
    expect(initialResult.isError === true, initialResult.isError === true ? JSON.stringify(initialResult.structuredContent) : undefined).toBe(false);
    expect(initialResult.structuredContent).toEqual({ account: localAccount, records: [], nextCursor: null });
    if (competingCall !== undefined) expect((await competingCall).structuredContent).toEqual(initialResult.structuredContent);
    const before = await command("status", directory);
    if (!("phase" in before)) throw new Error("An authenticated running backend is required.");
    expect(before.phase).toBe("running");
    const profile = await openRuntimeProfileReader(join(directory, "littlejohn.sqlite3"));
    const backendPid = profile.readOwner()!.processId; profile.close();
    if (termination === "EOF") {
      expect(candidatePids).toContain(backendPid);
      expect(before.target.ownerRevision).toBe("1"); // Only the successful binder can publish an owner.
      const loser = candidatePids.find(pid => pid !== backendPid)!;
      await vi.waitFor(() => { expect(alive(loser)).toBe(false); }, { timeout: 10000 });
    }

    const peer = await RuntimeClient.create({
      location: { kind: "explicit", location: createRuntimeLocation({ endpoint: productionRuntimeEndpoint, dataDirectory: directory }) },
      environment: {}, spawnBackend: () => { throw new Error("The peer must use the existing backend."); } });
    await peer.start(); cleanup.push(() => peer.stop());
    const operations = new LocalOperationClient({ ownerSessions: peer }); cleanup.push(() => operations.close());
    let review: unknown;
    await vi.waitFor(async () => {
      const value = await operations.invoke(bindings.walletReview.identity, { kind: "connect" });
      const found = "ok" in value && value.ok && value.value.status === "review";
      expect(found).toBe(true);
      if (found && "ok" in value && value.ok && value.value.status === "review") review = value.value.review;
    }, { timeout: 20000 });
    const started = await operations.invoke(bindings.walletConnect.identity, { review, initiatedBy: "cli" } as never);
    if (!("ok" in started) || !started.ok) throw new Error("The exact test connection was not admitted.");
    const operationId = started.value.operationId;
    let originalExpiry = "";
    await vi.waitFor(async () => {
      const value = await operations.invoke(walletOperationPresentationIdentity, { operationId });
      const ready = "ok" in value && value.ok && value.value.operation.state === "awaiting_wallet_approval" && value.value.qr !== undefined;
      expect(ready).toBe(true); // Never print a QR value into the test log.
      if ("ok" in value && value.ok) originalExpiry = value.value.operation.review.actionExpiresAt;
    }, { timeout: 20000 });
    const publishes = relay.methods.filter(method => method === "irn_publish").length;
    if (termination === "EOF") await client.close();
    else { if (transport.pid === null) throw new Error("The launcher PID is unavailable."); process.kill(transport.pid, termination); await client.close(); }
    const after = await command("status", directory);
    expect("phase" in after && after.phase).toBe("running");
    if ("phase" in after) expect(after.target).toEqual(before.target);
    const observed = await operations.invoke(walletOperationPresentationIdentity, { operationId });
    const retained = "ok" in observed && observed.ok && observed.value.operation.state === "awaiting_wallet_approval" && observed.value.qr !== undefined;
    expect(retained).toBe(true);
    if ("ok" in observed && observed.ok) expect(observed.value.operation.review.actionExpiresAt).toBe(originalExpiry);
    expect(relay.methods.filter(method => method === "irn_publish").length).toBe(publishes);
    await operations.close(); await peer.stop();
    await contender?.close();
    const stillRunning = await command("status", directory);
    expect("phase" in stillRunning && stillRunning.target).toEqual(before.target);
    const stopped = await command("stop", directory);
    expect("status" in stopped && stopped.status).toBe("released");
    await vi.waitFor(() => { expect(alive(backendPid)).toBe(false); }, { timeout: 10000 });
    const result = await runRuntimeManagement({ kind: "shutdown_result", ownerInstanceId: before.target.ownerInstanceId, json: true },
      { location: productionRuntimeLocationSource, environment: { LITTLEJOHN_MCP_DATA_DIR: directory } });
    try { expect(result.result).toEqual({ status: "released", target: before.target }); } finally { await result.close(); }
  }, 60000);
});
