import { createClerkClient } from "@clerk/backend";
import * as Redacted from "effect/Redacted";

import type { RelayConfiguration } from "../Config.ts";

export function createRelayClerkClient(config: RelayConfiguration["Service"]) {
  return createClerkClient({
    secretKey: Redacted.value(config.clerkSecretKey),
    publishableKey: config.clerkPublishableKey,
    telemetry: { disabled: true },
  });
}
