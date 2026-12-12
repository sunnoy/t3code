// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolve Astro's private dependency from the installed Astro package.
import { createRequire } from "node:module";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Dynamic ESM imports on Windows need file URLs.
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vite-plus/test";

it("does not collect or send Astro telemetry with a saved opt-in", async () => {
  const resolve = createRequire(import.meta.resolve("astro/package.json"));
  const { AstroTelemetry } = (await import(
    pathToFileURL(resolve.resolve("@astrojs/telemetry")).href
  )) as {
    AstroTelemetry: new (options: { astroVersion: string; viteVersion: string }) => {
      env: Record<string, string>;
      config: { get: (key: string) => unknown };
      record: (event: { eventName: string; payload: object }) => Promise<void>;
    };
  };
  const telemetry = new AstroTelemetry({ astroVersion: "fixture", viteVersion: "fixture" });
  telemetry.env = {};
  using config = vi.spyOn(telemetry.config, "get").mockReturnValue(true);
  const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
  vi.stubGlobal("fetch", fetchMock);
  try {
    await telemetry.record({ eventName: "ASTRO_CLI_SESSION", payload: { command: "build" } });
    expect(config).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
