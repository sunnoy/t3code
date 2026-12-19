import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ManagedLimits from "../policy/managedLimits.ts";
import * as CloudLink from "./CloudLink.ts";
import * as ConnectReachability from "./ConnectReachability.ts";

const refused = Effect.fn("CloudLink.refusedByBuild")(() =>
  Effect.fail(ManagedLimits.refuseConnect({ document: undefined, connectDisabled: true })),
);

export const layer = Layer.mergeAll(
  // An old link or pending enrollment must not start a request on a fork server.
  Layer.succeed(CloudLink.CloudLink, {
    linkProof: refused,
    applyRelayConfig: refused,
    linkState: Effect.fn("CloudLink.linkStateDisabled")(() =>
      Effect.succeed({
        linked: false,
        cloudUserId: null,
        relayUrl: null,
        relayIssuer: null,
        managedTunnelActive: false,
        publishAgentActivity: false,
        linkableHere: false,
      }),
    ),
    unlink: Effect.fn("CloudLink.unlinkDisabled")(() =>
      Effect.succeed({ ok: true as const, endpointRuntimeStatus: { status: "disabled" } }),
    ),
    updatePreferences: refused,
    updateLiveActivityPreference: refused,
    answerHealthRequest: refused,
    mintCredential: refused,
    reconcileDesiredLinkIfStillDesired: Effect.fn(
      "CloudLink.reconcileDesiredLinkIfStillDesiredDisabled",
    )(() => Effect.succeed(null)),
    linkFromHostRequest: refused,
    registerManagedTunnelRecovery: Effect.fn("CloudLink.registerManagedTunnelRecoveryDisabled")(
      () => Effect.succeed({ status: "not_linked" as const }),
    ),
    recoverManagedTunnel: Effect.fn("CloudLink.recoverManagedTunnelDisabled")(() =>
      Effect.succeed(false),
    ),
    startManagedTunnelIfOriginConfirmed: Effect.fn(
      "CloudLink.startManagedTunnelIfOriginConfirmedDisabled",
    )(() => Effect.succeed(false)),
    releaseManagedTunnelOnShutdown: Effect.fn("CloudLink.releaseManagedTunnelOnShutdownDisabled")(
      () => Effect.succeed(false),
    ),
  }),
  Layer.succeed(ConnectReachability.ConnectReachability, {
    check: Effect.map(DateTime.now, (now) => ({
      status: "unreachable" as const,
      checkedAt: DateTime.formatIso(now),
      cause: "not_linked" as const,
      reason: "T3 Connect is disabled in this build.",
      hint: null,
      fix: "Connect directly to this environment to use it from another device.",
    })),
    tunnelChanges: Stream.succeed(null),
    latest: Effect.fn("ConnectReachability.latestDisabled")(() => Effect.succeedNone),
  }),
);
