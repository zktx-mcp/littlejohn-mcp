import {createHash, randomBytes} from "node:crypto";
import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {CallToolResultSchema} from "@modelcontextprotocol/sdk/types.js";
import {runCli} from "../../src/cli.js";
import {createChainOwnerApplicationFactory} from "../../src/chain/application.js";
import {createErc20CallEncoder} from "../../src/chain/evm-standard.js";
import type {RpcRequester} from "../../src/chain/rpc.js";
import {captureCanonicalJson, parseCapabilitySuccess, type UtcTimestamp} from "../../src/core/index.js";
import {createInterfaceOwnerApplication} from "../../src/interfaces/application.js";
import {LocalOperationClient} from "../../src/interfaces/index.js";
import {cardCreationResultSchema, cardPresentationSchema} from "../../src/interfaces/mcp-app/card-contract.js";
import {admitPresentationSnapshotResource, presentationResultPartBytes, presentationResultPartSchema,
  type PresentationSnapshotResource} from "../../src/interfaces/mcp-app/contracts.js";
import {createMcpAppResource} from "../../src/interfaces/mcp-app/server.js";
import {createMcpServer} from "../../src/interfaces/mcp.js";
import type {RobinhoodOfficialAssetSourceClient} from "../../src/registry/official-asset-source-contract.js";
import {RuntimeClient} from "../../src/runtime/client.js";
import {LocalRuntime} from "../../src/runtime/composition.js";
import type {ExplicitRuntimeLocationSource} from "../../src/runtime/runtime-location.js";
import {allocateRuntimeEndpoint, explicitRuntimeLocation} from "./runtime-endpoint.js";
import {stockTokenTradeHistoryCapability} from "../../src/stock-token-trade-history/contracts.js";
import {createEthereumMarketHistoryArchive} from "../../src/stock-token-trade-history/ethereum-archive.js";
import {createWalletOwnerApplicationFactory} from "../../src/wallet/application.js";

const forbidden = (): never => {throw new Error("Unexpected external operation during chart replay.");};

interface ChartConsumerInputs {
  directory: string;
  now: () => UtcTimestamp;
  ethereumRpc: RpcRequester;
  ethereumFetch: typeof fetch;
  market?: "ETH" | "AAPL";
  periodDays?: number;
  robinhoodRpc?: RpcRequester;
  robinhoodArchiveFetch?: typeof fetch;
  officialAssetSourceClient?: RobinhoodOfficialAssetSourceClient;
  checkOwner?: (owner: LocalRuntime) => Promise<void>;
}

async function callPacket(client: Client, name: string, args: Record<string,unknown>) {
  const reply = CallToolResultSchema.parse(await client.callTool({
    name, arguments:args, _meta:{"x-codex-turn-metadata":{thread_id:"chart",turn_id:"read"}},
  }));
  assert(!reply.isError && reply.structuredContent, `${name} failed: ${JSON.stringify(reply.content)}`);
  return {result:reply.structuredContent, text:reply.content.flatMap(item => item.type === "text" ? [item.text] : []).join("\n")};
}

async function call(client: Client, name:string, args:Record<string,unknown>) {
  return (await callPacket(client,name,args)).result;
}

async function readResult(client: Client, resource: PresentationSnapshotResource) {
  const {descriptor} = resource;
  const read = (await client.readResource({uri:descriptor.snapshotUri})).contents[0];
  assert(read && "text" in read, "Expected snapshot resource text");
  assert.deepEqual(admitPresentationSnapshotResource(JSON.parse(read.text)), resource);
  const buffers: Buffer[] = [];
  for (let index=0; index<descriptor.resultChunkCount; index++) {
    const remaining = descriptor.resultUtf8Bytes - index * descriptor.resultChunkBytes;
    const partCount = Math.ceil(Math.min(remaining,descriptor.resultChunkBytes) / presentationResultPartBytes);
    for (let partIndex=0; partIndex<partCount; partIndex++) {
      const part = presentationResultPartSchema.parse(await call(client, "presentation_get_result_part",
        {snapshotUri:descriptor.snapshotUri,index,partIndex}));
      assert.equal(part.index,index); assert.equal(part.partIndex,partIndex); assert.equal(part.partCount,partCount);
      assert.equal(part.snapshotId,descriptor.snapshotId);
      buffers.push(Buffer.from(part.canonicalBase64,"base64"));
    }
  }
  const bytes = Buffer.concat(buffers);
  assert.equal(bytes.length, descriptor.resultUtf8Bytes);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), descriptor.resultSha256);
  return JSON.parse(bytes.toString("utf8")) as unknown;
}

