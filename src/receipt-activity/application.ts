import { setTimeout as delay } from "node:timers/promises";
import {canonicalJsonStringify, captureCanonicalJson, parseUnsignedDecimal, parseHash32, type Hash32, type ApplicationFailure} from "../core/index.js";
import {evmAccountIdentitySchema, type EvmAccountIdentity} from "../evm/identities.js";
import {readAccountNonce} from "../chain/transaction-reads.js";
import {BlockIdentities} from "../chain/block-identities.js";
import { ReceiptActivityError } from "./errors.js";
import {getRuntimeOperationFailure} from "../runtime/errors.js";
import { normalizeReceiptActivityFailure } from "./operation-error.js";
import {
  transactionDependencyEventSchema, receivedWalletTransactionSchema, walletHashAdmissionSchema, type WalletHashAdmission,
  type TransactionDependencyEvent, type ReceivedWalletTransaction,
  type TransactionReceiptAdmissionPort, type WalletReceiptReservation,
} from "./admission.js";
import type {ChainInvocationContext} from "../chain/invocation-lifecycle.js";
import { compareCanonicalBlocks } from "../chain/block-order.js";
import { finalityHeadsToConfirm, observeLedgerBlocks, recordReceivedWalletHash, type HeldReorgObservation, type LedgerInspectionCommit, type TransactionLedgerRecord, type TransactionLedgerStore, type ReceiptInspectionSuccess } from "./contracts.js";
import { createReceiptInspector, type ReceiptInspectionDependencies } from "./inspection.js";
import { receiptActivityLimits } from "./limits.js";

export type ReceiptQueryResult = Readonly<{record:TransactionLedgerRecord | null; observation:ReceiptInspectionSuccess["data"]["status"] | null}> &
  (Readonly<{status:"observed"}> | Readonly<{status:"unavailable"; failure:ApplicationFailure}>);

export function readActivityPage(store: TransactionLedgerStore, accountInput: EvmAccountIdentity, cursorInput: Hash32 | null) {
  const account = evmAccountIdentitySchema.parse(accountInput);
  const cursor = cursorInput === null ? null : parseHash32(cursorInput);
  const records = store.list(account, cursor, receiptActivityLimits.pageSize + 1);
  const visible = records.slice(0, receiptActivityLimits.pageSize);
  return Object.freeze({ account, records: visible,
    nextCursor: records.length > receiptActivityLimits.pageSize ? visible.at(-1)!.transactionHash : null });
}

