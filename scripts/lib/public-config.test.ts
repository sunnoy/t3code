// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise root env file precedence directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { resolveConfig } from "vite-plus";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { loadRepoEnv } from "./public-config.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("loadRepoEnv", () => {
  it("omits Connect and telemetry inputs while retaining the normal build environment precedence", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "FORK_CONFIG=root\nT3CODE_CLERK_PUBLISHABLE_KEY=pk_root\nT3CODE_RELAY_URL=https://root.example.test\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.local"),
      "FORK_CONFIG=local\nEXPO_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_local\n",
    );

    expect(loadRepoEnv({ baseEnv: {}, repoRoot })).toEqual({ FORK_CONFIG: "local" });
    expect(
      loadRepoEnv({
        baseEnv: {
          FORK_CONFIG: "ci",
          VITE_CLERK_JWT_TEMPLATE: "template_ci",
          T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_ci",
          VITE_T3CODE_RELAY_URL: "https://ci.example.test",
          T3CODE_MOBILE_OTLP_TRACES_URL: "https://collector.example.test",
          EXPO_PUBLIC_OTLP_TRACES_TOKEN: "mobile-test",
          T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET: "relay-test",
          VITE_RELAY_OTLP_TRACES_TOKEN: "web-test",
        },
        repoRoot,
      }),
    ).toEqual({ FORK_CONFIG: "ci" });
  });
});

it("keeps telemetry variables out of Vite's production environment map", async () => {
  const webRoot = NodePath.resolve(import.meta.dirname, "../../apps/web");
  const envDir = makeTemporaryDirectory();
  NodeFS.writeFileSync(
    NodePath.join(envDir, ".env.production"),
    "VITE_RELAY_OTLP_TRACES_URL=https://file-collector.example.test\n",
  );
  vi.stubEnv("VITE_RELAY_OTLP_TRACES_TOKEN", "synthetic-trace-token");
  const config = await resolveConfig(
    {
      root: webRoot,
      configFile: NodePath.join(webRoot, "vite.config.ts"),
      envDir,
      logLevel: "silent",
    },
    "build",
    "production",
    "production",
  );
  expect(config.env).not.toHaveProperty("VITE_RELAY_OTLP_TRACES_URL");
  expect(config.env).not.toHaveProperty("VITE_RELAY_OTLP_TRACES_TOKEN");
  expect(config.define).toHaveProperty(["import.meta.env.VITE_DEV_SERVER_URL"]);
});

function makeTemporaryDirectory() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-public-config-"));
  temporaryDirectories.push(directory);
  return directory;
}
