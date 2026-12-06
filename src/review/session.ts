import {type CanonicalClock} from "../core/index.js";
import {sameEvmAccountIdentity, type EvmChainId} from "../evm/identities.js";
import {type AddressTarget} from "../evm/address-target.js";
import type {ActiveWalletReadPort} from "../wallet/coordinator.js";
import type {WalletBoundAccountReference} from "../wallet/bound-account-contract.js";
import {walletSessionRequirements} from "../wallet/session-requirements.js";
import {ExchangeError} from "./errors.js";

export const resolveTransactionAccount = async (
  dependencies: Readonly<{activeWallet: ActiveWalletReadPort; clock: CanonicalClock}>,
  chainId: EvmChainId, account: AddressTarget, signal: AbortSignal,
  bound?: WalletBoundAccountReference,
) => {
  if (bound && (bound.account.chainId !== chainId || !bound.requiredMethods.some(m => m === "eth_sendTransaction"))) throw new ExchangeError("wallet_session_unusable");
  const initial = bound === undefined
    ? await dependencies.activeWallet.resolveAccount({chainId, requiredMethods: walletSessionRequirements.requiredMethods}, signal)
    : await dependencies.activeWallet.validateBoundAccount(bound, signal);
  if (initial.connection.status !== "connected" || !initial.sessionSource) throw new ExchangeError("wallet_not_connected");
  if (initial.account.chainId !== chainId || !sameEvmAccountIdentity(initial.account, initial.permission.account) ||
      !initial.permission.requiredMethods.some(m => m === "eth_sendTransaction")) throw new ExchangeError("wallet_session_unusable");
  if (account.kind === "address" && account.address !== initial.account.address) throw new ExchangeError("wallet_session_unusable");
  return initial;
};

export const captureTransactionSession = async (
  dependencies: Readonly<{activeWallet: ActiveWalletReadPort; clock: CanonicalClock}>,
  chainId: EvmChainId, account: AddressTarget, expiresAt: string, signal: AbortSignal,
  bound: WalletBoundAccountReference,
) => {
  const initial = await resolveTransactionAccount(dependencies, chainId, account, signal, bound);
  const connection = initial.connection;
  const session = initial.sessionSource;
  const assertLive = async (candidateExpiry = expiresAt): Promise<void> => {
    const effectiveExpiry = candidateExpiry < expiresAt ? candidateExpiry : expiresAt;
    if (signal.aborted) throw new ExchangeError("request_aborted");
    if (dependencies.clock.now() >= effectiveExpiry || dependencies.clock.now() >= connection.expiresAt) throw new ExchangeError("review_expired");
    await dependencies.activeWallet.validateBoundAccount(initial.permission, signal);
    if (signal.aborted) throw new ExchangeError("request_aborted");
    if (dependencies.clock.now() >= effectiveExpiry || dependencies.clock.now() >= connection.expiresAt) throw new ExchangeError("review_expired");
  };
  await assertLive();
  return Object.freeze({initial, connection, session, assertLive});
};
