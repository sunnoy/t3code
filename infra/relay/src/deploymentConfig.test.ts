import { describe, expect, it } from "vite-plus/test";

import {
  managedEndpointHostname,
  isManagedEndpointHostname,
  relayOwnsManagedEndpointZone,
  RELAY_WORKER_OBSERVABILITY,
} from "./deploymentConfig.ts";

describe("relay Worker observability", () => {
  it("disables Cloudflare Workers observability", () => {
    expect(RELAY_WORKER_OBSERVABILITY).toEqual({ enabled: false });
  });
});

describe("relayOwnsManagedEndpointZone", () => {
  it("keeps the shared Cloudflare zone owned by production", () => {
    expect(relayOwnsManagedEndpointZone("prod")).toBe(true);
    expect(relayOwnsManagedEndpointZone("dev_julius")).toBe(false);
  });
});

describe("managed endpoint names", () => {
  it("rejects hostnames outside the relay zone", () => {
    expect(isManagedEndpointHostname("internal.example.net", "example.com")).toBe(false);
    expect(isManagedEndpointHostname("example.com.attacker.test", "example.com")).toBe(false);
    expect(isManagedEndpointHostname("dev-julius.example.com.", "example.com")).toBe(false);
  });
});
