import type {ChainAnchor} from "../evm/primitives.js";
import type {EvmAddress} from "../evm/identities.js";
import {ChainOperationError} from "./errors.js";

/** Canonical headers and account nonces observed within one command. */
export class BlockIdentities {
  readonly #headers = new Map<ChainAnchor["blockHash"], Pick<ChainAnchor, "blockNumber" | "blockTimestamp">>();
  readonly #confirmedNonces = new Map<string, string>();

  constructor(private readonly chainId: ChainAnchor["chainId"]) {}

  observeConfirmedNonce(block: ChainAnchor, account: EvmAddress, nonce: string): void {
    this.observe(block);
    const key = `${block.blockHash}/${account}`;
    const previous = this.#confirmedNonces.get(key);
    if (previous !== undefined && previous !== nonce) throw new ChainOperationError("source_inconsistent");
    this.#confirmedNonces.set(key, nonce);
  }

  observe(block: ChainAnchor): void {
    const previous = this.#headers.get(block.blockHash);
    const {blockNumber, blockTimestamp} = block;
    if (block.chainId !== this.chainId || (previous &&
        (previous.blockNumber !== blockNumber || previous.blockTimestamp !== blockTimestamp))) {
      throw new ChainOperationError("source_inconsistent");
    }
    if (!previous) this.#headers.set(block.blockHash, {blockNumber, blockTimestamp});
  }
}
