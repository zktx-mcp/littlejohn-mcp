import type { ChainAnchor } from "../evm/primitives.js";
import { ethereumMainnetId } from "../registry/client.js";

/** Height order, or null if the anchors contradict a single canonical history. */
export function compareCanonicalBlocks(left: ChainAnchor, right: ChainAnchor): -1 | 0 | 1 | null {
  if (left.chainId !== right.chainId) return null;
  if (left.blockNumber === right.blockNumber) {
    return left.blockHash === right.blockHash && left.blockTimestamp === right.blockTimestamp ? 0 : null;
  }
  if (left.blockHash === right.blockHash) return null;
  const order = BigInt(left.blockNumber) < BigInt(right.blockNumber) ? -1 : 1;
  if (left.blockTimestamp === right.blockTimestamp) return left.chainId === ethereumMainnetId ? null : order;
  const timeOrder = left.blockTimestamp < right.blockTimestamp ? -1 : 1;
  return order === timeOrder ? order : null;
}
