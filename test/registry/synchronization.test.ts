import { describe, expect, it, vi } from "vitest";

import {
  createOfficialAssetSynchronization,
  officialAssetSnapshotRevisionSchema,
  type CommittedOfficialAssetSnapshot,
  type OfficialAssetSnapshotStore,
  type OfficialAssetSynchronizationResult,
} from "../../src/registry/index.js";
import {
  createRobinhoodOfficialAssetSourceClient,
} from "../../src/registry/official-assets.js";
import type {
  RobinhoodOfficialAssetSourceClient,
  RobinhoodOfficialAssetSourceObservation,
} from "../../src/registry/official-asset-source-contract.js";

const observedAt = "2026-07-21T00:00:00.000Z";
const sourceObservation = async (): Promise<RobinhoodOfficialAssetSourceObservation> =>
  await createRobinhoodOfficialAssetSourceClient({
    fetch: (async () => new Response(JSON.stringify({
      assets: [{
        id: `0x${"11".repeat(32)}`,
        status: "ASSET_STATUS_ACTIVE",
        deployments: [{ chainId: 4663, contractAddress: `0x${"22".repeat(20)}` }],
      }],
    }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch,
    now: () => new Date(observedAt),
  }).read(new AbortController().signal).then((result) => {
    if (result.status !== "observed") throw new Error("Expected source observation.");
    return result.observation;
  });

const committed = (
  observation: RobinhoodOfficialAssetSourceObservation,
  byte: number,
): CommittedOfficialAssetSnapshot => Object.freeze({
  ...observation,
  revision: officialAssetSnapshotRevisionSchema.parse(Buffer.alloc(16, byte).toString("base64url")),
  updatedAt: observation.sourceObservedAt,
});

describe("official asset synchronization", () => {
  it("shares one source read and one atomic replacement across concurrent callers", async () => {
    const observation = await sourceObservation();
    let release: (() => void) | undefined;
    const sourceRead = vi.fn(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return Object.freeze({ status: "observed" as const, observation });
    });
    let stored: CommittedOfficialAssetSnapshot | undefined;
    const replaceSnapshot = vi.fn((input: RobinhoodOfficialAssetSourceObservation) => {
      stored = committed(input, 1);
      return stored;
    });
    const owner = new AbortController();
    const synchronization = createOfficialAssetSynchronization({
      source: Object.freeze({ read: sourceRead }),
      store: Object.freeze({ markRefreshFailed: vi.fn(), readSnapshot: () => stored, replaceSnapshot }),
      signal: owner.signal,
    });

    const first = synchronization.synchronize(new AbortController().signal);
    const second = synchronization.synchronize(new AbortController().signal);
    expect(sourceRead).toHaveBeenCalledTimes(1);
    release?.();

    const results = await Promise.all([first, second]);
    expect(results).toEqual([
      { status: "current", snapshot: stored },
      { status: "current", snapshot: stored },
    ]);
    expect(replaceSnapshot).toHaveBeenCalledTimes(1);
    await synchronization.close();
  });

  it("publishes shared work and close before synchronous lifecycle reentry", async () => {
    const sourceFailure = new Error("source read failed");
    let rejectSource!: (reason: unknown) => void;
    const sourceResult = new Promise<never>((_resolve, reject) => {
      rejectSource = reject;
    });
    const stoppedCaller = new AbortController();
    stoppedCaller.abort();
    let synchronization!: ReturnType<typeof createOfficialAssetSynchronization>;
    let reenteredRead!: Promise<OfficialAssetSynchronizationResult>;
    let reenteredClose!: Promise<void>;
    let sourceReads = 0;
    let ownerAbortObserved = false;
    const source: RobinhoodOfficialAssetSourceClient = Object.freeze({
      read(signal: AbortSignal) {
        sourceReads += 1;
        signal.addEventListener("abort", () => {
          ownerAbortObserved = true;
          reenteredClose = synchronization.close();
        }, { once: true });
        if (sourceReads === 1) {
          reenteredRead = synchronization.synchronize(new AbortController().signal);
        }
        return sourceResult;
      },
    });
    synchronization = createOfficialAssetSynchronization({
      source,
      store: Object.freeze({ markRefreshFailed: vi.fn(), readSnapshot: () => undefined, replaceSnapshot: vi.fn() }),
      signal: new AbortController().signal,
    });

    const stopped = synchronization.synchronize(stoppedCaller.signal);
    expect(sourceReads).toBe(1);
    await expect(stopped).resolves.toEqual({
      status: "unavailable",
      storedRevision: null,
      reason: "request_aborted",
    });

    let closeSettled = false;
    const closing = synchronization.close();
    void closing.then(
      () => { closeSettled = true; },
      () => { closeSettled = true; },
    );
    expect(ownerAbortObserved).toBe(true);
    expect(reenteredClose).toBe(closing);
    expect(synchronization.close()).toBe(closing);
    await new Promise<void>((resolveTurn) => { setImmediate(resolveTurn); });
    expect(closeSettled).toBe(false);

    rejectSource(sourceFailure);
    await expect(reenteredRead).rejects.toBe(sourceFailure);
    await expect(closing).resolves.toBeUndefined();
    expect(closeSettled).toBe(true);
    expect(synchronization.close()).toBe(closing);
    await expect(synchronization.synchronize(new AbortController().signal)).resolves.toEqual({
      status: "unavailable",
      storedRevision: null,
      reason: "runtime_state_unavailable",
    });
  });

  it("preserves the prior revision when a source read fails", async () => {
    const observation = await sourceObservation();
    const prior = committed(observation, 2);
    const store: OfficialAssetSnapshotStore = Object.freeze({
      markRefreshFailed: vi.fn(), readSnapshot: () => prior,
      replaceSnapshot: vi.fn(),
    });
    const synchronization = createOfficialAssetSynchronization({
      source: Object.freeze({
        read: async () => Object.freeze({
          status: "unavailable" as const,
          reason: "source_unavailable" as const,
        }),
      }),
      store,
      signal: new AbortController().signal,
    });

    await expect(synchronization.synchronize(new AbortController().signal)).resolves.toEqual({
      status: "unavailable",
      storedRevision: prior.revision,
      reason: "source_unavailable",
    });
    expect(store.markRefreshFailed).toHaveBeenCalledWith(prior.revision);
    expect(store.replaceSnapshot).not.toHaveBeenCalled();
    await synchronization.close();
  });

  it("drains the source read without committing an observation after owner close", async () => {
    const observation = await sourceObservation();
    let ownerAborted = false;
    let release: (() => void) | undefined;
    const source: RobinhoodOfficialAssetSourceClient = Object.freeze({
      read: async (signal: AbortSignal) =>
        await new Promise<Readonly<{
          status: "observed";
          observation: RobinhoodOfficialAssetSourceObservation;
        }>>((resolve) => {
          signal.addEventListener("abort", () => {
            ownerAborted = true;
          }, { once: true });
          release = () => resolve(Object.freeze({ status: "observed", observation }));
        }),
    });
    const replaceSnapshot = vi.fn();
    const synchronization = createOfficialAssetSynchronization({
      source,
      store: Object.freeze({
        markRefreshFailed: vi.fn(), readSnapshot: () => undefined,
        replaceSnapshot,
      }),
      signal: new AbortController().signal,
    });

    const active = synchronization.synchronize(new AbortController().signal);
    let closeResolved = false;
    const closing = synchronization.close().then(() => { closeResolved = true; });
    expect(ownerAborted).toBe(true);
    await Promise.resolve();
    expect(closeResolved).toBe(false);
    release?.();
    await expect(active).resolves.toEqual({
      status: "unavailable",
      storedRevision: null,
      reason: "runtime_state_unavailable",
    });
    await expect(closing).resolves.toBeUndefined();
    expect(replaceSnapshot).not.toHaveBeenCalled();
  });

  it("stops one caller without aborting or relabeling the shared source read", async () => {
    const observation = await sourceObservation();
    let release: (() => void) | undefined;
    const sourceRead = vi.fn(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return Object.freeze({ status: "observed" as const, observation });
    });
    let stored: CommittedOfficialAssetSnapshot | undefined;
    const synchronization = createOfficialAssetSynchronization({
      source: Object.freeze({ read: sourceRead }),
      store: Object.freeze({
        markRefreshFailed: vi.fn(), readSnapshot: () => stored,
        replaceSnapshot: (input: RobinhoodOfficialAssetSourceObservation) =>
          (stored = committed(input, 3)),
      }),
      signal: new AbortController().signal,
    });
    const caller = new AbortController();
    const stopped = synchronization.synchronize(caller.signal);
    const continuing = synchronization.synchronize(new AbortController().signal);
    caller.abort();
    await expect(stopped).resolves.toEqual({
      status: "unavailable",
      storedRevision: null,
      reason: "request_aborted",
    });
    release?.();
    await expect(continuing).resolves.toMatchObject({ status: "current" });
    expect(sourceRead).toHaveBeenCalledTimes(1);
    await synchronization.close();
  });

  it("does not convert storage or local source failures into source results", async () => {
    const localFailure = new Error("local source bug");
    const sourceFailure = createOfficialAssetSynchronization({
      source: Object.freeze({ read: async () => { throw localFailure; } }),
      store: Object.freeze({ markRefreshFailed: vi.fn(), readSnapshot: () => undefined, replaceSnapshot: vi.fn() }),
      signal: new AbortController().signal,
    });
    await expect(sourceFailure.synchronize(new AbortController().signal)).rejects.toBe(localFailure);
    await expect(sourceFailure.close()).resolves.toBeUndefined();

    const storageFailure = new Error("storage failed");
    const storage = createOfficialAssetSynchronization({
      source: Object.freeze({ read: vi.fn() }),
      store: Object.freeze({
        markRefreshFailed: vi.fn(), readSnapshot: () => { throw storageFailure; },
        replaceSnapshot: vi.fn(),
      }),
      signal: new AbortController().signal,
    });
    await expect(storage.synchronize(new AbortController().signal)).rejects.toBe(storageFailure);
    await expect(storage.close()).resolves.toBeUndefined();
  });
});
