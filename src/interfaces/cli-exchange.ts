import { presentationCopy as copy, statusCopy, failureText } from "./presentation-copy.js";
import { requestReviewLimits } from "../review/request-limits.js";
import {canonicalJsonStringify, captureCanonicalJson, createApplicationFailure, parseCapabilityInput, parseCapabilitySuccess} from "../core/index.js";
import {evmAccountIdentitySchema} from "../evm/identities.js";
import {parseEvmAddressInput} from "../evm/address-input.js";
import {ethereumMarketAssets, productUsdgAsset, productChainId} from "../registry/client.js";
import { exchangeApplicationContracts } from "../review/application-contracts.js";
import { exchangeCommandSchema, type ExchangeCommand } from "../review/exchange.js";
import type { ExchangeReview, ReadyExchangeReview } from "../review/contracts.js";
import { receiptApplicationContracts } from "../receipt-activity/application-contracts.js";
import { receiptActivityErrorRegistry } from "../receipt-activity/errors.js";
import { receiptActivityInterfaceErrorMappings } from "../receipt-activity/error-mappings.js";
import { exchangeErrorRegistry } from "../review/errors.js";
import { exchangeInterfaceErrorMappings } from "../review/error-mappings.js";
import {uniswapV4CurrencyAddress} from "../protocols/uniswap-v4/identity.js";
import { uniswapV4PoolsCapability, uniswapV4PoolsInputSchema, uniswapV4PoolsEvidence } from "../protocols/uniswap-v4/pools.js";
import { uniswapV4PoolsInterface, uniswapV4PoolsLocalIdentity } from "./identities.js";
import { exchangeBindings, activityBindings } from "./exchange-bindings.js";
import { dispatchCanonical, type RuntimeDispatchPort } from "./http-client.js";
import { LocalOperationClient } from "./operation-client.js";
import { readCliDecision, type CliDecisionPort } from "./cli-operation.js";
import { deliveryUnknownCliExitCode } from "./delivery-exit.js";
import { exchangeReviewSections, transactionLookupSections, transactionListSections, transactionSectionsText, walletOutcomeText } from "./exchange-presentation.js";

const poolCurrencyText = (chainId: string, currency: string): string => {
  const registered = ethereumMarketAssets.find(({asset}) => asset.chainId === chainId && uniswapV4CurrencyAddress(asset) === currency);
  if (registered) return registered.asset.kind === "native" ? `${registered.symbol} (native)` : registered.symbol;
  if (productUsdgAsset.chainId === chainId && productUsdgAsset.address === currency) return "USDG";
  return currency;
};

export type ExchangeCliCommand =
  | { kind: "start"; input: ExchangeCommand; json: false }
  | { kind: "get_review"; operationId: string; json: boolean }
  | { kind: "cancel_review"; operationId: string; json: boolean }
  | { kind: "pools"; input: ReturnType<typeof uniswapV4PoolsInputSchema.parse>; json: boolean }
  | { kind: "get" | "inspect"; input: ReturnType<typeof receiptApplicationContracts.get.parseInput>; json: boolean }
  | { kind: "list"; input: ReturnType<typeof receiptApplicationContracts.list.parseInput>; json: boolean };
