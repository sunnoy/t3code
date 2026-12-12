/**
 * Fork-only zero-symlink Skills & MCP instance hub.
 *
 * Stored in `<stateDir>/skills-hub.json` so native `settings.json` stays untouched
 * and official desktop clients never face schema conflicts or lost fields.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous hub lookup runs inside non-Effect launch builders across providers.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous hub lookup runs inside non-Effect launch builders across providers.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous hub lookup runs inside non-Effect launch builders across providers.
import * as NodePath from "node:path";

import {
  EMPTY_TOOLS_HUB_MEMORY,
  normalizeToolsHubMemory,
  removeAntigravityLegacyMemoryLinksSync,
  resolveMemoryRuleTextSync,
  type ToolsHubMemoryConfig,
} from "./toolsHubMemory.ts";

const TOOLS_HUB_FILENAME = "skills-hub.json";

export interface ToolsHubSource {
  readonly id: string;
  readonly path: string;
}

export interface ToolsHubInstanceOverride {
  readonly enableSkills?: ReadonlyArray<string>;
  readonly disableSkills?: ReadonlyArray<string>;
  readonly disableMcpServers?: ReadonlyArray<string>;
}

export interface ToolsHubConfig {
  readonly version: 1;
  readonly sources: ReadonlyArray<ToolsHubSource>;
  readonly enabledSkills: ReadonlyArray<string>;
  readonly instanceOverrides: Readonly<Record<string, ToolsHubInstanceOverride>>;
  readonly memory?: ToolsHubMemoryConfig;
}

export interface ScannedToolsHubSkill {
  readonly name: string;
  readonly sourceId: string;
  readonly sourcePath: string;
  readonly dirPath: string;
  readonly skillMdPath: string;
  readonly description?: string;
  readonly approxTokens: number;
}

export interface ResolvedInstanceToolsHub {
  readonly active: boolean;
  readonly config: ToolsHubConfig;
  readonly sourcePaths: ReadonlyArray<string>;
  readonly allSkills: ReadonlyArray<ScannedToolsHubSkill>;
  readonly enabledSkills: ReadonlyArray<ScannedToolsHubSkill>;
  readonly disabledSkills: ReadonlyArray<ScannedToolsHubSkill>;
  readonly disabledMcpServers: ReadonlyArray<string>;
  readonly fingerprint: string;
}

const EMPTY_TOOLS_HUB_CONFIG: ToolsHubConfig = {
  version: 1,
  sources: [],
  enabledSkills: [],
  instanceOverrides: {},
  memory: EMPTY_TOOLS_HUB_MEMORY,
};

function toolsHubConfigPath(stateDir: string): string {
  return NodePath.join(stateDir, TOOLS_HUB_FILENAME);
}

function expandTildePath(input: string): string {
  const trimmed = input.trim();
  if (trimmed === "~") return NodeOS.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return NodePath.join(NodeOS.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function uniqueStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function normalizeToolsHubConfig(raw: unknown): ToolsHubConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return EMPTY_TOOLS_HUB_CONFIG;
  }
  const obj = raw as Record<string, unknown>;
  const sources: ToolsHubSource[] = [];
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  if (Array.isArray(obj.sources)) {
    for (const item of obj.sources) {
      if (typeof item !== "object" || item === null) continue;
      const rec = item as Record<string, unknown>;
      const rawPath = typeof rec.path === "string" ? expandTildePath(rec.path) : "";
      if (!rawPath) continue;
      const resolvedPath = NodePath.resolve(rawPath);
      if (seenPaths.has(resolvedPath)) continue;
      seenPaths.add(resolvedPath);
      const baseId =
        typeof rec.id === "string" && rec.id.trim().length > 0
          ? rec.id.trim()
          : NodePath.basename(resolvedPath) || "source";
      let id = baseId;
      let suffix = 2;
      while (seenIds.has(id)) {
        id = `${baseId}-${suffix++}`;
      }
      seenIds.add(id);
      sources.push({ id, path: resolvedPath });
    }
  }
  const enabledSkills = uniqueStrings(obj.enabledSkills).sort((a, b) => a.localeCompare(b));
  const instanceOverrides: Record<string, ToolsHubInstanceOverride> = {};
  if (
    typeof obj.instanceOverrides === "object" &&
    obj.instanceOverrides !== null &&
    !Array.isArray(obj.instanceOverrides)
  ) {
    for (const [instanceId, entry] of Object.entries(
      obj.instanceOverrides as Record<string, unknown>,
    )) {
      if (!instanceId.trim() || typeof entry !== "object" || entry === null) continue;
      const rec = entry as Record<string, unknown>;
      const enableSkills = uniqueStrings(rec.enableSkills).sort((a, b) => a.localeCompare(b));
      const disableSkills = uniqueStrings(rec.disableSkills).sort((a, b) => a.localeCompare(b));
      const disableMcpServers = uniqueStrings(rec.disableMcpServers).sort((a, b) =>
        a.localeCompare(b),
      );
      if (
        enableSkills.length === 0 &&
        disableSkills.length === 0 &&
        disableMcpServers.length === 0
      ) {
        continue;
      }
      instanceOverrides[instanceId] = {
        ...(enableSkills.length > 0 ? { enableSkills } : {}),
        ...(disableSkills.length > 0 ? { disableSkills } : {}),
        ...(disableMcpServers.length > 0 ? { disableMcpServers } : {}),
      };
    }
  }
  const memory = normalizeToolsHubMemory(obj.memory);
  return { version: 1, sources, enabledSkills, instanceOverrides, memory };
}

interface ConfigCacheEntry {
  readonly mtimeMs: number;
  readonly config: ToolsHubConfig;
}

const configCache = new Map<string, ConfigCacheEntry>();

export function readToolsHubConfigSync(stateDir: string): ToolsHubConfig {
  const filePath = toolsHubConfigPath(stateDir);
  try {
    const stat = NodeFS.statSync(filePath);
    const cached = configCache.get(filePath);
    if (cached !== undefined && cached.mtimeMs === stat.mtimeMs) {
      return cached.config;
    }
    const text = NodeFS.readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(text);
    const config = normalizeToolsHubConfig(parsed);
    configCache.set(filePath, { mtimeMs: stat.mtimeMs, config });
    return config;
  } catch {
    configCache.delete(filePath);
    return EMPTY_TOOLS_HUB_CONFIG;
  }
}

export function writeToolsHubConfigSync(stateDir: string, input: ToolsHubConfig): ToolsHubConfig {
  const config = normalizeToolsHubConfig(input);
  const filePath = toolsHubConfigPath(stateDir);
  NodeFS.mkdirSync(stateDir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
  const payload = `${JSON.stringify(config, null, 2)}\n`;
  try {
    NodeFS.writeFileSync(tmpPath, payload, "utf8");
    NodeFS.renameSync(tmpPath, filePath);
  } finally {
    try {
      NodeFS.unlinkSync(tmpPath);
    } catch {
      // already renamed
    }
  }
  try {
    const stat = NodeFS.statSync(filePath);
    configCache.set(filePath, { mtimeMs: stat.mtimeMs, config });
  } catch {
    configCache.delete(filePath);
  }
  return config;
}

function parseFrontmatterMetadata(contents: string): {
  readonly description?: string;
  readonly frontmatterBytes: number;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(contents);
  if (!match) {
    return { frontmatterBytes: Math.min(contents.length, 256) };
  }
  const block = match[1] ?? "";
  let description: string | undefined;
  const lines = block.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const m = /^description:\s*(.*)$/.exec(line);
    if (!m) continue;
    const rawVal = (m[1] ?? "").trim();
    if (rawVal === "|" || rawVal === ">" || rawVal === "|-" || rawVal === ">-") {
      const collected: string[] = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextLine = lines[j] ?? "";
        if (/^\s+/.test(nextLine)) {
          collected.push(nextLine.trim());
        } else if (nextLine.trim().length === 0) {
          collected.push("");
        } else {
          break;
        }
      }
      description = collected.join(" ").trim();
    } else {
      description = rawVal.replace(/^['"]|['"]$/g, "").trim();
    }
    break;
  }
  return {
    ...(description ? { description } : {}),
    frontmatterBytes: Buffer.byteLength(match[0], "utf8"),
  };
}

export function scanToolsHubSourcesSync(
  sources: ReadonlyArray<ToolsHubSource>,
): ReadonlyArray<ScannedToolsHubSkill> {
  const byName = new Map<string, ScannedToolsHubSkill>();
  for (const source of sources) {
    let entries: string[];
    try {
      entries = NodeFS.readdirSync(source.path).sort((a, b) => a.localeCompare(b));
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry || entry.startsWith(".")) continue;
      const dirPath = NodePath.join(source.path, entry);
      const skillMdPath = NodePath.join(dirPath, "SKILL.md");
      let stat: NodeFS.Stats;
      try {
        // Follows symlinks; skips dangling links cleanly.
        stat = NodeFS.statSync(skillMdPath);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      if (byName.has(entry)) continue;
      let description: string | undefined;
      let approxTokens = 40;
      try {
        const fd = NodeFS.openSync(skillMdPath, "r");
        try {
          const buf = Buffer.alloc(4096);
          const bytesRead = NodeFS.readSync(fd, buf, 0, buf.length, 0);
          const head = buf.toString("utf8", 0, bytesRead);
          const meta = parseFrontmatterMetadata(head);
          description = meta.description;
          const descBytes = description ? Buffer.byteLength(description, "utf8") : 0;
          approxTokens = Math.max(20, Math.ceil((entry.length + descBytes + 48) / 3));
        } finally {
          NodeFS.closeSync(fd);
        }
      } catch {
        // fallback to default estimate
      }
      byName.set(entry, {
        name: entry,
        sourceId: source.id,
        sourcePath: source.path,
        dirPath,
        skillMdPath,
        ...(description ? { description } : {}),
        approxTokens,
      });
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function resolveInstanceToolsHubSync(
  stateDir: string,
  instanceId: string,
): ResolvedInstanceToolsHub {
  const config = readToolsHubConfigSync(stateDir);
  if (config.sources.length === 0) {
    return {
      active: false,
      config,
      sourcePaths: [],
      allSkills: [],
      enabledSkills: [],
      disabledSkills: [],
      disabledMcpServers: config.instanceOverrides[instanceId]?.disableMcpServers ?? [],
      fingerprint: "",
    };
  }
  const allSkills = scanToolsHubSourcesSync(config.sources);
  const override = config.instanceOverrides[instanceId];
  const baseEnabled = new Set(config.enabledSkills);
  const enableExtra = new Set(override?.enableSkills ?? []);
  const disableExtra = new Set(override?.disableSkills ?? []);
  const enabledSkills: ScannedToolsHubSkill[] = [];
  const disabledSkills: ScannedToolsHubSkill[] = [];
  for (const skill of allSkills) {
    const isEnabled =
      !disableExtra.has(skill.name) && (baseEnabled.has(skill.name) || enableExtra.has(skill.name));
    if (isEnabled) {
      enabledSkills.push(skill);
    } else {
      disabledSkills.push(skill);
    }
  }
  const disabledMcpServers = [...(override?.disableMcpServers ?? [])].sort((a, b) =>
    a.localeCompare(b),
  );
  const sourcePaths = config.sources.map((s) => s.path);
  const fingerprint = JSON.stringify({
    instanceId,
    enabled: enabledSkills.map((s) => s.dirPath),
    disabledMcpServers,
  });
  return {
    active: true,
    config,
    sourcePaths,
    allSkills,
    enabledSkills,
    disabledSkills,
    disabledMcpServers,
    fingerprint,
  };
}

export function buildAntigravitySkillsJsonPayload(resolved: ResolvedInstanceToolsHub): {
  readonly entries: ReadonlyArray<{
    readonly path: string;
    readonly include_only: ReadonlyArray<string>;
  }>;
} {
  const bySource = new Map<string, string[]>();
  for (const skill of resolved.enabledSkills) {
    const list = bySource.get(skill.sourcePath) ?? [];
    list.push(skill.name);
    bySource.set(skill.sourcePath, list);
  }
  const entries = resolved.sourcePaths.flatMap((sourcePath) => {
    const names = bySource.get(sourcePath);
    if (!names || names.length === 0) return [];
    return [{ path: sourcePath, include_only: names.sort((a, b) => a.localeCompare(b)) }];
  });
  return { entries };
}

export function antigravityProfileDirectoryForInstance(
  stateDir: string,
  instanceId: string,
): string {
  const hash = NodeCrypto.createHash("sha256").update(instanceId, "utf8").digest("hex");
  return NodePath.join(stateDir, "providers", "antigravity", hash);
}

export function resolveInstanceMemoryRuleSync(
  stateDir: string,
  instanceId: string,
): { readonly active: boolean; readonly text: string } {
  const config = readToolsHubConfigSync(stateDir);
  return resolveMemoryRuleTextSync(config.memory ?? EMPTY_TOOLS_HUB_MEMORY, instanceId);
}

/**
 * Materializes `<profile>/config/skills.json` for an Antigravity instance and removes
 * any legacy user-skills symlinks when ToolsHub is active so `agy` reads only the allowlist.
 */
