import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts/orchestrationV2";

interface PreviewToolAction {
  readonly id: string;
  readonly kind: "command" | "file" | "tool";
  readonly label: string;
  readonly detail?: string | undefined;
  readonly running: boolean;
}

interface LatestTurnPreview {
  readonly userText: string | null;
  readonly userAttachmentCount: number;
  readonly assistantText: string | null;
  readonly recentActions: ReadonlyArray<PreviewToolAction>;
  readonly changedFilesCount: number;
  readonly turnCount: number;
}

function stripWrapperTags(raw: string): string {
  return raw
    .replace(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/g, "")
    .replace(/<runtime_info>[\s\S]*?<\/runtime_info>/g, "")
    .replace(/<assistant_citations>[\s\S]*?<\/assistant_citations>/g, "")
    .replace(/<\/?(?:user_request|USER_REQUEST)>/g, "");
}

export function cleanPreviewText(raw: string, maxChars: number): string {
  // Only the head is shown, so keep long pastes and streamed replies out of the passes below.
  const cleaned = stripWrapperTags(raw)
    .slice(0, maxChars * 8)
    .replace(/```[^\n]*\n([\s\S]*?)```/g, (_match, inner: string) => {
      const line = inner
        .split("\n")
        .map((part) => part.trim())
        .find((part) => part.length > 0);
      return line ? ` ${line} ` : " ";
    })
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => (alt ? `[${alt}]` : ""))
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*`~]/g, "")
    .replace(/\b_([^_]+)_\b/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function basenameOf(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) || normalized : normalized;
}

function resolveMessageText(
  itemText: string,
  messageId: string,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): string {
  if (itemText.trim().length > 0) return itemText;
  return messages.findLast((message) => message.id === messageId)?.text ?? "";
}

export function extractLatestTurnPreview(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage> = [],
): LatestTurnPreview {
  let latestUserIndex = -1;
  let userText: string | null = null;
  let userAttachmentCount = 0;
  let turnCount = 0;
  const changedFiles = new Set<string>();

  for (let i = 0; i < items.length; i++) {
    const item = items[i]?.item;
    if (!item) continue;
    if (item.type === "user_message") {
      turnCount += 1;
      latestUserIndex = i;
    } else if (item.type === "file_change") {
      changedFiles.add(item.fileName);
    }
  }

  const user = items[latestUserIndex]?.item;
  if (user?.type === "user_message") {
    userText =
      cleanPreviewText(resolveMessageText(user.text, user.messageId, messages), 180) || null;
    userAttachmentCount = user.attachments?.length ?? 0;
  }
  let assistantText: string | null = null;
  const actions: PreviewToolAction[] = [];

  for (let i = items.length - 1; i > latestUserIndex; i--) {
    if (actions.length === 2 && assistantText !== null) break;
    const item = items[i]?.item;
    if (!item) continue;
    if (assistantText === null && item.type === "assistant_message") {
      const raw = resolveMessageText(item.text, item.messageId, messages);
      const cleaned = cleanPreviewText(raw, 280);
      if (cleaned.length > 0) {
        assistantText = cleaned;
      }
      continue;
    }
    if (actions.length >= 2) continue;
    const running = item.status === "running" || item.status === "pending";
    if (item.type === "command_execution") {
      const firstLine = item.input
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      if (firstLine) {
        actions.push({
          kind: "command",
          label: cleanPreviewText(firstLine, 72),
          id: item.id,
          running,
        });
      }
    } else if (item.type === "file_change") {
      const diffParts: string[] = [];
      if (item.additions !== undefined && item.additions > 0) diffParts.push(`+${item.additions}`);
      if (item.deletions !== undefined && item.deletions > 0) diffParts.push(`-${item.deletions}`);
      actions.push({
        kind: "file",
        label: basenameOf(item.fileName),
        detail: diffParts.length > 0 ? diffParts.join("/") : undefined,
        id: item.id,
        running,
      });
    } else if (item.type === "dynamic_tool" && item.toolName) {
      actions.push({
        kind: "tool",
        label: item.toolName,
        id: item.id,
        running,
      });
    }
  }

  return {
    userText,
    userAttachmentCount,
    assistantText,
    recentActions: actions.reverse(),
    changedFilesCount: changedFiles.size,
    turnCount,
  };
}
