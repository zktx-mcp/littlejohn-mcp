import {walletConnectionCapability} from "../../src/wallet/connection-capability.js";
import {walletConnectionEvidence} from "../../src/wallet/connection-evidence.js";
import {walletErrorRegistry} from "../../src/wallet/errors.js";
import {bindForHarness, createCapabilityHarness, invokeBinding} from "../core/capability-harness.js";

export const connectedAccountResult = async (accounts: string[]) => {
  const data = {status: "connected" as const, connectionId: `wallet-session:${"A".repeat(43)}`,
    expiresAt: "2026-07-15T00:00:00.000Z", namespaces: [{key: "eip155", accounts, methods: ["eth_sendTransaction"], events: []}]};
  const binding = bindForHarness(walletConnectionCapability, createCapabilityHarness(), async (_input, context, observations) => {
    for (const [target, source] of [[walletConnectionEvidence.targets.sdk, "wallet_sdk"], [walletConnectionEvidence.targets.session, "wallet_session"]] as const) {
      const slot = observations.bind(target);
      observations.record(slot.slot, {source: context.ports.observations.get(source), claims: [{role: slot.roles.state, value: data}]});
    }
    return {status: "success", data};
  }, walletErrorRegistry);
  const result = await invokeBinding(walletConnectionCapability, binding, {});
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result;
};