async function withMcp<T>(location: ExplicitRuntimeLocationSource, environment: Record<string,string>, effect: (client: Client) => Promise<T>) {
  const runtime = await RuntimeClient.create({location, environment, spawnBackend:forbidden});
  const operations = new LocalOperationClient({ownerSessions:runtime});
  const server = createMcpServer(runtime,operations,createMcpAppResource("<!doctype html><title>Chart</title>"));
  const client = new Client({name:"codex-mcp-client",version:"1.0"}, {capabilities:{
    extensions:{"io.modelcontextprotocol/ui":{mimeTypes:["text/html;profile=mcp-app"]}},
  }});
  try {
    await runtime.start();
    const [transport, peer] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(peer),client.connect(transport)]);
    return await effect(client);
  } finally {
    try {
      await Promise.all([client.close(),server.close(),operations.close()]);
    } finally {await runtime.stop();}
  }
}

export async function runHistoryChartConsumers(input: ChartConsumerInputs) {
  const rhUrl = "https://robinhood.example/", ethUrl = "https://ethereum.example/";
  const location = explicitRuntimeLocation(await allocateRuntimeEndpoint(), input.directory);
  const environment = {LITTLEJOHN_MCP_RPC_URL:rhUrl,LITTLEJOHN_MCP_ETHEREUM_RPC_URL:ethUrl};
  const eth = input.market !== "AAPL";
  const period = {count:input.periodDays ?? 1,unit:"day"} as const;
  const query = eth ? {chainId:"eip155:1",native:true,period} : {symbol:"AAPL",period};
  const counters = {ethereumArchive:0,robinhoodArchive:0,ethereumRpc:0,robinhoodRpc:0,officialAssets:0};
  const wallet = {proposalCount:0,sessions:[],revision:0n};
  const start = async () => {
    const backend = await LocalRuntime.create({location,environment,now:input.now,
      robinhoodOfficialAssetSourceClient:{read(signal) {
        counters.officialAssets++;
        return (input.officialAssetSourceClient ?? {read:forbidden}).read(signal);
      }},
      ethereumHistoryArchiveFactory:clock => createEthereumMarketHistoryArchive({clock,fetch:(url,init) => {
        counters.ethereumArchive++;
        return input.ethereumFetch(url,init);
      }}),
      walletApplicationFactory:createWalletOwnerApplicationFactory(() => ({
        observe:async () => wallet, startConnection:forbidden,startRequest:forbidden,hasPendingRequest:() => false,
        disconnectSession:forbidden,containPendingConnectionState:async () => {},contain:async () => {},
        activate:() => ({getAvailability:() => "available",initialObservation:{status:"available",observation:wallet},
          releaseEvents:() => {},unsubscribe:() => {}}),
      })),
      chainApplicationFactory:createChainOwnerApplicationFactory(url => ({
        request(method,params,signal) {
          assert(url === rhUrl || url === ethUrl, "Unexpected chart chain");
          if (url === ethUrl) {counters.ethereumRpc++; return input.ethereumRpc.request(method,params,signal);}
          counters.robinhoodRpc++;
          return (input.robinhoodRpc ?? {request:forbidden}).request(method,params,signal);
        },
      }),createErc20CallEncoder),
      interfaceApplicationFactory:createInterfaceOwnerApplication,
    });
    try {assert(await backend.startExclusive(),"Chart replay requires the isolated runtime port");}
    catch(e) {await backend.stop(); throw e;}
    return backend;
  };
  const readCard = async (client: Client, id: string) => {
    const timeout = performance.now()+10_000;
    for (;;) {
      const resource = (await client.readResource({uri:`littlejohn://presentation/cards/${id}`})).contents[0];
      assert(resource && "text" in resource,"Expected stored card");
      const card = cardPresentationSchema.parse(JSON.parse(resource.text));
      if(card.display.kind === "snapshot") {
        const opened = cardPresentationSchema.parse(await call(client,"presentation_start_view",
          {cardId:id,cardOpenRequestId:randomBytes(32).toString("base64url")}));
        assert.deepEqual(captureCanonicalJson(opened.display),captureCanonicalJson(card.display),
          "Opening the card changed its stored display");
        const result = parseCapabilitySuccess(stockTokenTradeHistoryCapability, query, await readResult(client,admitPresentationSnapshotResource(card.display.resource)));
        return {card:opened,result};
      }
      assert(card.state.record?.kind === "read" && card.state.record.preparationState === "pending" &&
        performance.now() < timeout, `Chart card did not reach a snapshot: ${JSON.stringify(card.state)}`);
      await delay(10);
    }
  };
  const localFetch = globalThis.fetch;
  const blockedExternalFetch: typeof fetch = (request,init) => {
    const url = new URL(request instanceof Request ? request.url : String(request));
    if (["127.0.0.1","localhost","[::1]"].includes(url.hostname)) return localFetch(request,init);
    counters.robinhoodArchive++;
    return (input.robinhoodArchiveFetch ?? forbidden)(request,init);
  };
  globalThis.fetch = blockedExternalFetch;
  try {
    return await exercise();
  } finally {globalThis.fetch = localFetch;}

  async function exercise() {
    const owner = await start();
    let before;
    try {
      const args = ["market","trade-history",...(eth ? ["--native","--chain","eip155:1"] : ["AAPL"]),
        "--period",String(period.count),"--unit","day"];
      async function run(args:string[]) {
        const output:string[] = [], errors:string[] = [];
        const cli = await runCli(args,{createRuntime:() => RuntimeClient.create({location,environment,spawnBackend:forbidden}),
          createMcp:forbidden,waitForPoll:forbidden,terminal:{inputIsTTY:false,outputIsTTY:false,columns:undefined,rows:undefined,
            interruptSignal:new AbortController().signal,writeOutput:v => output.push(v),writeError:v => errors.push(v),
            readLine:forbidden,writeSignature:forbidden,showQr:forbidden,hideQr:() => {},dispose:() => {}}});
        assert.equal(cli.exitCode,0,errors.join("") || output.join(""));
        return output.join("");
      }
      const cliResult = parseCapabilitySuccess(stockTokenTradeHistoryCapability,query,JSON.parse(await run([...args,"--json"])));
      const human = await run(args);
      before = await withMcp(location,environment,async client => {
        const {result:reply,text:mcpText} = await callPacket(client,"market_get_trade_history",query);
        const data = reply["kind"] === "presentation_snapshot_resource" ? await readResult(client,admitPresentationSnapshotResource(reply)) : reply;
        const mcpResult = parseCapabilitySuccess(stockTokenTradeHistoryCapability,query,data);
        const {cardId} = cardCreationResultSchema.parse(await call(client,"presentation_start_read",{capabilityId:"market.trade_history",input:query}));
        const {card,result} = await readCard(client,cardId);
        return {cli:cliResult,human,mcp:mcpResult,mcpText,cardResult:result,card,cardId};
      });
      await input.checkOwner?.(owner);
    } finally {await owner.stop();}
    const readsBeforeReopen = {...counters};
    const reopenedOwner = await start();
    try {
      const reopened = await withMcp(location,environment,client => readCard(client,before.cardId));
      assert.deepEqual(counters,readsBeforeReopen,"Reopening a stored card performed a source read");
      return {...before,reopened,counters:{...counters}};
    } finally {await reopenedOwner.stop();}
  }
}
