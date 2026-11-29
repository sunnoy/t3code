/**
 * Each quota read starts `agy` against Google, so reads follow user activity, not a timer: demand
 * reads now, settled turns read after a quiet period, and health checks read only stale, failed or
 * reset limits. Every read keeps five minutes from the previous attempt.
 */
import type { ServerProvider, ServerProviderUsageLimits } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Random from "effect/Random";

export type AntigravityQuotaTrigger = "demand" | "background";

const MIN_INTERVAL = Duration.toNanosUnsafe(Duration.minutes(5));
// Turns arrive in bursts; one read after the burst reflects all of them.
const TURN_QUIET_PERIOD = Duration.seconds(90);
// Instances share health-check ticks and server startup; spread their reads apart.
const BACKGROUND_SPREAD_MAX = Duration.seconds(45);
const FALLBACK_MIN_MS = Duration.toMillis(Duration.minutes(30));
const FALLBACK_MAX_MS = Duration.toMillis(Duration.minutes(60));
const FAILED_RETRY_MS = Duration.toMillis(Duration.minutes(15));

const PublishingUsage = Context.Reference<boolean>("t3/provider/AntigravityPublishingUsage", {
  defaultValue: () => false,
});

/** Set around a status refresh the user or a usage-limit failure asked for. */
export const AntigravityQuotaDemand = Context.Reference<boolean>(
  "t3/provider/AntigravityQuotaDemand",
  { defaultValue: () => false },
);

const windowResetSinceCheck = (usage: ServerProviderUsageLimits, now: number) => {
  const checkedAt = Date.parse(usage.checkedAt);
  return usage.windows.some((window) => {
    if (window.resetsAt === undefined || window.usedPercent <= 0) return false;
    const resetsAt = Date.parse(window.resetsAt);
    return resetsAt <= now && checkedAt < resetsAt;
  });
};

export const makeAntigravityQuotaRefresh = Effect.fn("makeAntigravityQuotaRefresh")(function* (
  probe: Effect.Effect<ServerProviderUsageLimits> | undefined,
  apply: (limits: ServerProviderUsageLimits) => Effect.Effect<void>,
  published: Effect.Effect<ServerProviderUsageLimits | undefined>,
) {
  const active = yield* FiberHandle.make<void, never>();
  const pending = yield* FiberHandle.make<unknown, never>();
  const republish = yield* Deferred.make<Effect.Effect<ServerProvider>>();
  const scope = yield* Effect.scope;
  const publish = Deferred.await(republish).pipe(
    Effect.flatten,
    Effect.provideService(PublishingUsage, true),
  );
  let lastAttempt: bigint | undefined;
  // Wall-clock time the next background read is due; undefined derives it from published limits.
  let nextDueAt: number | undefined;
  let settledSinceRead = false;

  const throttledFor = Effect.gen(function* () {
    if (lastAttempt === undefined) return 0n;
    const remaining = MIN_INTERVAL - ((yield* Clock.monotonicTimeNanos) - lastAttempt);
    return remaining > 0n ? remaining : 0n;
  });
  const fallbackDelay = Random.nextBetween(FALLBACK_MIN_MS, FALLBACK_MAX_MS);

  const read = Effect.gen(function* () {
    if (!probe) return;
    // Record failed and cancelled attempts too. Every trigger shares this instance's slot.
    lastAttempt = yield* Clock.monotonicTimeNanos;
    settledSinceRead = false;
    const limits = yield* probe;
    yield* apply(limits);
    const now = yield* Clock.currentTimeMillis;
    nextDueAt = now + (limits.unavailable ? FAILED_RETRY_MS : yield* fallbackDelay);
    yield* publish.pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope));
  });
  // Store the fiber before it starts so an account change can cancel it.
  const startRead = FiberHandle.run(active, read, { onlyIfMissing: true, startImmediately: false });

  const backgroundDue = Effect.gen(function* () {
    const usage = yield* published;
    const now = yield* Clock.currentTimeMillis;
    if (usage === undefined) return true;
    if (nextDueAt === undefined) {
      const age = usage.unavailable ? FAILED_RETRY_MS : yield* fallbackDelay;
      nextDueAt = Date.parse(usage.checkedAt) + age;
    }
    return now >= nextDueAt || (!usage.unavailable && windowResetSinceCheck(usage, now));
  });

  const afterTurn = Effect.gen(function* () {
    yield* Effect.sleep(TURN_QUIET_PERIOD);
    while (true) {
      yield* FiberHandle.awaitEmpty(active);
      const wait = yield* throttledFor;
      if (wait === 0n) break;
      yield* Effect.sleep(Duration.nanos(wait));
    }
    // A read that started after this turn settled already covers it.
    if (settledSinceRead) yield* startRead;
  });

  const reset = Effect.gen(function* () {
    yield* FiberHandle.clear(pending);
    yield* FiberHandle.clear(active);
    lastAttempt = undefined;
    nextDueAt = undefined;
    settledSinceRead = false;
  });

  return {
    request: Effect.fn("AntigravityQuotaRefresh.request")(function* (
      trigger: AntigravityQuotaTrigger,
    ) {
      if (!probe || (yield* PublishingUsage)) return;
      if (trigger === "demand") {
        if ((yield* throttledFor) === 0n) yield* startRead;
        return;
      }
      if (!(yield* backgroundDue)) return;
      const spread = yield* Random.nextBetween(0, Duration.toMillis(BACKGROUND_SPREAD_MAX));
      yield* FiberHandle.run(
        pending,
        Effect.sleep(Duration.millis(spread)).pipe(
          Effect.andThen(throttledFor),
          Effect.flatMap((wait) => (wait === 0n ? startRead : Effect.void)),
        ),
        { onlyIfMissing: true },
      );
    }),
    turnSettled: Effect.suspend(() => {
      if (!probe) return Effect.void;
      settledSinceRead = true;
      // Replacing the timer restarts the quiet period for every turn in a burst.
      return FiberHandle.run(pending, afterTurn).pipe(Effect.asVoid);
    }),
    /** Account changed: drop reads in flight and let the new account read without waiting. */
    reset,
    publish,
    setPublisher: (effect: Effect.Effect<ServerProvider>) => Deferred.succeed(republish, effect),
  };
});
