import type {ChainAnchor} from "../evm/primitives.js";
import {ChainOperationError} from "./errors.js";

/** Headers read for one command. A fork can change the hash at a height. */
export class BlockIdentities {
  readonly #headers = new Map<ChainAnchor["blockHash"], Pick<ChainAnchor, "blockNumber" | "blockTimestamp">>();

  constructor(private readonly chainId: ChainAnchor["chainId"]) {}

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
