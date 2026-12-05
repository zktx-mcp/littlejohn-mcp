import type { ObservationWriter, ObservationAuthority } from "../core/index.js";
import type { WalletSessionSource } from "../runtime/source-identity.js";
import type { selectTransactionContractFacts } from "../intelligence/transaction-facts.js";
import { transactionContractSourceClaim } from "../intelligence/transaction-contracts.js";
import type { ExchangeObservation } from "./observation.js";
import { captureCanonicalJson } from "../core/index.js";
import { exchangeObservationEvidence, exchangeChainClaim, exchangeOfficialClaim, exchangeWalletClaim, exchangePendingNonceClaim, exchangeContractChainClaim } from "./evidence.js";
import {ethereumEvidenceClaim, ethereumEvidenceTargets} from "./evidence.js";
import type {EthereumTransactionObservation} from "./ethereum-observation.js";
import type {TransactionObservation} from "./observation-contract.js";
export const recordExchangeEvidence = (
  data: TransactionObservation,
  observations: ObservationWriter,
  dependencies: Readonly<{reads: {observationAuthority: ObservationAuthority}; transactions: {observationAuthority: ObservationAuthority};
    officialAssetObservationAuthority: ObservationAuthority}>,
  session: WalletSessionSource,
  contracts: readonly ({ role: ExchangeObservation["contracts"][number]["role"] } & ReturnType<typeof selectTransactionContractFacts>)[],
): void => {
  if ("deployment" in data) throw new TypeError("Robinhood evidence received an Ethereum observation.");
  const evidence = exchangeObservationEvidence;
  const record = (declaration: typeof evidence.chain.declaration, source: ObservationAuthority, value: ReturnType<typeof captureCanonicalJson>, anchored: boolean) => {
    const target = observations.bind(declaration);
    observations.record(target.slot, { source, claims: [{ role: target.roles.value, value, ...(anchored ? { chainAnchor: data.block } : {}) }] });
  };
  record(evidence.chain.declaration, dependencies.reads.observationAuthority, exchangeChainClaim(data), true);
  if (data.official !== null) record(evidence.official.declaration, dependencies.officialAssetObservationAuthority, exchangeOfficialClaim(data), false);
  record(evidence.wallet.declaration, session.observationAuthority, exchangeWalletClaim(data), false);
  record(evidence.pending.declaration, dependencies.transactions.observationAuthority, exchangePendingNonceClaim(data), false);
  for (const entry of contracts) {
    const targets = evidence.contracts.find(({ role }) => role === entry.role)!;
    record(targets.chain.declaration, dependencies.reads.observationAuthority, exchangeContractChainClaim(entry.facts), true);
    for (const source of entry.observations) record(targets[source.role].declaration, source.source, source.claim, true);
  }
};

export function recordEthereumExchangeEvidence(data: EthereumTransactionObservation, writer: ObservationWriter,
  authorities: Readonly<Record<(typeof ethereumEvidenceTargets)[number]["name"],ObservationAuthority>>) {
  for (const entry of ethereumEvidenceTargets) {
    const target=writer.bind(entry.declaration);
    writer.record(target.slot,{source:authorities[entry.name],claims:[ethereumEvidenceClaim(entry,data,target)]});
  }
}
