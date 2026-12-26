import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { TelemetryLive } from "alchemy/Telemetry/Layer";
import { buildEventTelemetry, configuredDestinations } from "alchemy/TelemetryRuntime";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { vi } from "vite-plus/test";

import { RELAY_WORKER_OBSERVABILITY } from "./deploymentConfig.ts";

it.effect("keeps Alchemy CLI and Worker exporters off with telemetry configuration", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-alchemy-telemetry-" });
    vi.stubEnv("ALCHEMY_HOME", profile);
    vi.stubEnv("ALCHEMY_TELEMETRY_DISABLED", "");
    vi.stubEnv("DO_NOT_TRACK", "");
    vi.stubEnv("NO_TRACK", "");
    const fetchFn = vi.fn<typeof fetch>();
    const initializeExporter = vi.fn();
    const exporterLayer = Layer.effectDiscard(Effect.sync(initializeExporter));
    try {
      yield* Effect.gen(function* () {
        expect(yield* configuredDestinations).toEqual([]);
        const probe = Effect.void.pipe(Effect.withSpan("fixture"));
        const event = yield* buildEventTelemetry(
          yield* Effect.context(),
          yield* Effect.scope,
          exporterLayer,
          exporterLayer,
        );
        yield* probe.pipe(Effect.provideContext(event));
        const cli = yield* Layer.build(TelemetryLive);
        yield* probe.pipe(Effect.provideContext(cli));
      }).pipe(
        Effect.scoped,
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({
              OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example.test",
              ALCHEMY_OTEL_EXPORTERS: '[{"traces":{"url":"https://binding.example.test"}}]',
            }),
          ),
        ),
        Effect.provideService(FetchHttpClient.Fetch, fetchFn),
      );
      expect(yield* fs.exists(path.join(profile, "id"))).toBe(false);
      expect(initializeExporter).not.toHaveBeenCalled();
      expect(fetchFn).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("does not wire the database metrics sampler into the worker or deploy job", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worker = yield* fs.readFileString(path.join(import.meta.dirname, "worker.ts"));
    const deploy = yield* fs.readFileString(
      path.join(import.meta.dirname, "../../../.github/workflows/deploy-relay.yml"),
    );
    expect(RELAY_WORKER_OBSERVABILITY.enabled).toBe(false);
    expect(worker).not.toMatch(/DatabaseHealth|databaseHealth|analyticsToken|PLANETSCALE_METRICS/);
    expect(deploy).not.toMatch(/PLANETSCALE_METRICS|AXIOM_(TOKEN|ORG_ID)/);
    const stack = yield* fs.readFileString(path.join(import.meta.dirname, "../alchemy.run.ts"));
    expect(stack).not.toMatch(/AnnotateDeploy|Axiom|TracingToken|TracingUrl/);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("release jobs never fetch, transfer, or inject relay telemetry config", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const file of [
      "release.yml",
      "release-desktop.yml",
      "desktop-macos-preview.yml",
      "desktop-macos-preview-publish.yml",
      "mobile-nitro-cd.yml",
    ]) {
      const workflow = yield* fs.readFileString(
        path.join(import.meta.dirname, "../../../.github/workflows", file),
      );
      expect(workflow, file).not.toMatch(
        /production relay tracing config|relay-client-tracing|(?:T3CODE_(?:MOBILE|RELAY_CLIENT)_OTLP|EXPO_PUBLIC_OTLP|VITE_RELAY_OTLP)_TRACES_|T3CODE_TELEMETRY_CHANNEL/,
      );
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);
