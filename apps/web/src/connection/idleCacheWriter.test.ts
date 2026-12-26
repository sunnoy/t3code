import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadDetailSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { afterEach } from "vite-plus/test";

import {
  deferBackgroundCacheWrites,
  resetBackgroundCacheDeferralForTests,
} from "./cacheWriteDeferral";
import {
  makeIdleCacheWriter,
  type IdleCacheWriter,
  type PendingShellCacheWrite,
  type PendingThreadCacheWrite,
} from "./idleCacheWriter";

function fakeThreadSnapshot(
  threadId: ThreadId,
  sequence: number,
  projection?: object,
): OrchestrationV2ThreadDetailSnapshot {
  return {
    snapshotSequence: sequence,
    projection: (projection ?? {
      thread: { id: threadId },
    }) as OrchestrationV2ThreadDetailSnapshot["projection"],
  };
}

function fakeShellSnapshot(sequence: number): OrchestrationV2ShellSnapshot {
  return {
    snapshotSequence: sequence,
    schemaVersion: 1,
    projects: [],
    threads: [],
    archivedThreads: [],
  } as unknown as OrchestrationV2ShellSnapshot;
}

afterEach(() => {
  resetBackgroundCacheDeferralForTests();
});

describe("makeIdleCacheWriter", () => {
  it.effect(
    "coalesces rapid saves, serves pending snapshots on read, and deduplicates persisted projections",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-1");
        const threadId = ThreadId.make("thread-1");
        const key = `${envId}:${threadId}`;
        const written: PendingThreadCacheWrite[] = [];

        const writer = yield* makeIdleCacheWriter({
          yieldToTask: Effect.void,
          settleDelayMs: 5,
          betweenWritesDelayMs: 0,
          idleTimeoutMs: 5,
          sleep: () => Effect.void,
          waitIdle: () => Effect.void,
          attachLifecycleListeners: false,
          writeShell: () => Effect.succeed(true),
          writeThread: (entry) =>
            Effect.sync(() => {
              written.push(entry);
              return true;
            }),
        });

        let ticket = 0;
        const snap1 = fakeThreadSnapshot(threadId, 1);
        const snap2 = fakeThreadSnapshot(threadId, 2);
        const t1 = ++ticket;
        writer.enqueueThread({
          key,
          environmentId: envId,
          threadId,
          snapshot: snap1,
          isLatest: () => ticket === t1,
        });
        const t2 = ++ticket;
        writer.enqueueThread({
          key,
          environmentId: envId,
          threadId,
          snapshot: snap2,
          isLatest: () => ticket === t2,
        });

        expect(writer.getPendingThread(key)).toEqual(Option.some(snap2));

        yield* writer.waitForDrain;
        expect(written).toHaveLength(1);
        expect(written[0]?.snapshot).toBe(snap2);
        expect(Option.isNone(writer.getPendingThread(key))).toBe(true);

        // Re-enqueueing the exact same persisted projection + sequence is skipped.
        const t3 = ++ticket;
        writer.enqueueThread({
          key,
          environmentId: envId,
          threadId,
          snapshot: snap2,
          isLatest: () => ticket === t3,
        });
        expect(Option.isNone(writer.getPendingThread(key))).toBe(true);
        yield* writer.waitForDrain;
        expect(written).toHaveLength(1);

        const newLog = { ...snap2, eventLogId: "replacement-log" };
        writer.enqueueThread({
          key,
          environmentId: envId,
          threadId,
          snapshot: newLog,
          isLatest: () => true,
        });
        expect(writer.getPendingThread(key)).toEqual(Option.some(newLog));
        yield* writer.waitForDrain;
        expect(written.map((entry) => entry.snapshot)).toEqual([snap2, newLog]);
      }),
  );

  it.effect(
    "holds writes while interaction deferral is active and flushes immediately on flushNow",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-2");
        const threadId = ThreadId.make("thread-2");
        const key = `${envId}:${threadId}`;
        const written: number[] = [];
        const sleepStarted = yield* Deferred.make<void>();
        const holdSleep = yield* Deferred.make<void>();

        const writer = yield* makeIdleCacheWriter({
          yieldToTask: Effect.void,
          settleDelayMs: 2_500,
          betweenWritesDelayMs: 1_000,
          idleTimeoutMs: 2_000,
          sleep: () =>
            Deferred.succeed(sleepStarted, undefined).pipe(
              Effect.andThen(Deferred.await(holdSleep)),
            ),
          waitIdle: () => Effect.void,
          attachLifecycleListeners: false,
          writeShell: () => Effect.succeed(true),
          writeThread: (entry) =>
            Effect.sync(() => {
              written.push(entry.snapshot.snapshotSequence);
              return true;
            }),
        });

        deferBackgroundCacheWrites(5_000);
        writer.enqueueThread({
          key,
          environmentId: envId,
          threadId,
          snapshot: fakeThreadSnapshot(threadId, 10),
          isLatest: () => true,
        });

        yield* Deferred.await(sleepStarted);
        expect(written).toEqual([]);

        writer.flushNow();
        yield* writer.waitForDrain;
        expect(written).toEqual([10]);
      }),
  );

  it.effect(
    "cancels pending writes and invalidates deduplication on cancelThread and cancelEnvironment",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-3");
        const threadId = ThreadId.make("thread-3");
        const key = `${envId}:${threadId}`;
        const writtenThreads: number[] = [];
        const writtenShells: PendingShellCacheWrite[] = [];

        const writer = yield* makeIdleCacheWriter({
          yieldToTask: Effect.void,
          settleDelayMs: 0,
          betweenWritesDelayMs: 0,
          idleTimeoutMs: 0,
          sleep: () => Effect.void,
          waitIdle: () => Effect.void,
          attachLifecycleListeners: false,
          writeShell: (entry) =>
            Effect.sync(() => {
              writtenShells.push(entry);
              return true;
            }),
          writeThread: (entry) =>
            Effect.sync(() => {
              writtenThreads.push(entry.snapshot.snapshotSequence);
              return true;
            }),
        });

        const sharedProjection = { thread: { id: threadId } };
        const snap = fakeThreadSnapshot(threadId, 4, sharedProjection);
        const shellSnap = fakeShellSnapshot(7);

        writer.enqueueThread({
          key,
          environmentId: envId,
          threadId,
          snapshot: snap,
          isLatest: () => true,
        });
        writer.enqueueShell(envId, shellSnap, undefined);
        yield* writer.waitForDrain;
        expect(writtenThreads).toEqual([4]);
        expect(writtenShells).toHaveLength(1);

        // Clearing the environment invalidates WeakMap dedup so the same objects persist again.
        writer.cancelEnvironment(envId);
        writer.enqueueThread({
          key,
          environmentId: envId,
          threadId,
          snapshot: snap,
          isLatest: () => true,
        });
        writer.enqueueShell(envId, shellSnap, undefined);
        yield* writer.waitForDrain;
        expect(writtenThreads).toEqual([4, 4]);
        expect(writtenShells).toHaveLength(2);

        // Canceling a thread before flush drops it without writing.
        const held = yield* Deferred.make<void>();
        const writer2 = yield* makeIdleCacheWriter({
          yieldToTask: Effect.void,
          settleDelayMs: 1_000,
          betweenWritesDelayMs: 0,
          idleTimeoutMs: 0,
          sleep: () => Deferred.await(held),
          waitIdle: () => Effect.void,
          attachLifecycleListeners: false,
          writeShell: () => Effect.succeed(true),
          writeThread: (entry) =>
            Effect.sync(() => {
              writtenThreads.push(entry.snapshot.snapshotSequence);
              return true;
            }),
        });
        writer2.enqueueThread({
          key,
          environmentId: envId,
          threadId,
          snapshot: fakeThreadSnapshot(threadId, 99),
          isLatest: () => true,
        });
        expect(Option.isSome(writer2.getPendingThread(key))).toBe(true);
        writer2.cancelThread(key);
        expect(Option.isNone(writer2.getPendingThread(key))).toBe(true);
        yield* Deferred.succeed(held, undefined);
        yield* writer2.waitForDrain;
        expect(writtenThreads).toEqual([4, 4]);
      }),
  );

  it.effect(
    "pauses yieldForEncoding during interaction bursts and wakes immediately on flushNow",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-4");
        const threadId = ThreadId.make("thread-4");
        const key = `${envId}:${threadId}`;
        const paused = yield* Deferred.make<void>();
        const holdSleep = yield* Deferred.make<void>();
        const finished = yield* Deferred.make<void>();
        let yieldDuringEncode: Effect.Effect<void> = Effect.void;

        const writer: IdleCacheWriter = yield* makeIdleCacheWriter({
          yieldToTask: Effect.void,
          settleDelayMs: 0,
          betweenWritesDelayMs: 0,
          idleTimeoutMs: 0,
          sleep: () =>
            Deferred.succeed(paused, undefined).pipe(Effect.andThen(Deferred.await(holdSleep))),
          waitIdle: () => Effect.void,
          attachLifecycleListeners: false,
          writeShell: () => Effect.succeed(true),
          writeThread: () =>
            Effect.gen(function* () {
              deferBackgroundCacheWrites(5_000);
              yield* yieldDuringEncode;
              yield* Deferred.succeed(finished, undefined);
              return true;
            }),
        });
        yieldDuringEncode = writer.yieldForEncoding;

        writer.enqueueThread({
          key,
          environmentId: envId,
          threadId,
          snapshot: fakeThreadSnapshot(threadId, 1),
          isLatest: () => true,
        });

        yield* Deferred.await(paused);
        expect(yield* Deferred.isDone(finished)).toBe(false);

        // flushNow must wake an in-flight write even though pendingThreads is already empty.
        writer.flushNow();
        const awaiter = yield* Deferred.await(finished).pipe(Effect.forkChild);
        yield* Fiber.join(awaiter);
        yield* writer.waitForDrain;
      }),
  );
});
