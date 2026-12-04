import { presentationCopy as copy, statusCopy, failureText } from "./presentation-copy.js";
import type { StockTokenTradeHistoryInput } from "../stock-token-trade-history/period-contract.js";
import {canonicalJsonStringify, captureCanonicalJson, parseCapabilityInput, parseCapabilitySuccess, type CanonicalJson} from "../core/index.js";
import {parseEvmChainId, type EvmChainId} from "../evm/identities.js";
import {parseEvmAddressInput} from "../evm/address-input.js";
import {
  stockTokenTradeHistoryCapability,
} from "../stock-token-trade-history/contracts.js";
import { deliveryUnknownCliExitCode } from "./delivery-exit.js";
import {
  createInterfaceFailure,
} from "./http-client.js";
import type { LocalOperationClient } from "./operation-client.js";
import { stockTokenTradeHistoryInterface, poolPricesInterface, marketAssetsInterface, type ReadInterfaceIdentity } from "./identities.js";
import { poolPricesCapability, marketAssetsCapability } from "../market-prices/contracts.js";
import type { PoolPricesInput } from "../market-prices/result.js";

type StockTokenTradeHistoryCliCommand = Readonly<{
  kind: "trade_history";
  json: boolean;
  input: StockTokenTradeHistoryInput;
}>;

export interface MarketCliOutputPort {
  writeOutput(value: string): void;
  writeError(value: string): void;
}

const invalidInput = (): never => {
  throw new TypeError("Stock Token trade-history CLI input is invalid.");
};

const parseCount = (value: string | undefined): number => {
  if (value === undefined || !/^[1-9][0-9]*$/u.test(value)) return invalidInput();
  const count = Number(value);
  return Number.isSafeInteger(count) ? count : invalidInput();
};

export type MarketCliCommand = StockTokenTradeHistoryCliCommand
  | Readonly<{ kind: "pool_prices"; json: boolean; input: PoolPricesInput }>
  | Readonly<{ kind: "market_assets"; json: boolean; input: {chainId?: EvmChainId} }>;

export const parseMarketCliCommand = (args: readonly string[]): MarketCliCommand => {
  if (args[0] !== "market") return invalidInput();
  const history = args[1] === stockTokenTradeHistoryInterface.cli.command;
  if (!history && args[1] !== poolPricesInterface.cli.command && args[1] !== marketAssetsInterface.cli.command) return invalidInput();
  const remaining: string[] = [];
  let json = false;
  let chainId: EvmChainId | undefined;
  let count: number | undefined;
  let unit: string | undefined;
  for (let index = 2; index < args.length; index++) {
    const value = args[index]!;
    if (history && value === "--period") {
      if (count !== undefined) return invalidInput();
      count = parseCount(args[++index]);
    } else if (history && value === "--unit") {
      if (unit !== undefined || !args[index + 1]) return invalidInput();
      unit = args[++index];
    } else if (value === "--chain") {
      if (chainId) return invalidInput();
      chainId = parseEvmChainId(args[++index]);
    } else if (value === "--json") {
      if (json) return invalidInput();
      json = true;
    } else remaining.push(value);
  }
  const chain = chainId ? {chainId} : {};
  if (args[1] === marketAssetsInterface.cli.command) {
    if (remaining.length !== 0) return invalidInput();
    return {kind: "market_assets", json, input: chain};
  }
  const selector = remaining.length === 2 && remaining[0] === "--token" ? {tokenAddress: parseEvmAddressInput(remaining[1])}
    : remaining.length === 1 && remaining[0] === "--native" ? {native: true}
    : remaining.length === 1 && !remaining[0]!.startsWith("--") ? {symbol: remaining[0]} : invalidInput();
  if (history) {
    if ((count === undefined) !== (unit === undefined)) return invalidInput();
    return {kind: "trade_history", json, input: parseCapabilityInput(stockTokenTradeHistoryCapability,
      {...chain, ...selector, ...(count === undefined ? {} : {period: {count, unit}})})};
  }
  return {kind: "pool_prices", json, input: parseCapabilityInput(poolPricesCapability, {...chain, ...selector})};
};

export const runMarketCliCommand = async (
  client: LocalOperationClient, command: MarketCliCommand,
  output: MarketCliOutputPort, signal?: AbortSignal,
): Promise<number> => {
  const identity: ReadInterfaceIdentity = command.kind === "trade_history" ? stockTokenTradeHistoryInterface
    : command.kind === "pool_prices" ? poolPricesInterface : marketAssetsInterface;
  if (identity.localReadIdentity === undefined) throw new TypeError("Market local read identity is unavailable.");
  const result = await client.invoke(identity.localReadIdentity, command.input, signal);
  if ("status" in result) {
    if (command.json) output.writeOutput(`${canonicalJsonStringify(result as unknown as CanonicalJson)}\n`);
    else output.writeError("delivery_unknown: The read response could not be confirmed.\n");
    return deliveryUnknownCliExitCode;
  }
  if (!result.ok) {
    if (command.json) output.writeOutput(`${canonicalJsonStringify(result.failure as unknown as CanonicalJson)}\n`);
    else output.writeError(`${failureText(result.failure)}\n`);
    return identity.responseAuthority.interfaceMappings.get(result.failure.error.code).cliExitCode;
  }
  try {
    const value = parseCapabilitySuccess(identity.definition, command.input, result.value);
    output.writeOutput(command.json ? `${canonicalJsonStringify(captureCanonicalJson(value))}\n`
      : `${identity.projectSuccessText!(value)}\n`);
    return 0;
  } catch {
    const failure = createInterfaceFailure("internal_error");
    if (command.json) output.writeOutput(`${canonicalJsonStringify(captureCanonicalJson(failure))}\n`);
    else output.writeError(`${failureText(failure)}\n`);
    return identity.responseAuthority.interfaceMappings.get("internal_error").cliExitCode;
  }
};
