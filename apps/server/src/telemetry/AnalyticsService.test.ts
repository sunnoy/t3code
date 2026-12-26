import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { vi } from "vite-plus/test";

import { AnalyticsService, layer } from "./AnalyticsService.ts";

it.effect("does not enable product analytics from the environment", () =>
  Effect.gen(function* () {
    const fetchFn = vi.fn<typeof fetch>();
    yield* Effect.gen(function* () {
      const analytics = yield* AnalyticsService;
      expect(yield* analytics.status).toMatchObject({
        effectiveTier: "off",
        configuredTier: "off",
        lockedBy: "environment",
      });
      expect(yield* Effect.flip(analytics.setTier({ tier: "full" }))).toMatchObject({
        _tag: "TelemetryLockedError",
        effectiveTier: "off",
      });
      expect(yield* analytics.record("server.boot.heartbeat")).toBe(false);
      expect(
        yield* analytics.recordError({
          runtime: "web",
          source: "router.error",
          errorTag: "Error",
        }),
      ).toBe(false);
      yield* TestClock.adjust("30 minutes");
      yield* analytics.flush;
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layer,
          FetchHttpClient.layer,
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({
              T3CODE_TELEMETRY_ENABLED: "true",
              T3CODE_TELEMETRY_TIER: "full",
              T3CODE_POSTHOG_HOST: "https://legacy-collector.example.test",
              T3CODE_TELEMETRY_HOST: "https://collector.example.test",
              T3CODE_TELEMETRY_KEY: "test-key",
            }),
          ),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, fetchFn),
    );
    expect(fetchFn).not.toHaveBeenCalled();
  }),
);
