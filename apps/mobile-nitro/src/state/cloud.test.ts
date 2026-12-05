import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  clerk: vi.fn(() => {
    throw new Error("unexpected native Clerk initialization");
  }),
  onAppStateChange: vi.fn(),
  register: vi.fn(),
  unregisterPushDevice: vi.fn(),
}));

vi.mock("app-t3clerk", () => ({ T3Clerk: mocks.clerk }));
vi.mock("../connection/runtime.ts", async () => {
  const { Atom } = await import("effect/reactivity");
  const { empty } = await import("effect/Layer");
  const runtime = Atom.runtime(empty);
  return { connectionAtomRuntime: runtime, relayAtomRuntime: runtime };
});
vi.mock("../platform/deviceSignals.ts", () => ({
  onAppStateChange: mocks.onAppStateChange,
}));
vi.mock("../features/notifications/pushRegistration.ts", () => ({
  setPushRegistrationSession: vi.fn(),
  unregisterPushDevice: mocks.unregisterPushDevice,
}));
vi.mock("./environments.ts", () => ({
  environmentCatalog: { register: mocks.register },
}));

import { CLERK_PUBLISHABLE_KEY, RELAY_URL } from "../cloud/config.ts";
import {
  cloudAccountAtom,
  cloudAccountLoadedAtom,
  connectRelayEnvironment,
  presentCloudAccount,
  signOutOfConnect,
  startCloudAccount,
} from "./cloud.ts";
import { appAtomRegistry } from "./registry.ts";

it("does not initialize Clerk, register a relay route or touch push state", async () => {
  await startCloudAccount();
  await presentCloudAccount({} as Parameters<typeof presentCloudAccount>[0]);
  await connectRelayEnvironment(EnvironmentId.make("fixture"), "Fixture");
  await signOutOfConnect();

  expect(CLERK_PUBLISHABLE_KEY).toBe("");
  expect(RELAY_URL).toBe("");
  expect(appAtomRegistry.get(cloudAccountLoadedAtom)).toBe(true);
  expect(appAtomRegistry.get(cloudAccountAtom)).toBeNull();
  expect(mocks.clerk).not.toHaveBeenCalled();
  expect(mocks.onAppStateChange).not.toHaveBeenCalled();
  expect(mocks.register).not.toHaveBeenCalled();
  expect(mocks.unregisterPushDevice).not.toHaveBeenCalled();
});
