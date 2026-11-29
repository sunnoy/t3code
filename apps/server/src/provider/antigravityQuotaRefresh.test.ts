import { it } from "@effect/vitest";
import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";
import { makeAntigravityQuotaRefresh } from "./antigravityQuotaRefresh.ts";

const ok = (checkedAt: string, resetsAt?: string): ServerProviderUsageLimits => ({
  checkedAt,
  windows: [
    {
      id: "gemini-5h",
      kind: "session",
      label: "Gemini · 5-hour",
      usedPercent: 40,
      ...(resetsAt === undefined ? {} : { resetsAt }),
    },
  ],
});

const makeHarness = Effect.fn("makeQuotaRefreshHarness")(function* (
  initial?: ServerProviderUsageLimits,
) {
  const reads = yield* Queue.unbounded<void>();
  const published = yield* Ref.make(initial);
  const result = yield* Ref.make<ServerProviderUsageLimits>(ok("1970-01-01T00:00:00.000Z"));
  const quota = yield* makeAntigravityQuotaRefresh(
    Queue.offer(reads, undefined).pipe(Effect.andThen(Ref.get(result))),
    (limits) => Ref.set(published, limits),
    Ref.get(published),
  );
  const readCount = Effect.yieldNow.pipe(Effect.andThen(Queue.size(reads)));
  return { quota, reads, readCount, result };
});

describe("Antigravity quota refresh", () => {
  it.effect("demand reads keep five minutes between attempts, failed ones included", () =>
    Effect.gen(function* () {
      const { quota, reads, readCount, result } = yield* makeHarness();
      yield* Ref.set(result, {
        checkedAt: "1970-01-01T00:00:00.000Z",
        windows: [],
        unavailable: { reason: "probeFailed" },
      });
      yield* quota.request("demand");
      yield* Queue.take(reads);
      yield* TestClock.adjust("4 minutes");
      yield* quota.request("demand");
      yield* TestClock.adjust("59 seconds");
      yield* quota.request("demand");
      expect(yield* readCount).toBe(0);
      yield* TestClock.adjust("1 second");
      yield* quota.request("demand");
      yield* Queue.take(reads);
    }),
  );

  it.effect("background checks read once, spread out, when nothing is published", () =>
    Effect.gen(function* () {
      const { quota, reads, readCount } = yield* makeHarness();
      yield* quota.request("background");
      yield* quota.request("background");
      yield* TestClock.adjust("45 seconds");
      yield* Queue.take(reads);
      expect(yield* readCount).toBe(0);
      // Fresh limits are not read again by health checks until the fallback age.
      yield* TestClock.adjust("29 minutes");
      yield* quota.request("background");
      yield* TestClock.adjust("45 seconds");
      expect(yield* readCount).toBe(0);
      yield* TestClock.adjust("31 minutes");
      yield* quota.request("background");
      yield* TestClock.adjust("45 seconds");
      yield* Queue.take(reads);
    }),
  );

  it.effect("background checks read after a used window resets", () =>
    Effect.gen(function* () {
      const { quota, reads, readCount } = yield* makeHarness(
        ok("1970-01-01T00:00:00.000Z", "1970-01-01T00:10:00.000Z"),
      );
      yield* TestClock.adjust("9 minutes");
      yield* quota.request("background");
      yield* TestClock.adjust("45 seconds");
      expect(yield* readCount).toBe(0);
      yield* TestClock.adjust("1 minute");
      yield* quota.request("background");
      yield* TestClock.adjust("45 seconds");
      yield* Queue.take(reads);
    }),
  );

  it.effect("reads once after a burst of turns goes quiet", () =>
    Effect.gen(function* () {
      const { quota, reads, readCount } = yield* makeHarness(ok("1970-01-01T00:00:00.000Z"));
      yield* quota.turnSettled;
      yield* TestClock.adjust("60 seconds");
      yield* quota.turnSettled;
      yield* TestClock.adjust("60 seconds");
      expect(yield* readCount).toBe(0);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.take(reads);
      // The next turn waits out the five-minute floor instead of being dropped.
      yield* quota.turnSettled;
      yield* TestClock.adjust("90 seconds");
      expect(yield* readCount).toBe(0);
      yield* TestClock.adjust("4 minutes");
      yield* Queue.take(reads);
    }),
  );

  it.effect("a demand read covers a pending turn", () =>
    Effect.gen(function* () {
      const { quota, reads, readCount } = yield* makeHarness(ok("1970-01-01T00:00:00.000Z"));
      yield* quota.turnSettled;
      yield* quota.request("demand");
      yield* Queue.take(reads);
      yield* TestClock.adjust("10 minutes");
      expect(yield* readCount).toBe(0);
    }),
  );

  it.effect("an account change lets the new account read right away", () =>
    Effect.gen(function* () {
      const { quota, reads } = yield* makeHarness();
      yield* quota.request("demand");
      yield* Queue.take(reads);
      yield* quota.reset;
      yield* quota.request("demand");
      yield* Queue.take(reads);
    }),
  );
});
