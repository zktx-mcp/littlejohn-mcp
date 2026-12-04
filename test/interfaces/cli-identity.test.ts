import { describe, expect, it } from "vitest";

import {
  cliHelpText,
  declaredCliCommandIdentities,
} from "../../src/interfaces/identities.js";
import {
  runCli as runCliResult,
  type CliTerminalPort,
} from "../../src/cli.js";

const runCli = async (...input: Parameters<typeof runCliResult>): Promise<number> =>
  (await runCliResult(...input)).exitCode;

const helpTerminal = (): CliTerminalPort & {
  readonly output: string[];
  readonly errors: string[];
  disposed(): boolean;
} => {
  const output: string[] = [];
  const errors: string[] = [];
  let isDisposed = false;
  return Object.freeze({
    inputIsTTY: false,
    outputIsTTY: false,
    columns: undefined,
    rows: undefined,
    interruptSignal: new AbortController().signal,
    output,
    errors,
    writeOutput: (value: string) => { output.push(value); },
    writeError: (value: string) => { errors.push(value); },
    writeSignature: async () => { throw new Error("This command must not deliver a signature."); },
    showQr: () => { throw new Error("Help must not display a QR code."); },
    hideQr: () => { throw new Error("Help must not manage a QR code."); },
    readLine: async () => { throw new Error("Help must not read terminal input."); },
    dispose: () => { isDisposed = true; },
    disposed: () => isDisposed,
  });
};

