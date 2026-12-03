import { canonicalJsonStringify, captureCanonicalJson } from "../core/index.js";
import { z } from "zod";
import { readFileSync } from "node:fs";

import {ethereumMainnetId, productDisplayName} from "../registry/client.js";
import type { EvmChainId } from "../evm/identities.js";
import type { RuntimeChainConfiguration } from "../runtime/configuration.js";
import { walletSessionRequirements } from "./session-requirements.js";

const defaultWalletConnectProjectId = "cd33d6deaa901b3c96185d9cb1f320ef";
const walletConnectDescription = "Local EVM wallet connection" as const;

const walletConnectProjectIdSchema = z.string().regex(/^[0-9a-f]{32}$/)
  .brand("WalletConnectProjectId");
type WalletConnectProjectId = z.infer<typeof walletConnectProjectIdSchema>;

interface WalletConnectConfigurationState {
  readonly projectId: WalletConnectProjectId;
  readonly chain: RuntimeChainConfiguration;
  readonly additionalChains?: readonly EvmChainId[];
  readonly requiredMethods: typeof walletSessionRequirements.requiredMethods;
  readonly optionalMethods: typeof walletSessionRequirements.optionalMethods;
  readonly requiredEvents: typeof walletSessionRequirements.requiredEvents;
  readonly metadata: {
    readonly name: typeof productDisplayName;
    readonly description: typeof walletConnectDescription;
    readonly url: string;
    readonly icons: readonly [];
  };
}

declare const walletConnectConfigurationBrand: unique symbol;

export interface WalletConnectConfiguration {
  readonly [walletConnectConfigurationBrand]: true;
}

export interface WalletConnectSessionRequirements {
  readonly chain: RuntimeChainConfiguration;
  readonly additionalChains?: readonly EvmChainId[];
  readonly requiredMethods: WalletConnectConfigurationState["requiredMethods"];
  readonly optionalMethods: WalletConnectConfigurationState["optionalMethods"];
  readonly requiredEvents: WalletConnectConfigurationState["requiredEvents"];
}

const walletConnectConfigurationStates =
  new WeakMap<object, WalletConnectConfigurationState>();

const packageHomepage = (): string => {
  try {
    const manifest: unknown = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) throw new TypeError();
    const homepage = (manifest as Record<string, unknown>)["homepage"];
    if (typeof homepage !== "string") throw new TypeError();
    const url = new URL(homepage);
    if (url.protocol !== "https:" || url.hostname.length === 0 || url.username !== "" || url.password !== "" || url.href !== homepage) throw new TypeError();
    return homepage;
  } catch { throw new TypeError("The installed package's HTTPS homepage is unavailable."); }
};

const stateFor = (
  configuration: WalletConnectConfiguration,
): WalletConnectConfigurationState => {
  const state = typeof configuration === "object" && configuration !== null
    ? walletConnectConfigurationStates.get(configuration)
    : undefined;
  if (state === undefined) {
    throw new TypeError("WalletConnect configuration provenance is invalid.");
  }
  return state;
};

export const createWalletConnectConfiguration = (
  projectIdInput: unknown,
  chain: RuntimeChainConfiguration,
  additionalChains: readonly EvmChainId[] = [],
): WalletConnectConfiguration => {
  if (additionalChains.length && (additionalChains.length !== 1 || additionalChains[0] !== ethereumMainnetId || chain.chainId === ethereumMainnetId)) {
    throw new TypeError("Invalid additional wallet network.");
  }
  if (typeof chain !== "object" || chain === null) {
    throw new TypeError("WalletConnect chain configuration is invalid.");
  }
  const state = Object.freeze({
    projectId: walletConnectProjectIdSchema.parse(
      projectIdInput ?? defaultWalletConnectProjectId,
    ),
    chain,
    ...(additionalChains.length ? {additionalChains: Object.freeze([...additionalChains])} : {}),
    ...walletSessionRequirements,
    metadata: Object.freeze({
      name: productDisplayName,
      description: walletConnectDescription,
      url: packageHomepage(),
      icons: Object.freeze([]) as readonly [],
    }),
  });
  const configuration = Object.freeze({}) as WalletConnectConfiguration;
  walletConnectConfigurationStates.set(configuration, state);
  return configuration;
};

export const readWalletConnectConfiguration = (
  configuration: WalletConnectConfiguration,
): WalletConnectConfigurationState => stateFor(configuration);

export const readWalletConnectSessionRequirements = (
  configuration: WalletConnectConfiguration,
): WalletConnectSessionRequirements => {
  const state = stateFor(configuration);
  return Object.freeze({
    chain: state.chain,
    ...(state.additionalChains && {additionalChains: state.additionalChains}),
    requiredMethods: state.requiredMethods,
    optionalMethods: state.optionalMethods,
    requiredEvents: state.requiredEvents,
  });
};

export const readWalletConnectConfigurationIdentity = (
  configuration: WalletConnectConfiguration,
  expectedChain: RuntimeChainConfiguration,
  expectedAdditionalChain?: EvmChainId,
): Readonly<{ readonly projectIdUtf8: Uint8Array }> => {
  const state = stateFor(configuration);
  if (state.chain !== expectedChain || state.additionalChains?.[0] !== expectedAdditionalChain) {
    throw new TypeError("WalletConnect configuration chain authority is inconsistent.");
  }
  return Object.freeze({
    projectIdUtf8: new TextEncoder().encode(state.projectId),
  });
};

// Transport preserves the configuration owner's full admitted value. A worker
// reconstructs the opaque authority and rejects a changed or partial copy.
export const serializeWalletConnectConfiguration = (configuration: WalletConnectConfiguration): unknown =>
  JSON.parse(JSON.stringify(stateFor(configuration)));

export const restoreWalletConnectConfiguration = (
  input: unknown,
  chain: RuntimeChainConfiguration,
): WalletConnectConfiguration => {
  const transfer = z.object({ projectId: walletConnectProjectIdSchema, additionalChains: z.tuple([z.literal(ethereumMainnetId)]).optional() }).passthrough().parse(input);
  const configuration = createWalletConnectConfiguration(transfer.projectId, chain, transfer.additionalChains);
  if (canonicalJsonStringify(captureCanonicalJson(input)) !== canonicalJsonStringify(captureCanonicalJson(serializeWalletConnectConfiguration(configuration)))) {
    throw new TypeError("WalletConnect configuration transfer differs from its owner.");
  }
  return configuration;
};
