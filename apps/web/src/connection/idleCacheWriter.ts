import type { Persistence } from "@t3tools/client-runtime/platform";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadDetailSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  remainingBackgroundCacheDeferralMs,
  subscribeBackgroundCacheDeferral,
} from "./cacheWriteDeferral";

const DEFAULT_SETTLE_DELAY_MS = 2_500;
const DEFAULT_BETWEEN_WRITES_DELAY_MS = 1_000;
const DEFAULT_IDLE_TIMEOUT_MS = 2_000;
const MAX_PENDING_THREADS = 16;

export interface PendingThreadCacheWrite {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly snapshot: OrchestrationV2ThreadDetailSnapshot;
  readonly isLatest: () => boolean;
}

export interface PendingShellCacheWrite {
  readonly environmentId: EnvironmentId;
  readonly snapshot: OrchestrationV2ShellSnapshot;
  readonly origin: Persistence.ShellCacheOrigin | undefined;
  readonly isLatest: () => boolean;
}

interface PersistedThreadMeta {
  readonly key: string;
  readonly generation: number;
  readonly envGeneration: number;
  readonly eventLogId: OrchestrationV2ThreadDetailSnapshot["eventLogId"];
  readonly snapshotSequence: number;
  readonly historyCursor: string | null | undefined;
  readonly hasMoreHistory: boolean | undefined;
  readonly latestLocalTurnOrdinal: number | null | undefined;
}

interface PersistedShellMeta {
  readonly environmentId: EnvironmentId;
  readonly generation: number;
  readonly origin: Persistence.ShellCacheOrigin | undefined;
}

export interface IdleCacheWriterOptions {
  readonly writeThread: (
    entry: PendingThreadCacheWrite,
  ) => Effect.Effect<boolean, Persistence.ConnectionPersistenceError>;
  readonly writeShell: (
    entry: PendingShellCacheWrite,
  ) => Effect.Effect<boolean, Persistence.ConnectionPersistenceError>;
  readonly yieldToTask: Effect.Effect<void>;
  readonly settleDelayMs?: number;
  readonly betweenWritesDelayMs?: number;
  readonly idleTimeoutMs?: number;
  readonly maxPendingThreads?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Effect.Effect<void>;
  readonly waitIdle?: (timeoutMs: number) => Effect.Effect<void>;
  readonly attachLifecycleListeners?: boolean;
}

export interface IdleCacheWriter {
  readonly enqueueThread: (entry: PendingThreadCacheWrite) => void;
  readonly enqueueShell: (
    environmentId: EnvironmentId,
    snapshot: OrchestrationV2ShellSnapshot,
    origin: Persistence.ShellCacheOrigin | undefined,
  ) => void;
  readonly getPendingThread: (key: string) => Option.Option<OrchestrationV2ThreadDetailSnapshot>;
  readonly getPendingShell: (
    environmentId: EnvironmentId,
  ) => Option.Option<Persistence.CachedShellSnapshot>;
  readonly cancelThread: (key: string) => void;
  readonly cancelEnvironment: (environmentId: EnvironmentId) => void;
  readonly flushNow: () => void;
  readonly waitForDrain: Effect.Effect<void>;
  readonly yieldForEncoding: Effect.Effect<void>;
}

function defaultHostSleep(ms: number): Effect.Effect<void> {
  return Effect.sleep(ms);
}

function defaultWaitBrowserIdle(timeoutMs: number): Effect.Effect<void> {
  return Effect.suspend(() => {
    const win =
      typeof window !== "undefined"
        ? (window as Window & {
            requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
            cancelIdleCallback?: (id: number) => void;
          })
        : undefined;
    if (win && typeof win.requestIdleCallback === "function") {
      return Effect.callback<void>((resume) => {
        const id = win.requestIdleCallback(() => resume(Effect.void), { timeout: timeoutMs });
        return Effect.sync(() => {
          win.cancelIdleCallback?.(id);
        });
      });
    }
    return Effect.yieldNow;
  });
}

