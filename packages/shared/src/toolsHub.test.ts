// oxlint-disable-next-line effecttsgo/node-builtin-import -- Direct filesystem setup for synchronous toolsHub tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Direct path join for synchronous toolsHub tests.
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  antigravityProfileDirectoryForInstance,
  buildAntigravitySkillsJsonPayload,
  readToolsHubConfigSync,
  resolveInstanceMemoryRuleSync,
  resolveInstanceToolsHubSync,
  scanToolsHubSourcesSync,
  syncAntigravityInstanceSkillsSync,
  writeToolsHubConfigSync,
} from "./toolsHub.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("toolsHub", () => {
  it("scans skill sources, ignores dangling symlinks, and resolves per-instance overrides", () => {
    const root = makeTempDir("t3-tools-hub-");
    const srcA = NodePath.join(root, "src-a");
    const srcB = NodePath.join(root, "src-b");
    const stateDir = NodePath.join(root, "state");

    NodeFS.mkdirSync(NodePath.join(srcA, "alpha"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(srcA, "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Alpha skill\n---\nBody\n",
    );
    NodeFS.mkdirSync(NodePath.join(srcA, "beta"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(srcA, "beta", "SKILL.md"),
      "---\nname: beta\ndescription: Beta skill\n---\nBody\n",
    );
    NodeFS.symlinkSync(NodePath.join(root, "missing-target"), NodePath.join(srcA, "broken-link"));

    NodeFS.mkdirSync(NodePath.join(srcB, "gamma"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(srcB, "gamma", "SKILL.md"),
      "---\nname: gamma\ndescription: Gamma skill\n---\nBody\n",
    );

    const scanned = scanToolsHubSourcesSync([
      { id: "a", path: srcA },
      { id: "b", path: srcB },
    ]);
    expect(scanned.map((s) => s.name)).toEqual(["alpha", "beta", "gamma"]);
    expect(scanned[0]?.description).toBe("Alpha skill");

    writeToolsHubConfigSync(stateDir, {
      version: 1,
      sources: [
        { id: "a", path: srcA },
        { id: "b", path: srcB },
      ],
      enabledSkills: ["alpha", "gamma"],
      instanceOverrides: {
        pi: {
          enableSkills: ["beta"],
          disableSkills: ["gamma"],
          disableMcpServers: ["zzj"],
        },
      },
    });

    expect(readToolsHubConfigSync(stateDir).enabledSkills).toEqual(["alpha", "gamma"]);

    const codexResolved = resolveInstanceToolsHubSync(stateDir, "codex");
    expect(codexResolved.active).toBe(true);
    expect(codexResolved.enabledSkills.map((s) => s.name)).toEqual(["alpha", "gamma"]);
    expect(codexResolved.disabledSkills.map((s) => s.name)).toEqual(["beta"]);
    expect(codexResolved.disabledMcpServers).toEqual([]);

    const piResolved = resolveInstanceToolsHubSync(stateDir, "pi");
    expect(piResolved.enabledSkills.map((s) => s.name)).toEqual(["alpha", "beta"]);
    expect(piResolved.disabledSkills.map((s) => s.name)).toEqual(["gamma"]);
    expect(piResolved.disabledMcpServers).toEqual(["zzj"]);

    const agyPayload = buildAntigravitySkillsJsonPayload(codexResolved);
    expect(agyPayload).toEqual({
      entries: [
        { path: srcA, include_only: ["alpha"] },
        { path: srcB, include_only: ["gamma"] },
      ],
    });
  });

  it("writes Antigravity config/skills.json and removes legacy skills symlink", () => {
    const root = makeTempDir("t3-tools-hub-agy-");
    const src = NodePath.join(root, "skills");
    const stateDir = NodePath.join(root, "state");
    NodeFS.mkdirSync(NodePath.join(src, "alpha"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(src, "alpha", "SKILL.md"), "---\nname: alpha\n---\n");

    writeToolsHubConfigSync(stateDir, {
      version: 1,
      sources: [{ id: "my", path: src }],
      enabledSkills: ["alpha"],
      instanceOverrides: {},
    });

    const profileDir = antigravityProfileDirectoryForInstance(stateDir, "antigravity");
    NodeFS.mkdirSync(NodePath.join(profileDir, "config"), { recursive: true });
    const legacyLink = NodePath.join(profileDir, "config", "skills");
    NodeFS.symlinkSync(src, legacyLink);

    expect(syncAntigravityInstanceSkillsSync(stateDir, "antigravity")).toBe(true);
    expect(NodeFS.existsSync(legacyLink)).toBe(false);
    const written = JSON.parse(
      NodeFS.readFileSync(NodePath.join(profileDir, "config", "skills.json"), "utf8"),
    );
    expect(written).toEqual({
      entries: [{ path: src, include_only: ["alpha"] }],
    });
  });

  it("resolves unified memory rules from files, inline text, and per-instance overrides", () => {
    const root = makeTempDir("t3-tools-hub-mem-");
    const stateDir = NodePath.join(root, "state");
    const ruleFile = NodePath.join(root, "USER.md");
    NodeFS.writeFileSync(ruleFile, "Global rule from file.");

    writeToolsHubConfigSync(stateDir, {
      version: 1,
      sources: [],
      enabledSkills: [],
      instanceOverrides: {},
      memory: {
        enabled: true,
        files: [ruleFile],
        inlineRule: "Inline global rule.",
        instanceOverrides: {
          claudeAgent: { extraRule: "Claude extra." },
          pi: { disabled: true },
        },
      },
    });

    expect(resolveInstanceMemoryRuleSync(stateDir, "codex")).toEqual({
      active: true,
      text: "Global rule from file.\n\nInline global rule.",
    });
    expect(resolveInstanceMemoryRuleSync(stateDir, "claudeAgent")).toEqual({
      active: true,
      text: "Global rule from file.\n\nInline global rule.\n\nClaude extra.",
    });
    expect(resolveInstanceMemoryRuleSync(stateDir, "pi")).toEqual({
      active: true,
      text: "",
    });
  });
});
