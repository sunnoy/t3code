import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { TelemetryTier } from "@t3tools/contracts/settings";
import * as RelayTracing from "@t3tools/shared/relayTracing";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export const allowedFor = (
  _env: Readonly<Record<string, string | undefined>>,
  _policy: ManagedPolicySummary | undefined,
  _configuredTier?: TelemetryTier,
) => false;

export const relayLayer = <E, R>(
  _resource: Omit<RelayTracing.RelayClientTracingResource, "serviceInstanceId">,
  _savedTier: (set: (tier: TelemetryTier) => void) => Effect.Effect<void, E, R>,
  _config?: RelayTracing.RelayClientTracingConfig | null,
) => Layer.empty;

export const layerHeadlessRelayClient = Layer.empty;