function sameThreadMeta(
  meta: PersistedThreadMeta,
  key: string,
  generation: number,
  envGeneration: number,
  snapshot: OrchestrationV2ThreadDetailSnapshot,
): boolean {
  return (
    meta.key === key &&
    meta.generation === generation &&
    meta.envGeneration === envGeneration &&
    meta.eventLogId === snapshot.eventLogId &&
    meta.snapshotSequence === snapshot.snapshotSequence &&
    meta.historyCursor === snapshot.historyCursor &&
    meta.hasMoreHistory === snapshot.hasMoreHistory &&
    meta.latestLocalTurnOrdinal === snapshot.latestLocalTurnOrdinal
  );
}

/**
 * Coalesces and defers large IndexedDB cache writes (`saveThread`, `saveShell`) until the UI is
 * quiet and browser-idle, while preserving read-your-own-writes consistency and flushing eagerly
 * on `pagehide` / `visibilitychange(hidden)`.
 */
export const makeIdleCacheWriter = Effect.fn("web.connectionStorage.makeIdleCacheWriter")(
  function* (options: IdleCacheWriterOptions) {
    const settleDelayMs = options.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS;
    const betweenWritesDelayMs = options.betweenWritesDelayMs ?? DEFAULT_BETWEEN_WRITES_DELAY_MS;
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const maxPendingThreads = options.maxPendingThreads ?? MAX_PENDING_THREADS;
    const now = options.now ?? Date.now;
    const sleep = options.sleep ?? defaultHostSleep;
    const waitIdle = options.waitIdle ?? defaultWaitBrowserIdle;
    const attachLifecycleListeners = options.attachLifecycleListeners ?? true;

    let disposed = false;
    let urgent = false;
    let nextFlushAtMs = 0;

    const pendingThreads = new Map<string, PendingThreadCacheWrite>();
    const inFlightThreads = new Map<string, PendingThreadCacheWrite>();
    const pendingShells = new Map<EnvironmentId, PendingShellCacheWrite>();
    const inFlightShells = new Map<EnvironmentId, PendingShellCacheWrite>();

    // WeakMaps avoid retaining detached snapshots; generation counters invalidate entries on remove/clear.
    const lastPersistedThreads = new WeakMap<object, PersistedThreadMeta>();
    const lastPersistedShells = new WeakMap<object, PersistedShellMeta>();
    const threadGenerations = new Map<string, number>();
    const envGenerations = new Map<EnvironmentId, number>();
    const shellGenerations = new Map<EnvironmentId, number>();
    let shellTicketCounter = 0;
    const latestShellTickets = new Map<EnvironmentId, number>();

    let wakeWork: (() => void) | null = null;
    let wakeWaiter: (() => void) | null = null;
    const drainWaiters = new Set<() => void>();

    const hasPendingWork = () => pendingShells.size > 0 || pendingThreads.size > 0;
    const isIdle = () =>
      !hasPendingWork() && inFlightShells.size === 0 && inFlightThreads.size === 0;

    const notifyDrainWaiters = () => {
      if (!isIdle() || drainWaiters.size === 0) return;
      const waiters = [...drainWaiters];
      drainWaiters.clear();
      for (const resolve of waiters) resolve();
    };

    const signalWork = () => {
      const wake = wakeWork;
      if (wake !== null) {
        wakeWork = null;
        wake();
      }
    };

    const signalWaiter = () => {
      const wake = wakeWaiter;
      if (wake !== null) {
        wakeWaiter = null;
        wake();
      }
    };

    const scheduleSettle = () => {
      if (urgent) return;
      const current = now();
      const target = Math.max(
        current + settleDelayMs,
        current + remainingBackgroundCacheDeferralMs(current),
      );
      if (target > nextFlushAtMs) nextFlushAtMs = target;
    };

    const waitUntilWork = Effect.callback<void>((resume) => {
      if (disposed || hasPendingWork()) {
        resume(Effect.void);
        return;
      }
      const wake = () => resume(Effect.void);
      wakeWork = wake;
      return Effect.sync(() => {
        if (wakeWork === wake) wakeWork = null;
      });
    });

    // Interruptible wait that wakes early on urgent flush (pagehide/hidden) or interaction reschedule.
    const waitInterruptible = (effect: Effect.Effect<void>) =>
      Effect.raceFirst(
        effect,
        Effect.callback<void>((resume) => {
          if (disposed || urgent) {
            resume(Effect.void);
            return;
          }
          const wake = () => resume(Effect.void);
          wakeWaiter = wake;
          return Effect.sync(() => {
            if (wakeWaiter === wake) wakeWaiter = null;
          });
        }),
      );

    const threadGeneration = (key: string) => threadGenerations.get(key) ?? 0;
    const envGeneration = (environmentId: EnvironmentId) => envGenerations.get(environmentId) ?? 0;
    const shellGeneration = (environmentId: EnvironmentId) =>
      shellGenerations.get(environmentId) ?? 0;

    const bumpThreadGeneration = (key: string) => {
      threadGenerations.set(key, threadGeneration(key) + 1);
    };
    const bumpShellGeneration = (environmentId: EnvironmentId) => {
      shellGenerations.set(environmentId, shellGeneration(environmentId) + 1);
      latestShellTickets.set(environmentId, ++shellTicketCounter);
    };

    const flushNow = () => {
      if (disposed || isIdle()) return;
      urgent = true;
      nextFlushAtMs = 0;
      signalWaiter();
      signalWork();
    };

    const onInteractionDeferred = () => {
      if (disposed || urgent || !hasPendingWork()) return;
      const target = now() + remainingBackgroundCacheDeferralMs(now());
      if (target > nextFlushAtMs) {
        nextFlushAtMs = target;
        signalWaiter();
      }
    };

    const paceNextWrite = () => {
      if (!urgent && hasPendingWork()) {
        nextFlushAtMs = Math.max(nextFlushAtMs, now() + betweenWritesDelayMs);
      }
    };

    const workerLoop = Effect.gen(function* () {
      while (!disposed) {
        if (!hasPendingWork()) {
          urgent = false;
          notifyDrainWaiters();
          yield* waitUntilWork;
          continue;
        }

        if (!urgent) {
          const currentNow = now();
          const waitMs = Math.max(
            nextFlushAtMs - currentNow,
            remainingBackgroundCacheDeferralMs(currentNow),
          );
          if (waitMs > 0) {
            yield* waitInterruptible(sleep(waitMs));
            continue;
          }
          yield* waitInterruptible(waitIdle(idleTimeoutMs));
          if (disposed) break;
          if (!urgent) {
            const afterIdleNow = now();
            if (
              nextFlushAtMs > afterIdleNow ||
              remainingBackgroundCacheDeferralMs(afterIdleNow) > 0
            ) {
              continue;
            }
          }
        }

        const nextShellEntry = pendingShells.entries().next();
        if (!nextShellEntry.done) {
          const [envId, entry] = nextShellEntry.value;
          pendingShells.delete(envId);
          if (entry.isLatest()) {
            inFlightShells.set(envId, entry);
            const generationAtStart = shellGeneration(envId);
            const persisted = yield* options.writeShell(entry).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not persist environment shell cache.").pipe(
                  Effect.annotateLogs({ environmentId: envId, error: error.message }),
                  Effect.as(false),
                ),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  if (inFlightShells.get(envId) === entry) inFlightShells.delete(envId);
                }),
              ),
            );
            if (persisted && entry.isLatest() && shellGeneration(envId) === generationAtStart) {
              lastPersistedShells.set(entry.snapshot, {
                environmentId: envId,
                generation: generationAtStart,
                origin: entry.origin,
              });
            }
            paceNextWrite();
          }
          notifyDrainWaiters();
          continue;
        }

        const nextThreadEntry = pendingThreads.entries().next();
        if (!nextThreadEntry.done) {
          const [key, entry] = nextThreadEntry.value;
          pendingThreads.delete(key);
          if (entry.isLatest()) {
            inFlightThreads.set(key, entry);
            const generationAtStart = threadGeneration(key);
            const envGenerationAtStart = envGeneration(entry.environmentId);
            const persisted = yield* options.writeThread(entry).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not persist the thread cache.").pipe(
                  Effect.annotateLogs({
                    environmentId: entry.environmentId,
                    threadId: entry.threadId,
                    error: error.message,
                  }),
                  Effect.as(false),
                ),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  if (inFlightThreads.get(key) === entry) inFlightThreads.delete(key);
                }),
              ),
            );
            if (
              persisted &&
              entry.isLatest() &&
              threadGeneration(key) === generationAtStart &&
              envGeneration(entry.environmentId) === envGenerationAtStart
            ) {
              lastPersistedThreads.set(entry.snapshot.projection, {
                key,
                generation: generationAtStart,
                envGeneration: envGenerationAtStart,
                eventLogId: entry.snapshot.eventLogId,
                snapshotSequence: entry.snapshot.snapshotSequence,
                historyCursor: entry.snapshot.historyCursor,
                hasMoreHistory: entry.snapshot.hasMoreHistory,
                latestLocalTurnOrdinal: entry.snapshot.latestLocalTurnOrdinal,
              });
            }
            paceNextWrite();
          }
          notifyDrainWaiters();
        }
      }
      notifyDrainWaiters();
    });

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const unsubscribe = subscribeBackgroundCacheDeferral(onInteractionDeferred);
        const handleVisibilityChange = () => {
          if (typeof document !== "undefined" && document.visibilityState === "hidden") {
            flushNow();
          }
        };
        if (attachLifecycleListeners && typeof window !== "undefined") {
          window.addEventListener?.("pagehide", flushNow);
        }
        if (attachLifecycleListeners && typeof document !== "undefined") {
          document.addEventListener?.("visibilitychange", handleVisibilityChange);
        }
        return { unsubscribe, handleVisibilityChange };
      }),
      ({ unsubscribe, handleVisibilityChange }) =>
        Effect.sync(() => {
          disposed = true;
          unsubscribe();
          if (attachLifecycleListeners && typeof window !== "undefined") {
            window.removeEventListener?.("pagehide", flushNow);
          }
          if (attachLifecycleListeners && typeof document !== "undefined") {
            document.removeEventListener?.("visibilitychange", handleVisibilityChange);
          }
          pendingThreads.clear();
          inFlightThreads.clear();
          pendingShells.clear();
          inFlightShells.clear();
          signalWaiter();
          signalWork();
          notifyDrainWaiters();
        }),
    );

    yield* Effect.forkScoped(workerLoop);

    const supersededThreads = new WeakSet<PendingThreadCacheWrite>();

    const supersedeThread = (key: string) => {
      const inFlight = inFlightThreads.get(key);
      if (inFlight) supersededThreads.add(inFlight);
    };

    const enqueueThread = (entry: PendingThreadCacheWrite) => {
      if (disposed) return;
      if (!pendingThreads.has(entry.key) && !inFlightThreads.has(entry.key)) {
        const previous = lastPersistedThreads.get(entry.snapshot.projection);
        if (
          previous !== undefined &&
          sameThreadMeta(
            previous,
            entry.key,
            threadGeneration(entry.key),
            envGeneration(entry.environmentId),
            entry.snapshot,
          )
        ) {
          return;
        }
      }
      pendingThreads.delete(entry.key);
      supersedeThread(entry.key);
      const current: PendingThreadCacheWrite = {
        ...entry,
        isLatest: () => !supersededThreads.has(current) && entry.isLatest(),
      };
      pendingThreads.set(entry.key, current);
      if (pendingThreads.size > maxPendingThreads) {
        const oldestKey = pendingThreads.keys().next().value;
        if (oldestKey !== undefined && oldestKey !== entry.key) {
          pendingThreads.delete(oldestKey);
        }
      }
      scheduleSettle();
      signalWork();
    };

    const enqueueShell = (
      environmentId: EnvironmentId,
      snapshot: OrchestrationV2ShellSnapshot,
      origin: Persistence.ShellCacheOrigin | undefined,
    ) => {
      if (disposed) return;
      if (!pendingShells.has(environmentId) && !inFlightShells.has(environmentId)) {
        const previous = lastPersistedShells.get(snapshot);
        if (
          previous !== undefined &&
          previous.environmentId === environmentId &&
          previous.generation === shellGeneration(environmentId) &&
          previous.origin === origin
        ) {
          return;
        }
      }
      const ticket = ++shellTicketCounter;
      latestShellTickets.set(environmentId, ticket);
      pendingShells.delete(environmentId);
      pendingShells.set(environmentId, {
        environmentId,
        snapshot,
        origin,
        isLatest: () => latestShellTickets.get(environmentId) === ticket,
      });
      scheduleSettle();
      signalWork();
    };

    const getPendingThread = (key: string): Option.Option<OrchestrationV2ThreadDetailSnapshot> => {
      const entry = pendingThreads.get(key) ?? inFlightThreads.get(key);
      return entry !== undefined ? Option.some(entry.snapshot) : Option.none();
    };

    const getPendingShell = (
      environmentId: EnvironmentId,
    ): Option.Option<Persistence.CachedShellSnapshot> => {
      const entry = pendingShells.get(environmentId) ?? inFlightShells.get(environmentId);
      if (entry === undefined) return Option.none();
      return Option.some(
        entry.origin === undefined ? entry.snapshot : { ...entry.snapshot, origin: entry.origin },
      );
    };

    const cancelThread = (key: string) => {
      supersedeThread(key);
      bumpThreadGeneration(key);
      pendingThreads.delete(key);
      inFlightThreads.delete(key);
      notifyDrainWaiters();
    };

    const cancelEnvironment = (environmentId: EnvironmentId) => {
      envGenerations.set(environmentId, envGeneration(environmentId) + 1);
      bumpShellGeneration(environmentId);
      pendingShells.delete(environmentId);
      inFlightShells.delete(environmentId);
      const prefix = `${environmentId}:`;
      for (const map of [pendingThreads, inFlightThreads]) {
        for (const key of map.keys()) {
          if (key.startsWith(prefix)) {
            supersedeThread(key);
            bumpThreadGeneration(key);
            map.delete(key);
          }
        }
      }
      notifyDrainWaiters();
    };

    const waitForDrain = Effect.callback<void>((resume) => {
      if (isIdle()) {
        resume(Effect.void);
        return;
      }
      const resolve = () => resume(Effect.void);
      drainWaiters.add(resolve);
      return Effect.sync(() => {
        drainWaiters.delete(resolve);
      });
    });

    // Yields between encoding chunks; pauses mid-encode if a tab switch starts while encoding.
    const yieldForEncoding = Effect.gen(function* () {
      if (disposed || urgent) {
        yield* options.yieldToTask;
        return;
      }
      let waitedForDeferral = false;
      while (!disposed && !urgent) {
        const deferMs = remainingBackgroundCacheDeferralMs(now());
        if (deferMs <= 0) break;
        waitedForDeferral = true;
        yield* waitInterruptible(sleep(deferMs));
      }
      if (waitedForDeferral) {
        if (!disposed && !urgent) {
          yield* waitInterruptible(waitIdle(idleTimeoutMs));
        }
        return;
      }
      yield* options.yieldToTask;
    });

    return {
      enqueueThread,
      enqueueShell,
      getPendingThread,
      getPendingShell,
      cancelThread,
      cancelEnvironment,
      flushNow,
      waitForDrain,
      yieldForEncoding,
    } satisfies IdleCacheWriter;
  },
);