const invalid = (): never => { throw new TypeError("Exchange command input is invalid."); };
export const parseExchangeCliCommand = (args: readonly string[]): ExchangeCliCommand => {
  const [domain, command, ...tokens] = args;
  const flags = new Map<string, string>();
  const positionals: string[] = [];
  let json = false;
  for (let i = 0; i < tokens.length; i++) {
    const value = tokens[i]!;
    if (value === "--json") { if (json) invalid(); json = true; }
    else if (value.startsWith("--")) {
      if (flags.has(value)) invalid();
      if (value === "--active" || value === "--native") flags.set(value, "true");
      else { const next = tokens[++i]; if (next === undefined || next.startsWith("--")) invalid(); flags.set(value, next ?? invalid()); }
    } else positionals.push(value);
  }
  const take = (name: string): string | undefined => { const value = flags.get(name); flags.delete(name); return value; };
  let result: ExchangeCliCommand;
  if (domain === "uniswap-v4" && command === "list-pools") {
    const address = positionals.shift();
    const native = take("--native"), chainId = take("--chain");
    if ((address === undefined) === (native === undefined)) return invalid();
    result = {kind: "pools", json, input: parseCapabilityInput(uniswapV4PoolsCapability, {
      ...(chainId === undefined ? {} : {chainId}), ...(native ? {native: true} : {tokenAddress: parseEvmAddressInput(address)}),
    })};
  } else if (domain === "exchange" && (command === "get-review" || command === "cancel-review")) {
    const input = exchangeApplicationContracts.get.parseInput({ operationId: positionals.shift() });
    result = { kind: command === "get-review" ? "get_review" : "cancel_review", ...input, json };
  } else if (domain === "exchange" && (command === "start" || command === "replace-fees")) {
    if (json) invalid();
    const address = take("--address"), active = take("--active");
    if ((address === undefined) === (active === undefined)) invalid();
    const account = address === undefined ? { kind: "active_wallet" } : { kind: "address", address };
    const chainId = take("--chain");
    const stockTokenAddress = command === "start" ? take("--stock-token") : undefined;
    const fees = { maxFeePerGas: take("--max-fee"), maxPriorityFeePerGas: take("--priority-fee") };
    const input = command === "replace-fees" ? { kind: "replace_fees", account, fees, transactionHash: positionals.shift() } : {
      account, ...(stockTokenAddress === undefined ? {} : {stockTokenAddress}), direction: take("--direction"), poolId: take("--pool"),
      conditions: { basis: take("--basis"), inputRelation: take("--input-relation"), inputAmount: take("--input"), outputRelation: take("--output-relation"), outputAmount: take("--output") },
      fees, deadline: take("--deadline"), ...(() => { const gasLimit = take("--gas-limit"), replaces = take("--replaces");
        return { ...(gasLimit === undefined ? {} : { gasLimit }), ...(replaces === undefined ? {} : { replaces }) }; })(),
    };
    result = { kind: "start", input: exchangeCommandSchema.parse({...input, ...(chainId === undefined ? {} : {chainId})}), json: false };
  } else if (domain === "activity" && (command === "get" || command === "inspect" || command === "list")) {
    const account = evmAccountIdentitySchema.parse({ chainId: take("--chain") ?? productChainId, address: parseEvmAddressInput(take("--address")) });
    if (command === "list") {
      const after = take("--after");
      result = { kind: "list", input: receiptApplicationContracts.list.parseInput({ account, cursor: after === undefined ? null : { account, after } }), json };
    } else result = { kind: command, input: receiptApplicationContracts.get.parseInput({ account, transactionHash: positionals.shift() }), json };
  } else return invalid();
  if (flags.size > 0 || positionals.length > 0) invalid();
  return result;
};

