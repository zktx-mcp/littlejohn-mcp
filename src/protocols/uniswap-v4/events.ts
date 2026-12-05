import {keccak256FromUtf8} from "../../evm/keccak256.js";
import {evmAddressSchema, type EvmAddress} from "../../evm/identities.js";
import type {Hash32, HexBytes} from "../../core/client.js";
import { uniswapV4SwapTopic } from "./event-contract.js";
import type { EvmAbiCodec } from "../../chain/index.js";
import { uniswapV4ContractAddresses } from "./deployment.js";


export const permitApprovalTopic = keccak256FromUtf8("Approval(address,address,address,uint160,uint48)");
const indexedAddress = (word: string | undefined): EvmAddress => {
  if (word === undefined || !/^0x0{24}[0-9a-f]{40}$/u.test(word)) throw new TypeError("Invalid indexed event address.");
  return evmAddressSchema.parse(`0x${word.slice(26)}`);
};
export interface UniswapV4EventLog { readonly address: EvmAddress; readonly topics: readonly Hash32[]; readonly data: HexBytes }

// These static event encodings are replayable in the App without an RPC or
// server codec. Reject both out-of-width values and noncanonical sign extension.
function eventWords(data: HexBytes, widths: readonly number[]): readonly bigint[] | null {
  if (data.length !== 2 + 64 * widths.length) return null;
  const words: bigint[] = [];
  for (const [index, width] of widths.entries()) {
    const raw = BigInt("0x" + data.slice(2 + 64 * index, 66 + 64 * index));
    const value = width < 0 ? BigInt.asIntN(256, raw) : raw;
    if (width < 0 ? BigInt.asIntN(-width, value) !== value : BigInt.asUintN(width, value) !== value) return null;
    words.push(value);
  }
  return words;
}

export function readUniswapV4SwapEvent(log: UniswapV4EventLog) {
  if (log.topics.length !== 3 || log.topics[0] !== uniswapV4SwapTopic) return null;
  const words = eventWords(log.data, [-128, -128, 160, 128, -24, 24]);
  if (!words || !/^0x0{24}[0-9a-f]{40}$/u.test(log.topics[2] ?? "")) return null;
  return {poolId:log.topics[1]!, sender:indexedAddress(log.topics[2]), amount0:words[0]!.toString(), amount1:words[1]!.toString()};
}

export function readPermit2ApprovalEvent(log: UniswapV4EventLog) {
  if (log.topics.length !== 4 || log.topics[0] !== permitApprovalTopic ||
      !log.topics.slice(1).every(topic => /^0x0{24}[0-9a-f]{40}$/u.test(topic))) return null;
  const words = eventWords(log.data, [160, 48]);
  if (!words) return null;
  return {owner:indexedAddress(log.topics[1]), token:indexedAddress(log.topics[2]), spender:indexedAddress(log.topics[3]),
    amount:words[0]!.toString(), expiration:words[1]!.toString()};
}

export const createUniswapV4EventDecoder = (codec: EvmAbiCodec) => Object.freeze({
  swap(log: UniswapV4EventLog, poolManager = uniswapV4ContractAddresses.poolManager) {
    if (log.address !== poolManager || log.topics[0] !== uniswapV4SwapTopic) return null;
    if (log.topics.length !== 3) throw new TypeError("Invalid V4 Swap topics.");
    const [amount0, amount1] = codec.decodeParameters([{ type: "int128" }, { type: "int128" }, { type: "uint160" },
      { type: "uint128" }, { type: "int24" }, { type: "uint24" }], log.data);
    if (typeof amount0 !== "bigint" || typeof amount1 !== "bigint") throw new TypeError("Invalid V4 Swap amounts.");
    return Object.freeze({ poolId: log.topics[1]!, sender: indexedAddress(log.topics[2]),
      amount0: amount0.toString(), amount1: amount1.toString() });
  },
  approval(log: UniswapV4EventLog, permit2 = uniswapV4ContractAddresses.permit2) {
    if (log.address !== permit2 || log.topics[0] !== permitApprovalTopic) return null;
    if (log.topics.length !== 4) throw new TypeError("Invalid Permit2 Approval topics.");
    const [amount, expiration] = codec.decodeParameters([{ type: "uint160" }, { type: "uint48" }], log.data);
    if (typeof amount !== "bigint" || amount < 0n || amount >= 1n << 160n ||
        typeof expiration !== "number" || !Number.isSafeInteger(expiration) || expiration < 0 || expiration >= 2 ** 48) {
      throw new TypeError("Invalid Permit2 Approval amount or expiration.");
    }
    return Object.freeze({ owner: indexedAddress(log.topics[1]), token: indexedAddress(log.topics[2]),
      spender: indexedAddress(log.topics[3]), amount: amount.toString(10), expiration: expiration.toString(10) });
  },
});
