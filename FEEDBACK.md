# Uniswap Developer Feedback

Little John MCP is a local MCP server for AI apps such as Codex, Claude Desktop
and Antigravity. It reads markets and wallets, shows the results as cards in the
same conversation, and lets the user review a swap there before approving it in
their own wallet. The model never signs or sends a transaction.

This feedback covers the Uniswap v4 integration built for ETHGlobal Agentic
Markets 2026 (Continuity track).

## What we integrated

| Area | Network | Uniswap component |
| --- | --- | --- |
| Pool spot price and fees | Ethereum Mainnet, Robinhood Chain | v4 `PoolManager`, `StateView`, `PositionManager.poolKeys` |
| Swap review and wallet request | Ethereum Mainnet (native ETH/USDC) | Universal Router `execute` with a single `V4_SWAP` command, Permit2 |
| Receipt verification | Ethereum Mainnet | v4 `Swap` event, ERC-20 `Transfer` logs, native ETH movements from a call trace |
| Trade history charts | Ethereum Mainnet, Robinhood Chain | Candles built from finalized v4 `Swap` events |

Code at the submitted commit:

- [Ethereum v4 deployment record](https://github.com/zktx-mcp/littlejohn-mcp/blob/62de926e0d6d1fcfa345bfdddfad7d940542b7c2/src/protocols/uniswap-v4/deployment.ts#L41-L92):
  `PoolManager`, `StateView`, `PositionManager`, Universal Router, Permit2 and
  V4 Quoter addresses with their runtime code identities, sourced from
  `Uniswap/contracts` `deployments/json/1.json`.
- [Swap encoding](https://github.com/zktx-mcp/littlejohn-mcp/blob/62de926e0d6d1fcfa345bfdddfad7d940542b7c2/src/protocols/uniswap-v4/ethereum-evm.ts#L54-L80):
  exact input and exact output, `SETTLE`/`TAKE` actions, and the native ETH
  refund `TAKE` for exact-output ETH→USDC.
- [Swap review on Ethereum](https://github.com/zktx-mcp/littlejohn-mcp/blob/62de926e0d6d1fcfa345bfdddfad7d940542b7c2/src/protocols/uniswap-v4/ethereum-execution.ts):
  pinned-block reads of the pool state and the V4 Quoter before a review is shown.
- [Receipt effect check](https://github.com/zktx-mcp/littlejohn-mcp/blob/62de926e0d6d1fcfa345bfdddfad7d940542b7c2/src/receipt-activity/verification.ts):
  compares the reviewed request with the observed logs and ETH movements.

## What helped

- The deployment JSON files in `Uniswap/contracts`. We pinned one revision and
  checked every address and its runtime code against it before use.
- Verified sources on Sourcify for the Universal Router deployments. They let us
  confirm which Router build matches which source release.
- The v4 `StateView` and `V4Quoter` contracts. Reading `getSlot0` and quoting at
  one fixed block made the review values reproducible.
- `PositionManager.poolKeys(bytes25)`. It let us recover a full `PoolKey` from a
  `PoolId` and recompute the ID to confirm it.

## Difficulties

**1. Several Universal Router addresses on Ethereum, with no single answer for
which one to use.** The v4 docs, the `contracts` deployment table and the Router
2.2.0 release list different Ethereum addresses (2.1.1, 2.1.2, 2.2 and others).
Some depend on an extra factory for USDC settlement, and their exact-output
decoders differ. Choosing one took source and bytecode comparison across six
deployments. *Impact:* the first swap request could not be built until that
comparison was finished.

**2. Verifying the native ETH refund of an exact-output ETH→USDC swap.** The
user prepays a maximum amount of ETH. The pool takes what the swap needs and the
rest is returned. ERC-20 `Transfer` logs show the USDC side, but native ETH
moves without logs. Confirming the amount actually spent and the refund needed
a call trace (`debug_traceTransaction` with `flatCallTracer` and
`includePrecompiles: true`). The swap guide does not cover how to verify this
outcome. The collect-fees guide has a native ETH verification step that would
apply here. *Impact:* Ethereum swaps in Little John stay disabled unless the
user's RPC provides complete traces.

**3. Many common RPC endpoints do not support tracing.** Without traces, an
integrator can verify the USDC amount from logs but not the ETH refund. The docs
do not say which outcomes can be confirmed without a trace. *Impact:* we had to
show the user which parts of a receipt are verified and which are not.

**4. The refund path in the Router source.** Whether a refund comes from the
Router's own ETH balance (`SWEEP`) or from the `PoolManager` credit for this
swap (`TAKE` with `OPEN_DELTA`) matters for safety. A whole-balance `SWEEP` can
pay out ETH that was already sitting in the Router. We confirmed the
`OPEN_DELTA` path by reading the Router and v4-periphery source.

## Suggestions

1. **Link native ETH verification from the swap guide.** Reuse the native ETH
   check from the collect-fees guide (Phase 3) for exact-output swaps paid in ETH.
2. **Add an exact-output ETH→USDC example that checks both amounts.** Show the
   USDC received and the ETH refunded, using `SETTLE` with the prepaid maximum and
   `TAKE` with `OPEN_DELTA` for the refund rather than a balance `SWEEP`.
3. **State what can be verified without a trace.** For example: USDC received
   from `Transfer` logs, the swap amounts from the v4 `Swap` event, and the ETH
   refund only with a call trace.
4. **Publish one canonical Universal Router per chain and version.** Mark which
   address the Trading API uses, which ones are superseded, and which need an
   extra factory dependency.

## Verification status

- Pool prices, quotes and review cards were checked at pinned Ethereum Mainnet
  blocks. Chart candles were checked against the raw `Swap` events of a
  published archive.
- Receipt verification was tested with retained RPC responses and a mock
  wallet. A swap approved in a real wallet on Ethereum Mainnet has not been
  recorded as part of this submission.