export function syncAntigravityInstanceSkillsSync(stateDir: string, instanceId: string): boolean {
  const resolved = resolveInstanceToolsHubSync(stateDir, instanceId);
  const profileDir = antigravityProfileDirectoryForInstance(stateDir, instanceId);
  if (resolved.config.memory?.enabled) {
    removeAntigravityLegacyMemoryLinksSync(profileDir);
  }
  if (!resolved.active) return false;
  const configDir = NodePath.join(profileDir, "config");
  NodeFS.mkdirSync(configDir, { recursive: true });
  for (const legacyLink of [
    NodePath.join(configDir, "skills"),
    NodePath.join(profileDir, "antigravity-cli", "skills"),
  ]) {
    try {
      const info = NodeFS.lstatSync(legacyLink);
      if (info.isSymbolicLink()) {
        NodeFS.unlinkSync(legacyLink);
      }
    } catch {
      // absent
    }
  }
  const skillsJsonPath = NodePath.join(configDir, "skills.json");
  // Replace a legacy symlink with a real file owned by T3.
  try {
    const info = NodeFS.lstatSync(skillsJsonPath);
    if (info.isSymbolicLink()) {
      NodeFS.unlinkSync(skillsJsonPath);
    }
  } catch {
    // absent
  }
  const payload = `${JSON.stringify(buildAntigravitySkillsJsonPayload(resolved), null, 2)}\n`;
  const tmpPath = `${skillsJsonPath}.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    NodeFS.writeFileSync(tmpPath, payload, "utf8");
    NodeFS.renameSync(tmpPath, skillsJsonPath);
  } finally {
    try {
      NodeFS.unlinkSync(tmpPath);
    } catch {
      // already renamed
    }
  }
  return true;
}
