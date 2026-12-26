import { RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { childActivityNeedTitle, summarizeChildActivity } from "./childActivity.ts";
import type { PendingSubagentRequest } from "./models.ts";
import { v2Now, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const parent: OrchestrationV2ThreadShell = { ...v2ThreadShell, id: ThreadId.make("parent") };

function child(
  id: string,
  kind: "subagent" | "sideChat",
  patch: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return {
    ...v2ThreadShell,
    id: ThreadId.make(id),
    title: id,
    lineage: {
      rootThreadId: parent.id,
      parentThreadId: parent.id,
      relationshipToParent: kind === "subagent" ? "subagent" : "fork",
      ...(kind === "sideChat" ? { sideChat: true } : {}),
    },
    ...patch,
  };
}

const running = { status: "running", activityRunStatus: "running" } as const;
const asking = (kind: "approval" | "user_input") => ({
  ...running,
  activeRunId: RunId.make("run"),
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make(`ask-${kind}`),
    kind,
    createdAt: v2Now,
  } as OrchestrationV2ThreadShell["pendingRuntimeRequest"],
});
const minutesLater = (minutes: number) => DateTime.add(v2Now, { minutes });
const NO_REQUESTS: ReadonlyMap<ThreadId, PendingSubagentRequest> = new Map();

describe("summarizeChildActivity", () => {
  it("keeps finished side chats but drops finished subagents", () => {
    const activity = summarizeChildActivity(
      parent,
      [child("done-agent", "subagent"), child("old-chat", "sideChat")],
      NO_REQUESTS,
    );
    expect(activity.subagents.items).toEqual([]);
    expect(activity.sideChats).toEqual({
      items: [{ threadId: "old-chat", title: "old-chat", state: "idle" }],
      running: 0,
      need: null,
    });
  });

  it("counts running children and leaves out archived ones", () => {
    const activity = summarizeChildActivity(
      parent,
      [
        child("agent", "subagent", running),
        child("chat", "sideChat", running),
        child("archived", "sideChat", { archivedAt: v2Now }),
      ],
      NO_REQUESTS,
    );
    expect(activity.subagents.running).toBe(1);
    expect(activity.sideChats.running).toBe(1);
    expect(activity.sideChats.items.map((item) => item.threadId)).toEqual(["chat"]);
  });

  it("puts what needs the user first, approval over input", () => {
    const requests = new Map([[parent.id, "approval" as const]]);
    const activity = summarizeChildActivity(
      parent,
      [
        child("recent-idle", "sideChat", { updatedAt: minutesLater(5) }),
        child("asks", "sideChat", asking("user_input")),
        child("runs", "sideChat", { ...running, updatedAt: minutesLater(2) }),
        child("approves", "sideChat", asking("approval")),
      ],
      requests,
    );
    expect(activity.sideChats.items.map((item) => [item.threadId, item.state])).toEqual([
      ["approves", "approval"],
      ["asks", "user_input"],
      ["runs", "running"],
      ["recent-idle", "idle"],
    ]);
    expect(activity.sideChats.need).toBe("approval");
    expect(childActivityNeedTitle(activity.sideChats, true)).toBe("2 side chats need you");
  });

  it("blames the branch a grandchild's request rolls up through", () => {
    const branch = child("branch", "subagent", running);
    const requests = new Map<ThreadId, PendingSubagentRequest>([
      [parent.id, "approval"],
      [branch.id, "approval"],
    ]);
    const activity = summarizeChildActivity(parent, [branch], requests);
    expect(activity.subagents.need).toBe("approval");
    expect(childActivityNeedTitle(activity.subagents, false)).toBe("Subagent needs approval");
  });

  it("leaves a subagent's question to a live coordinator", () => {
    const live = { ...parent, ...running };
    const requests = new Map([[live.id, "user_input" as const]]);
    const activity = summarizeChildActivity(
      live,
      [child("asks", "subagent", asking("user_input"))],
      requests,
    );
    expect(activity.subagents.items).toEqual([
      { threadId: "asks", title: "asks", state: "running" },
    ]);
    expect(activity.subagents.need).toBeNull();
  });

  it("shows no request the parent was not flagged for", () => {
    const activity = summarizeChildActivity(
      parent,
      [child("asks", "sideChat", asking("approval"))],
      NO_REQUESTS,
    );
    expect(activity.sideChats.items[0]?.state).toBe("running");
  });
});
