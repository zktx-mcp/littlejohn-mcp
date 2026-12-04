import type {CanonicalClock} from "../../src/core/index.js";
import type {ReceivedTransactionHash, WalletRequestResponse, WalletTransactionAttempt} from "../../src/wallet/request-contract.js";

// These fixtures stand in for the parent Wallet port, including its receipt clock.
// Worker tests exercise the actual IPC producer independently.
export function transactionAttempt(clock: CanonicalClock, response: Promise<WalletRequestResponse>,
  settlement: Promise<WalletRequestResponse> = response): WalletTransactionAttempt {
  let first: WalletRequestResponse["status"] | null = null;
  let last: WalletRequestResponse["status"] | null = null;
  const firstHash = new Promise<ReceivedTransactionHash | null>((resolve, reject) => {
    let finished = false;
    const observe = (value: WalletRequestResponse, terminal: boolean) => {
      if (finished) return;
      if (value.status === "hash_returned") {
        finished = true;
        let walletHashReceivedAt: ReceivedTransactionHash["walletHashReceivedAt"] = null;
        try { walletHashReceivedAt = clock.now(); }
        catch { /* The first hash remains known even when its receipt time is unavailable. */ }
        resolve({transactionHash: value.transactionHash, walletHashReceivedAt});
      } else if (terminal) {
        finished = true;
        resolve(null);
      }
    };
    void response.then(value => { first = value.status; observe(value, false); }).catch(reject);
    void settlement.then(value => { last = value.status; observe(value, true); }).catch(reject);
  });
  return {response, settlement, firstHash, originalOutcomes: () => ({response: first, settlement: last})};
}
