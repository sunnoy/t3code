import {
  TelemetryLockedError,
  type ServerSetTelemetryTierInput,
  type ServerTelemetryStatus,
} from "@t3tools/contracts/server";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import { resolveTelemetryStatus } from "@t3tools/shared/otelEnvironment";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

export interface AnalyticsErrorReport {
  readonly runtime: "server" | "web" | "desktop";
  readonly source: string;
  readonly errorTag: string;
  readonly appFrames?: ReadonlyArray<string> | undefined;
  readonly provider?: string | undefined;
  readonly rawModel?: string | undefined;
}

export class AnalyticsService extends Context.Service<
  AnalyticsService,
  {
    readonly status: Effect.Effect<ServerTelemetryStatus>;
    readonly statusChanges: Stream.Stream<ServerTelemetryStatus>;

    readonly record: (
      event: string,
      properties?: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<boolean>;

    readonly recordError: (report: AnalyticsErrorReport) => Effect.Effect<boolean>;

    readonly setTier: (
      input: ServerSetTelemetryTierInput,
    ) => Effect.Effect<ServerTelemetryStatus, TelemetryLockedError | ServerSettingsError>;

    readonly flush: Effect.Effect<void>;
  }
>()("t3/telemetry/AnalyticsService") {}

// The fork keeps the service contract but never starts an analytics queue or sender.
const status = resolveTelemetryStatus({ env: {} });
export const layer = Layer.succeed(
  AnalyticsService,
  AnalyticsService.of({
    status: Effect.succeed(status),
    statusChanges: Stream.make(status),
    recordError: Effect.fn("AnalyticsService.recordError")(() => Effect.succeed(false)),
    setTier: Effect.fn("AnalyticsService.setTier")(() =>
      Effect.fail(
        new TelemetryLockedError({
          effectiveTier: "off",
          lockedBy: "environment",
          lockDetail: "Disabled in this build",
        }),
      ),
    ),
    record: Effect.fn("AnalyticsService.record")(() => Effect.succeed(false)),
    flush: Effect.void,
  }),
);
