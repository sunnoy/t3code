import { MessageId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { cleanPreviewText, extractLatestTurnPreview } from "./threadPreviewSnippet.logic";

const now = DateTime.makeUnsafe("2026-12-14T02:00:00.000Z");
const threadId = ThreadId.make("thread-preview");

function base(id: string, ordinal: number) {
  return {
    id: TurnItemId.make(id),
    ordinal,
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    status: "completed" as const,
  };
}

function project(
  position: number,
  item: OrchestrationV2TurnItem,
): OrchestrationV2ProjectedTurnItem {
  return {
    position,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: item.id,
    item,
  };
}

describe("threadPreviewSnippet.logic", () => {
  it("strips wrappers and markdown noise cleanly", () => {
    const raw =
      "<t3_code_instructions>hidden</t3_code_instructions>\n### **Fix** [auth.ts](file:///a/auth.ts)\n```ts\nconst ok = true;\n```";
    expect(cleanPreviewText(raw, 120)).toBe("Fix auth.ts const ok = true;");
  });

  it("extracts latest user message, assistant reply, recent actions, and file counts", () => {
    const items: OrchestrationV2ProjectedTurnItem[] = [
      project(0, {
        ...base("u1", 0),
        type: "user_message",
        messageId: MessageId.make("m1"),
        inputIntent: "turn_start",
        createdBy: "user",
        creationSource: "web",
        text: "First older question",
        attachments: [],
      }),
      project(1, {
        ...base("f1", 1),
        type: "file_change",
        fileName: "src/old.ts",
      }),
      project(2, {
        ...base("u2", 2),
        type: "user_message",
        messageId: MessageId.make("m2"),
        inputIntent: "turn_start",
        createdBy: "user",
        creationSource: "web",
        text: "Check **zzj-mcp** auth middleware bug",
        attachments: [],
      }),
      project(3, {
        ...base("c1", 3),
        type: "command_execution",
        input: "go test -race ./...\necho done",
      }),
      project(4, {
        ...base("f2", 4),
        status: "running",
        completedAt: null,
        type: "file_change",
        fileName: "internal/auth/middleware.go",
        additions: 12,
        deletions: 3,
      }),
      project(5, {
        ...base("a2", 5),
        type: "assistant_message",
        messageId: MessageId.make("m3"),
        text: "Found the root cause in `middleware.go`: `/healthz` was not bypassed.",
        streaming: false,
      }),
    ];

    const preview = extractLatestTurnPreview(items);
    expect(preview.turnCount).toBe(2);
    expect(preview.changedFilesCount).toBe(2);
    expect(preview.userText).toBe("Check zzj-mcp auth middleware bug");
    expect(preview.assistantText).toBe(
      "Found the root cause in middleware.go: /healthz was not bypassed.",
    );
    expect(preview.recentActions).toEqual([
      { id: items[3]?.item.id, kind: "command", label: "go test -race ./...", running: false },
      { id: "f2", kind: "file", label: "middleware.go", detail: "+12/-3", running: true },
    ]);
  });
});
