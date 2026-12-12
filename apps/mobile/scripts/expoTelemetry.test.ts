import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { expect, it, vi } from "vite-plus/test";

it("keeps Expo CLI telemetry off when the environment enables it", () => {
  vi.stubEnv("EXPO_NO_TELEMETRY", "0");
  vi.stubEnv("EXPO_OFFLINE", "0");
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  try {
    const resolveFromExpo = NodeModule.createRequire(import.meta.resolve("expo/package.json"));
    const cliRoot = NodePath.dirname(resolveFromExpo.resolve("@expo/cli/package.json"));
    const telemetry: {
      getTelemetry: () => unknown;
      record: (event: object) => unknown;
      recordCommand: (command: string) => unknown;
    } = resolveFromExpo(NodePath.join(cliRoot, "build/src/utils/telemetry/index.js"));

    const exitListeners = process.listenerCount("beforeExit");
    expect(telemetry.getTelemetry()).toBeNull();
    expect(telemetry.record({ event: "fixture" })).toBeUndefined();
    expect(telemetry.recordCommand("export")).toBeUndefined();
    expect(process.listenerCount("beforeExit")).toBe(exitListeners);
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