export const runExchangeCliCommand = async (runtime: RuntimeDispatchPort, client: LocalOperationClient, command: ExchangeCliCommand,
  output: CliDecisionPort & { writeError(value: string): void }): Promise<number> => {
  const print = (value: unknown, human: string) => output.writeOutput(`${command.json ? canonicalJsonStringify(captureCanonicalJson(value)) : human}\n`);
  const showFailure = (failure: import("../core/index.js").ApplicationFailure): number => {
    if (command.json) output.writeError(`${canonicalJsonStringify(captureCanonicalJson(failure))}\n`);
    else output.writeError(`${failureText(failure)}\n`);
    return exchangeInterfaceErrorMappings.get(failure.error.code).cliExitCode;
  };
  const showStoredResult = async (account: ReturnType<typeof receiptApplicationContracts.get.parseInput>["account"], transactionHash: string): Promise<void> => {
    const input = receiptApplicationContracts.get.parseInput({ account, transactionHash });
    const stored = await dispatchCanonical(runtime, { requestClass: "public_read", method: "POST", path: activityBindings.get.path,
      body: captureCanonicalJson(input), signal: output.interruptSignal }, 200,
      { applicationErrors: receiptActivityErrorRegistry, interfaceMappings: receiptActivityInterfaceErrorMappings });
    if (!stored.ok) { output.writeError(`Stored result unavailable: ${stored.failure.error.message}\n`); return; }
    output.writeOutput(`${transactionSectionsText(transactionLookupSections(receiptApplicationContracts.get.parsePublicSuccess(input, stored.value), input))}\n`);
  };
  if (command.kind === "start") {
    if (!output.inputIsTTY || !output.outputIsTTY) return showFailure(createApplicationFailure(exchangeErrorRegistry, "interactive_terminal_required"));
    let result: import("./operation-client.js").LocalOperationResult<ExchangeReview> | undefined = await client.invoke(exchangeBindings.start.identity, command.input, output.interruptSignal);
    if ("status" in result) return deliveryUnknownCliExitCode;
    if (!result.ok) return showFailure(result.failure);
    output.writeOutput(`${transactionSectionsText(exchangeReviewSections(result.value))}\n`);
    if (result.value.state !== "ready_for_wallet_review") return 2;
    let review: ReadyExchangeReview | undefined = result.value;
    // The terminal presentation is not an execution cache. Drop the complete
    // result and the direct input as soon as their next owner consumes them.
    result = undefined;
    const operationId = review.observation.data.operationId;
    const account = review.observation.data.intent.account;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), Math.min(requestReviewLimits.reviewLifetimeMilliseconds,
      Math.max(0, Date.parse(review.observation.data.actionExpiresAt) - Date.now())));
    timer.unref();
    try {
      const answer = await readCliDecision({ ...output, interruptSignal: AbortSignal.any([output.interruptSignal, deadline.signal]) }, `${copy.action.requestTransaction}? [y/N] `);
      clearTimeout(timer);
      if (answer !== "accepted" || output.interruptSignal.aborted) {
        review = undefined;
        const cancelled = await client.invoke(exchangeBindings.cancel.identity, { operationId });
        output.writeOutput(deadline.signal.aborted ? `${statusCopy.expired.label}. This CLI request sent no wallet request.\n` :
          "status" in cancelled || !cancelled.ok ? `This CLI request sent no wallet request. ${statusCopy.actionUnknown.message}\n` :
            cancelled.value.status === "discarded" ? `${statusCopy.discarded.label}. This CLI request sent no wallet request.\n` :
              `${copy.label.unavailable}. This CLI request sent no wallet request; another control's outcome is not established here.\n`);
        return 0;
      }
      const pending = client.invoke(exchangeBindings.request.identity, { review, initiatedBy: "cli" }, output.interruptSignal);
      review = undefined;
      const decided = await pending;
      if ("status" in decided) { output.writeError(`${walletOutcomeText({ status: "delivery_unknown" })}\n`); return deliveryUnknownCliExitCode; }
      if (!decided.ok) return showFailure(decided.failure);
      output.writeOutput(`${decided.value.kind === "wallet_result" ? walletOutcomeText(decided.value.outcome) : transactionSectionsText(exchangeReviewSections(decided.value.review))}\n`);
      if (decided.value.kind === "wallet_result" && decided.value.outcome.status === "hash_returned") {
        if (decided.value.outcome.recording === "failed") return receiptActivityInterfaceErrorMappings.get("runtime_state_unavailable").cliExitCode;
        await showStoredResult(account, decided.value.outcome.transactionHash);
      }
      return decided.value.kind === "review" ? 2 : decided.value.outcome.status === "delivery_unknown" ? deliveryUnknownCliExitCode : 0;
    } finally { clearTimeout(timer); review = undefined; }
  }
  if (command.kind === "get_review" || command.kind === "cancel_review") {
    const binding = command.kind === "get_review" ? exchangeBindings.get : exchangeBindings.cancel;
    const value = await client.invoke(binding.identity as import("./local-operation.js").LocalOperationIdentity<unknown, unknown>, { operationId: command.operationId }, output.interruptSignal);
    if ("status" in value) return deliveryUnknownCliExitCode;
    if (!value.ok) return showFailure(value.failure);
    print(value.value, command.kind === "get_review" ? value.value === null ? copy.label.unavailable : transactionSectionsText(exchangeReviewSections(exchangeApplicationContracts.get.parsePublicSuccess({ operationId: command.operationId }, value.value)!)) : exchangeApplicationContracts.cancel.parsePublicSuccess({operationId: command.operationId}, value.value).status === "discarded" ? statusCopy.discarded.label : copy.label.unavailable);
    return 0;
  }
  if (command.kind === "pools") {
    const input = command.input;
    const result = await client.invoke(uniswapV4PoolsLocalIdentity, input, output.interruptSignal);
    if ("status" in result) return deliveryUnknownCliExitCode;
    if (!result.ok) return showFailure(result.failure);
    const value = parseCapabilitySuccess(uniswapV4PoolsCapability, input, result.value);
    const {data} = value;
    print(value, [
      `Pool candidates on ${data.chainId} (current liquidity and execution not established)`,
      ...("deploymentSource" in data ? [`Deployment source: ${data.deploymentSource}`] : []),
      ...data.candidates.map(({poolId, poolKey}) => {
        const currency0 = poolCurrencyText(data.chainId, poolKey.currency0);
        const currency1 = poolCurrencyText(data.chainId, poolKey.currency1);
        return `${poolId}: ${currency0} / ${currency1}, fee ${poolKey.fee} millionths`;
      }),
      ...("snapshot" in data ? ["The official Robinhood listing supplies membership status. StockFactory deployment identity requires separate verification."] : []),
      ...uniswapV4PoolsEvidence.staticScopeExclusions.map(item => item.message),
    ].join("\n"));
    return 0;
  }
  if (command.kind === "inspect") {
    const result = await client.invoke(activityBindings.inspect.identity, command.input, output.interruptSignal);
    if ("status" in result) return deliveryUnknownCliExitCode;
    if (!result.ok) return showFailure(result.failure);
    const acknowledgement = result.value;
    if (command.json) {
      output.writeOutput(`${canonicalJsonStringify(captureCanonicalJson(acknowledgement))}\n`);
    } else {
      output.writeOutput(`This lookup: ${acknowledgement.status}. Observed: ${acknowledgement.observation ?? "no result"}.\n`);
      if (acknowledgement.failure) output.writeError(`${failureText(acknowledgement.failure)}\n`);
      if (acknowledgement.recorded) {
        output.writeOutput("A ledger entry existed when the lookup returned.\nCurrent stored record:\n");
        await showStoredResult(command.input.account, command.input.transactionHash);
      } else {
        output.writeOutput("No ledger entry existed when the lookup returned.\n");
      }
    }
    return result.value.status === "unavailable" ? 4 : 0;
  }
  const binding = command.kind === "list" ? activityBindings.list : activityBindings.get;
  const result = await dispatchCanonical(runtime, { requestClass: "public_read", method: "POST", path: binding.path, body: captureCanonicalJson(command.input), signal: output.interruptSignal }, 200,
    { applicationErrors: receiptActivityErrorRegistry, interfaceMappings: receiptActivityInterfaceErrorMappings });
  if (!result.ok) return showFailure(result.failure);
  if (command.kind === "list") {
    const value = receiptApplicationContracts.list.parsePublicSuccess(command.input, result.value);
    print(value, transactionSectionsText(transactionListSections(value)) + (value.nextCursor === null ? "" : `\nContinue with --after ${value.nextCursor.after}.`));
  } else print(result.value, transactionSectionsText(transactionLookupSections(receiptApplicationContracts.get.parsePublicSuccess(command.input, result.value), command.input)));
  return 0;
};