describe("CLI interface identity", () => {
  it("owns the complete command identity and exact accepted syntax in one projection", () => {
    expect(declaredCliCommandIdentities).toEqual([
      {"domain": "activity", "command": "get", "argumentSyntax": "<transaction-hash> --address <address> [--chain <chain-id>] [--json]"},
      {"domain": "activity", "command": "inspect", "argumentSyntax": "<transaction-hash> --address <address> [--chain <chain-id>] [--json]"},
      {"domain": "activity", "command": "list", "argumentSyntax": "--address <address> [--after <transaction-hash>] [--chain <chain-id>] [--json]"},
      {"domain": "exchange", "command": "cancel-review", "argumentSyntax": "<operation-id> [--json]"},
      {"domain": "exchange", "command": "get-review", "argumentSyntax": "<operation-id> [--json]"},
      {"domain": "exchange", "command": "replace-fees", "argumentSyntax": "<transaction-hash> (--address <address> | --active) [--chain <chain-id>] --max-fee <wei-per-gas> --priority-fee <wei-per-gas>"},
      {"domain": "exchange", "command": "start", "argumentSyntax": "(--address <address> | --active) ([--chain eip155:4663] --stock-token <address> | --chain eip155:1) --direction <buy|sell> --pool <pool-id> --basis <sent|received> --input <token-units> --input-relation <equal|at_most> --output <token-units> --output-relation <equal|at_least> --max-fee <wei-per-gas> --priority-fee <wei-per-gas> --deadline <UTC-time> [--gas-limit <gas>] [--replaces <hash>]"},
      {
        domain: "market",
        command: "assets",
        argumentSyntax: "[--chain <chain-id>] [--json]",
      },
      {
        domain: "market",
        command: "pool-prices",
        argumentSyntax: "(<symbol> | --token <address> | --native) [--chain <chain-id>] [--json]",
      },
      {
        domain: "market",
        command: "trade-history",
        argumentSyntax: "(<symbol> | --token <address> | --native) [--chain <chain-id>] [--period <count> --unit <day|week|month|year>] [--json]",
      },
      {
        domain: "read",
        command: "address",
        argumentSyntax: "(<address> | --active) --block <latest|block-number> [--chain <chain-id>] [--json]",
      },
      {
        domain: "read",
        command: "assets",
        argumentSyntax: "(--address <address> | --active) [--limit <1..5>] [--cursor <cursor-json>] [--chain <chain-id>] [--json]",
      },
      {
        domain: "read",
        command: "balance",
        argumentSyntax: "(--address <address> | --active) --native <true|false> [--token <address>]... --block <latest|block-number> [--chain <chain-id>] [--json]",
      },
      { domain: "read", command: "chain-status", argumentSyntax: "[--chain <chain-id>] [--json]" },
      {
        domain: "read",
        command: "transaction",
        argumentSyntax: "<transaction-hash> [--chain <chain-id>] [--json]",
      },
      { domain: "runtime", command: "status", argumentSyntax: "[--shutdown <owner-instance-id>] [--json]" },
      { domain: "runtime", command: "stop", argumentSyntax: "[--json]" },
      { domain: "signing", command: "cancel-review", argumentSyntax: "<operation-id>" },
      { domain: "signing", command: "get-review", argumentSyntax: "<operation-id>" },
      { domain: "signing", command: "start", argumentSyntax: "(--address <address> | --active) --file <payload.json> [--chain <chain-id>]" },
      {
        domain: "token",
        command: "add",
        argumentSyntax: "<token-address> (--address <address> | --active) [--chain <chain-id>]",
      },
      { domain: "token", command: "get", argumentSyntax: "<token-address> (--address <address> | --active) [--chain <chain-id>] [--json]" },
      {
        domain: "token",
        command: "inspect",
        argumentSyntax: "<token-address> --block <latest|block-number> [--chain <chain-id>] [--json]",
      },
      {
        domain: "token",
        command: "list",
        argumentSyntax: "(--address <address> | --active) [--limit <1..25>] [--cursor <token-address>] [--chain <chain-id>] [--json]",
      },
      { domain: "token", command: "operation", argumentSyntax: "<operation-id> [--json]" },
      {
        domain: "token",
        command: "remove",
        argumentSyntax: "<token-address> (--address <address> | --active) --revision <revision> [--chain <chain-id>]",
      },
      {
        domain: "uniswap-v2",
        command: "quote-exact-input",
        argumentSyntax: "--factory <factory-address> --token-in <token-address> --token-out <token-address> --amount-in <raw-uint256> --block <latest|block-number> [--json]",
      },
      { domain: "uniswap-v4", command: "list-pools", argumentSyntax: "(<token-address> | --native) [--chain <chain-id>] [--json]" },
      { domain: "wallet", command: "account-selection", argumentSyntax: "[--chain <chain-id>] [--json]" },
      { domain: "wallet", command: "cancel", argumentSyntax: "<operation-id>" },
      { domain: "wallet", command: "connect", argumentSyntax: "[--chain <balance-chain-id>]" },
      { domain: "wallet", command: "disconnect", argumentSyntax: "" },
      { domain: "wallet", command: "operation", argumentSyntax: "<operation-id> [--json]" },
      { domain: "wallet", command: "select-account", argumentSyntax: "[--chain <chain-id>]" },
      { domain: "wallet", command: "status", argumentSyntax: "[--json]" },
    ]);
    expect(cliHelpText).toBe([
      "Usage:",
      "  littlejohn-mcp activity get <transaction-hash> --address <address> [--chain <chain-id>] [--json]",
      "  littlejohn-mcp activity inspect <transaction-hash> --address <address> [--chain <chain-id>] [--json]",
      "  littlejohn-mcp activity list --address <address> [--after <transaction-hash>] [--chain <chain-id>] [--json]",
      "  littlejohn-mcp exchange cancel-review <operation-id> [--json]",
      "  littlejohn-mcp exchange get-review <operation-id> [--json]",
      "  littlejohn-mcp exchange replace-fees <transaction-hash> (--address <address> | --active) [--chain <chain-id>] --max-fee <wei-per-gas> --priority-fee <wei-per-gas>",
      "  littlejohn-mcp exchange start (--address <address> | --active) ([--chain eip155:4663] --stock-token <address> | --chain eip155:1) --direction <buy|sell> --pool <pool-id> --basis <sent|received> --input <token-units> --input-relation <equal|at_most> --output <token-units> --output-relation <equal|at_least> --max-fee <wei-per-gas> --priority-fee <wei-per-gas> --deadline <UTC-time> [--gas-limit <gas>] [--replaces <hash>]",
    "  littlejohn-mcp market assets [--chain <chain-id>] [--json]",
      "  littlejohn-mcp market pool-prices (<symbol> | --token <address> | --native) [--chain <chain-id>] [--json]",
    "  littlejohn-mcp market trade-history (<symbol> | --token <address> | --native) [--chain <chain-id>] [--period <count> --unit <day|week|month|year>] [--json]",
      "  littlejohn-mcp read address (<address> | --active) --block <latest|block-number> [--chain <chain-id>] [--json]",
      "  littlejohn-mcp read assets (--address <address> | --active) [--limit <1..5>] [--cursor <cursor-json>] [--chain <chain-id>] [--json]",
      "  littlejohn-mcp read balance (--address <address> | --active) --native <true|false> [--token <address>]... --block <latest|block-number> [--chain <chain-id>] [--json]",
      "  littlejohn-mcp read chain-status [--chain <chain-id>] [--json]",
      "  littlejohn-mcp read transaction <transaction-hash> [--chain <chain-id>] [--json]",
      "  littlejohn-mcp runtime status [--shutdown <owner-instance-id>] [--json]",
      "  littlejohn-mcp runtime stop [--json]",
      "  littlejohn-mcp signing cancel-review <operation-id>",
      "  littlejohn-mcp signing get-review <operation-id>",
      "  littlejohn-mcp signing start (--address <address> | --active) --file <payload.json> [--chain <chain-id>]",
      "  littlejohn-mcp token add <token-address> (--address <address> | --active) [--chain <chain-id>]",
      "  littlejohn-mcp token get <token-address> (--address <address> | --active) [--chain <chain-id>] [--json]",
      "  littlejohn-mcp token inspect <token-address> --block <latest|block-number> [--chain <chain-id>] [--json]",
      "  littlejohn-mcp token list (--address <address> | --active) [--limit <1..25>] [--cursor <token-address>] [--chain <chain-id>] [--json]",
      "  littlejohn-mcp token operation <operation-id> [--json]",
      "  littlejohn-mcp token remove <token-address> (--address <address> | --active) --revision <revision> [--chain <chain-id>]",
      "  littlejohn-mcp uniswap-v2 quote-exact-input --factory <factory-address> --token-in <token-address> --token-out <token-address> --amount-in <raw-uint256> --block <latest|block-number> [--json]",
      "  littlejohn-mcp uniswap-v4 list-pools (<token-address> | --native) [--chain <chain-id>] [--json]",
      "  littlejohn-mcp wallet account-selection [--chain <chain-id>] [--json]",
      "  littlejohn-mcp wallet cancel <operation-id>",
      "  littlejohn-mcp wallet connect [--chain <balance-chain-id>]",
      "  littlejohn-mcp wallet disconnect",
      "  littlejohn-mcp wallet operation <operation-id> [--json]",
      "  littlejohn-mcp wallet select-account [--chain <chain-id>]",
      "  littlejohn-mcp wallet status [--json]",
      "  littlejohn-mcp --help",
      "",
      "Runtime stop affects the backend shared by all clients; it does not revoke an approved Wallet session. A later ordinary request can start another backend.",
      "",
    ].join("\n"));
  });

  it("prints help without a TTY or local runtime", async () => {
    const terminal = helpTerminal();
    let runtimeCreations = 0;
    expect(await runCli(["--help"], {
      createRuntime: async () => {
        runtimeCreations += 1;
        throw new Error("Help must not create the local runtime.");
      },
      terminal,
      waitForPoll: async () => undefined,
      createMcp: () => { throw new Error("Help must not create MCP."); },
    })).toBe(0);
    expect(runtimeCreations).toBe(0);
    expect(terminal.output).toEqual([cliHelpText]);
    expect(terminal.errors).toEqual([]);
    expect(terminal.disposed()).toBe(true);
  });
});