export class ReceiptActivity implements TransactionReceiptAdmissionPort {
  readonly #dependencies: ReceiptInspectionDependencies;
  readonly #store: TransactionLedgerStore;
  readonly #inspector: ReturnType<typeof createReceiptInspector>;
  readonly #reservations = new Map<WalletReceiptReservation, {account: EvmAccountIdentity; generation: string} | null>();
  // Only this live owner can correlate an unrecorded hash with its hold.
  readonly #failedHashes = new Map<string, {
    transactionHash: Hash32; walletHashReceivedAt: WalletHashAdmission["receivedAt"]; reorg: HeldReorgObservation | null;
  }>();
  readonly #controllers = new Set<AbortController>();
  readonly #calls = new Set<Promise<unknown>>();
  #closed = false;
  #closing: Promise<void> | undefined;

  constructor(dependencies: ReceiptInspectionDependencies, store: TransactionLedgerStore) {
    this.#dependencies = dependencies;
    this.#store = store;
    this.#inspector = createReceiptInspector(dependencies);
  }

  reserveWalletTransaction(): WalletReceiptReservation {
    this.#assertOpen();
    const reservation = Object.freeze({}) as WalletReceiptReservation;
    this.#reservations.set(reservation, null);
    return reservation;
  }

  releaseWalletTransaction(reservation: WalletReceiptReservation): void { this.#reservations.delete(reservation); }

  sendHold(account: EvmAccountIdentity): "clear" | "known_hash" | "unresolved" {
    this.#assertOpen();
    try {
      const generation = this.#store.readSendHold(account);
      if (generation === null) return "clear";
      return this.#failedHashes.has(generation) ? "known_hash" : "unresolved";
    } catch (error) {
      throw new ReceiptActivityError(getRuntimeOperationFailure(error)?.error.code ?? "internal_error");
    }
  }

  acquireWalletSend(reservation: WalletReceiptReservation, account: EvmAccountIdentity, revision: string): void {
    this.#assertOpen();
    if (this.#reservations.get(reservation) !== null) throw new ReceiptActivityError("state_conflict");
    const generation = this.#store.acquireSendHold(account, revision);
    this.#reservations.set(reservation, {account, generation});
  }

  finishWithoutHash(reservation: WalletReceiptReservation): void {
    const hold = this.#reservations.get(reservation);
    if (!hold || this.#failedHashes.has(hold.generation)) return;
    try { this.#store.releaseSendHold(hold.account, hold.generation); }
    catch {
      // The release transaction did not establish a clean generation. The
      // persisted hold still gates this account, including after restart.
    }
  }

  recordWalletTransaction(reservation: WalletReceiptReservation, input: WalletHashAdmission): ReceivedWalletTransaction {
    this.#assertOpen();
    const hold = this.#reservations.get(reservation);
    const value = walletHashAdmissionSchema.parse(captureCanonicalJson(input));
    if (!hold || hold.account.chainId !== value.reference.account.chainId || hold.account.address !== value.reference.account.address) {
      throw new ReceiptActivityError("state_conflict");
    }
    try {
      if (value.receivedAt === null) throw new ReceiptActivityError("runtime_state_unavailable");
      const timed = {...value, receivedAt: value.receivedAt};
      const record = recordReceivedWalletHash(timed, this.#store.read(hold.account, timed.transactionHash));
      this.#store.write(record, undefined, hold.generation);
      this.#reservations.delete(reservation);
      return timed;
    } catch (error) {
      this.#failedHashes.set(hold.generation, {transactionHash: value.transactionHash, walletHashReceivedAt: value.receivedAt, reorg: null});
      throw error;
    }
  }

  async #inspectOnce(account: EvmAccountIdentity, hash: Hash32, context: ChainInvocationContext, headers: BlockIdentities,
    observeStatus: (status: ReceiptInspectionSuccess["data"]["status"]) => void, scanRevision?: string) {
    const basis = this.#store.read(account,hash);
    observeLedgerBlocks(headers, basis);
    const generation = this.#store.readSendHold(account);
    const failed = generation !== null ? this.#failedHashes.get(generation) : undefined;
    const receivedAt = basis?.receivedAt ?? this.#dependencies.chain.clock.now();
    const reference = basis?.origin.kind === "wallet" ? basis.origin.reference : null;
    let committed: LedgerInspectionCommit | undefined;
    const inspection = await this.#inspector.inspect({account,transactionHash:hash,reference},context, async (candidate, detailReads) => {
      const old = basis?.inspection?.data;
      if (old?.status === "included" && candidate.data.status === "included" &&
          old.block.blockNumber !== candidate.data.block.blockNumber) {
        const canonical = await this.#dependencies.chain.reads.resolveBlock(context,{kind:"number",blockNumber:old.block.blockNumber});
        headers.observe(canonical.anchor);
        if (canonical.anchor.blockNumber !== old.block.blockNumber || canonical.anchor.blockHash === old.block.blockHash ||
            compareCanonicalBlocks(canonical.anchor, candidate.data.block) === null) throw new ReceiptActivityError("source_inconsistent");
      }
      const latest = this.#store.read(account, hash);
      observeLedgerBlocks(headers, latest);
      const heads = finalityHeadsToConfirm(latest, candidate);
      for (const head of heads) {
        const canonical = await this.#dependencies.chain.reads.resolveBlock(context,{kind:"number",blockNumber:head.blockNumber});
        headers.observe(canonical.anchor);
        if (compareCanonicalBlocks(canonical.anchor, head) !== 0) {
          throw new ReceiptActivityError("source_inconsistent");
        }
      }
      this.#assertOpen();
      if (context.signal.aborted) throw new ReceiptActivityError("request_aborted");
      const recovery = generation !== null && failed?.transactionHash === hash && this.#failedHashes.get(generation) === failed
        ? {generation, walletHashReceivedAt:failed.walletHashReceivedAt, reorg:failed.reorg} : null;
      committed = this.#store.commitInspection({account,transactionHash:hash,basis,inspection:candidate,detailReads,receivedAt,recovery,confirmedHeads:heads,headers,
        ...(scanRevision === undefined ? {} : {scanRevision})},this.#dependencies.chain.clock);
      if (committed.hold === "released" && recovery) this.#failedHashes.delete(recovery.generation);
      else if (committed.hold === "retained" && failed && candidate.data.status === "reorged") failed.reorg = candidate.data;
      if (committed.scanChanged) throw new ReceiptActivityError("state_conflict");
      if (committed.foreignSender && scanRevision === undefined) throw new ReceiptActivityError("source_inconsistent");
    },observeStatus,headers);
    if (!committed) throw new ReceiptActivityError("internal_error");
    return {inspection, committed};
  }

  async inspectWalletTransaction(input: ReceivedWalletTransaction, signal: AbortSignal): Promise<void> {
    const value = receivedWalletTransactionSchema.parse(captureCanonicalJson(input));
    const record = this.get(value.reference.account, value.transactionHash);
    if (record?.origin.kind !== "wallet" || canonicalJsonStringify(captureCanonicalJson(record.origin.reference)) !==
        canonicalJsonStringify(captureCanonicalJson(value.reference))) throw new ReceiptActivityError("state_conflict");
    const result = await this.inspect(value.reference.account, value.transactionHash, signal);
    if (result.status !== "observed") throw new ReceiptActivityError(result.failure.error.code);
  }

  get(account: EvmAccountIdentity, hash: Hash32): TransactionLedgerRecord | null {
    this.#assertOpen();
    return this.#store.read(evmAccountIdentitySchema.parse(account), parseHash32(hash));
  }

  list(accountInput: EvmAccountIdentity, cursorInput: Hash32 | null = null) {
    this.#assertOpen();
    return readActivityPage(this.#store, accountInput, cursorInput);
  }

  inspect(accountInput: EvmAccountIdentity, hashInput: Hash32, signal: AbortSignal): Promise<ReceiptQueryResult> {
    const account = evmAccountIdentitySchema.parse(accountInput);
    const hash = parseHash32(hashInput);
    return this.#run(signal, async (currentSignal) => {
      let observation: ReceiptQueryResult["observation"] = null;
      try {
        await this.#dependencies.chain.chainInvocations.run(currentSignal, async context => {
          const headers = new BlockIdentities(account.chainId);
          headers.observe((await this.#dependencies.chain.reads.resolveBlock(context,{kind:"latest"})).anchor);
          for (;;) {
            const {inspection} = await this.#inspectOnce(account,hash,context,headers,status => {observation = status;});
            if (inspection.data.status === "included" || inspection.data.status === "reorged") break;
            await delay(receiptActivityLimits.pollingMilliseconds,undefined,{signal:context.signal,ref:false});
          }
        });
        return {status:"observed" as const, observation, record:this.get(account,hash)};
      } catch (error) {
        return {status:"unavailable" as const, observation, record:this.get(account,hash), failure:normalizeReceiptActivityFailure(error,currentSignal)};
      }
    });
  }

  currentRevision(accountInput: EvmAccountIdentity): string {
    this.#assertOpen();
    return this.#store.revision(evmAccountIdentitySchema.parse(accountInput));
  }

  reconcileAccount(accountInput: EvmAccountIdentity, signal: AbortSignal,
    observe: (event: TransactionDependencyEvent) => void, commandHeaders?: BlockIdentities): Promise<void> {
    const account = evmAccountIdentitySchema.parse(accountInput);
    if (typeof observe !== "function") throw new TypeError("A dependency observer is required.");
    return this.#run(signal, async (currentSignal) => {
      let expectedRevision = this.#store.revision(account);
      const emit = (event: TransactionDependencyEvent): void => {
        this.#assertOpen();
        if (currentSignal.aborted) throw new ReceiptActivityError("request_aborted");
        observe(transactionDependencyEventSchema.parse(event));
      };
      const assertRevision = (): void => {
        this.#assertOpen();
        if (this.#store.revision(account) !== expectedRevision) throw new ReceiptActivityError("state_conflict");
      };
      await this.#dependencies.chain.chainInvocations.run(currentSignal, async (context) => {
        const headers = commandHeaders ?? new BlockIdentities(account.chainId);
        const block = await this.#dependencies.chain.reads.resolveBlock(context, {kind: "latest"});
        headers.observe(block.anchor);
        const nonce = await readAccountNonce(this.#dependencies.chain.transactions, context, block, account.address, headers);
        assertRevision();
        emit({kind: "begin", account, revision: expectedRevision, block: block.anchor,
          source: this.#dependencies.chain.transactions.observationAuthority, confirmedNonce: parseUnsignedDecimal(nonce.confirmed)});
        const generation = this.#store.readSendHold(account);
        const recoveryHash = generation === null ? undefined : this.#failedHashes.get(generation)?.transactionHash;
        for (const {hash, record} of this.#candidates(account, recoveryHash, assertRevision)) {
          assertRevision();
          if (!record && hash !== recoveryHash) throw new ReceiptActivityError("runtime_state_unavailable");
          const {inspection,committed} = await this.#inspectOnce(account,hash,context,headers,() => {},expectedRevision);
          expectedRevision = committed.revision;
          assertRevision();
          const data = inspection.data;
          const observed = data.status === "pending" || data.status === "included"
            ? {sender: data.actualSender, nonce: data.nonce} : record?.observedTransaction;
          if (observed && (observed.sender !== account.address || BigInt(observed.nonce) < BigInt(nonce.confirmed))) continue;
          if (data.status === "pending") emit({kind: "dependency", value: {status: "pending", transactionHash: hash, nonce: data.nonce}});
          else if (data.status !== "included") emit({kind: "dependency", value: {
            status: data.status === "not_found" ? "not_found" : "unavailable", transactionHash: hash, nonce: observed?.nonce ?? null}});
        }
        assertRevision();
        emit({kind: "complete", account, revision: expectedRevision});
      });
    });
  }

  // Merge the one live unrecorded hash into the indexed pages in key order.
  *#candidates(account: EvmAccountIdentity, missing: Hash32 | undefined, check: () => void): Generator<{hash: Hash32; record: TransactionLedgerRecord | null}> {
    let cursor: Hash32 | null = null;
    for (;;) {
      check();
      const page = this.#store.listReconciliation(account, cursor, receiptActivityLimits.pageSize);
      check();
      for (const record of page) {
        const hash = record.transactionHash;
        if ((cursor !== null && hash <= cursor) || record.account.chainId !== account.chainId ||
            record.account.address !== account.address) throw new ReceiptActivityError("runtime_state_unavailable");
        if (missing !== undefined && missing <= hash) {
          if (missing !== hash) yield {hash: missing, record: this.#store.read(account, missing)};
          missing = undefined;
        }
        yield {hash, record};
        cursor = hash;
      }
      if (page.length < receiptActivityLimits.pageSize) break;
    }
    if (missing !== undefined) yield {hash: missing, record: this.#store.read(account, missing)};
  }

  #assertOpen(): void { if (this.#closed) throw new ReceiptActivityError("runtime_state_unavailable"); }

  #run<Value>(signal: AbortSignal, work: (signal: AbortSignal) => Promise<Value>): Promise<Value> {
    this.#assertOpen();
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) controller.abort();
    this.#controllers.add(controller);
    const result = work(controller.signal).finally(() => {
      this.#calls.delete(result); this.#controllers.delete(controller); signal.removeEventListener("abort", abort);
    });
    this.#calls.add(result); return result;
  }

  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    this.#closed = true;
    this.#reservations.clear();
    this.#failedHashes.clear();
    for (const controller of this.#controllers) controller.abort();
    this.#closing = Promise.allSettled([...this.#calls]).then(() => undefined);
    return this.#closing;
  }
}
