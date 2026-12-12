/**
 * Unified Memory / Rules configuration and per-instance resolution for Tools Hub.
 * Separated from `toolsHub.ts` to keep each module well below the 500-line ceiling.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous memory lookup runs inside non-Effect launch builders.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous memory lookup runs inside non-Effect launch builders.
import * as NodePath from "node:path";

export interface ToolsHubMemoryInstanceOverride {
  readonly disabled?: boolean;
  readonly extraRule?: string;
}

export interface ToolsHubMemoryConfig {
  readonly enabled: boolean;
  /** Optional markdown file paths concatenated in order before `inlineRule`. */
  readonly files: ReadonlyArray<string>;
  /** Unified rule markdown edited directly in `/tools-hub`. */
  readonly inlineRule: string;
  readonly instanceOverrides: Readonly<Record<string, ToolsHubMemoryInstanceOverride>>;
}

export const EMPTY_TOOLS_HUB_MEMORY: ToolsHubMemoryConfig = {
  enabled: false,
  files: [],
  inlineRule: "",
  instanceOverrides: {},
};

function expandTilde(input: string): string {
  const trimmed = input.trim();
  if (trimmed === "~") return NodeOS.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return NodePath.join(NodeOS.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function normalizeToolsHubMemory(raw: unknown): ToolsHubMemoryConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return EMPTY_TOOLS_HUB_MEMORY;
  }
  const obj = raw as Record<string, unknown>;
  const enabled = obj.enabled === true;
  const seenFiles = new Set<string>();
  const files: string[] = [];
  if (Array.isArray(obj.files)) {
    for (const item of obj.files) {
      if (typeof item !== "string") continue;
      const expanded = expandTilde(item);
      if (!expanded) continue;
      const resolved = NodePath.resolve(expanded);
      if (seenFiles.has(resolved)) continue;
      seenFiles.add(resolved);
      files.push(resolved);
    }
  }
  const inlineRule =
    typeof obj.inlineRule === "string" ? obj.inlineRule.replace(/\r\n/g, "\n") : "";
  const instanceOverrides: Record<string, ToolsHubMemoryInstanceOverride> = {};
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
      const disabled = rec.disabled === true;
      const extraRule =
        typeof rec.extraRule === "string" ? rec.extraRule.replace(/\r\n/g, "\n").trim() : "";
      if (!disabled && extraRule.length === 0) continue;
      instanceOverrides[instanceId] = {
        ...(disabled ? { disabled: true } : {}),
        ...(extraRule.length > 0 ? { extraRule } : {}),
      };
    }
  }
  return { enabled, files, inlineRule, instanceOverrides };
}

export function resolveMemoryRuleTextSync(
  memory: ToolsHubMemoryConfig,
  instanceId: string,
): { readonly active: boolean; readonly text: string } {
  if (!memory.enabled) return { active: false, text: "" };
  const override = memory.instanceOverrides[instanceId];
  if (override?.disabled) return { active: true, text: "" };
  const parts: string[] = [];
  for (const filePath of memory.files) {
    try {
      const content = NodeFS.readFileSync(filePath, "utf8").trim();
      if (content.length > 0) parts.push(content);
    } catch {
      // Ignore unreadable or missing rule file so one typo never breaks session start.
    }
  }
  const inline = memory.inlineRule.trim();
  if (inline.length > 0) parts.push(inline);
  const extra = override?.extraRule?.trim() ?? "";
  if (extra.length > 0) parts.push(extra);
  return { active: true, text: parts.join("\n\n") };
}

export function removeAntigravityLegacyMemoryLinksSync(profileDir: string): void {
  for (const name of ["GEMINI.md", "AGENTS.md"]) {
    const target = NodePath.join(profileDir, name);
    try {
      const info = NodeFS.lstatSync(target);
      if (info.isSymbolicLink()) {
        NodeFS.unlinkSync(target);
      }
    } catch {
      // absent
    }
  }
}
