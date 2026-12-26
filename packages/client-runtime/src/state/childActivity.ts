import type { M } from "gt-i18n";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";

import { parseThreadKey, threadKey } from "./entities.ts";
import type { PendingSubagentRequest } from "./models.ts";
import {
  childThreadInputsTitle,
  isChildRunLive,
  sideChatRequest,
  subagentRequest,
} from "./threadShell.ts";

/**
 * What a thread's own subagents and side chats are doing, for the badges on its sidebar row and
 * session tab. Only direct children count; a grandchild's request reaches its branch through the
 * rolled-up requests, so the badge names the branch the user has to open.
 */
export type ChildActivityState = "running" | PendingSubagentRequest | "idle";

export interface ChildActivityItem {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly state: ChildActivityState;
}

export interface ChildActivityGroup {
  /** Children needing the user first, then running ones, then the rest by recent activity. */
  readonly items: ReadonlyArray<ChildActivityItem>;
  readonly running: number;
  /** The strongest request among the children, approval before input. */
  readonly need: PendingSubagentRequest | null;
}

export interface ThreadChildActivity {
  /** Running or asking subagents only; finished ones are history, not activity. */
  readonly subagents: ChildActivityGroup;
  /** Every side chat that is not archived, so a thread shows it has them. */
  readonly sideChats: ChildActivityGroup;
}

const EMPTY_GROUP: ChildActivityGroup = { items: [], running: 0, need: null };
export const EMPTY_CHILD_ACTIVITY: ThreadChildActivity = {
  subagents: EMPTY_GROUP,
  sideChats: EMPTY_GROUP,
};
const EMPTY_CHILDREN: ReadonlyMap<ThreadId, ReadonlyArray<OrchestrationV2ThreadShell>> = new Map();
const STATE_RANK: Record<ChildActivityState, number> = {
  approval: 0,
  user_input: 1,
  running: 2,
  idle: 3,
};

function childState(
  parent: OrchestrationV2ThreadShell,
  child: OrchestrationV2ThreadShell,
  requests: ReadonlyMap<ThreadId, PendingSubagentRequest>,
): ChildActivityState {
  // Mirrors pendingSubagentRequestsByThread: the parent is only flagged when the user must act,
  // so a request it did not raise (a live coordinator answers its subagents' questions, or a
  // wake is about to) is not the user's either.
  const sideChat = child.lineage.sideChat === true;
  let request = requests.has(parent.id)
    ? ((sideChat ? sideChatRequest(child) : subagentRequest(child)) ??
      requests.get(child.id) ??
      null)
    : null;
  if (request === "user_input" && !sideChat && isChildRunLive(parent)) request = null;
  if (request !== null) return request;
  return isChildRunLive(child) ? "running" : "idle";
}

function group(items: ChildActivityItem[]): ChildActivityGroup {
  if (items.length === 0) return EMPTY_GROUP;
  // Stable sort keeps the caller's most-recent-first order within a state.
  items.sort((left, right) => STATE_RANK[left.state] - STATE_RANK[right.state]);
  const first = items[0]!.state;
  return {
    items,
    running: items.filter((item) => item.state === "running").length,
    need: first === "approval" || first === "user_input" ? first : null,
  };
}

export function summarizeChildActivity(
  parent: OrchestrationV2ThreadShell,
  children: ReadonlyArray<OrchestrationV2ThreadShell>,
  requests: ReadonlyMap<ThreadId, PendingSubagentRequest>,
): ThreadChildActivity {
  const subagents: ChildActivityItem[] = [];
  const sideChats: ChildActivityItem[] = [];
  const recentFirst = [...children].sort(
    (left, right) =>
      DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
  );
  for (const child of recentFirst) {
    if (child.archivedAt !== null || child.deletedAt != null) continue;
    const state = childState(parent, child, requests);
    const item = { threadId: child.id, title: child.title, state };
    if (child.lineage.sideChat === true) sideChats.push(item);
    else if (state !== "idle") subagents.push(item);
  }
  if (subagents.length === 0 && sideChats.length === 0) return EMPTY_CHILD_ACTIVITY;
  return { subagents: group(subagents), sideChats: group(sideChats) };
}

/** What the group's waiting children ask, in the words of the thread's banner; null if none. */
export function childActivityNeedTitle(
  activity: ChildActivityGroup,
  sideChat: boolean,
  resolve?: M,
): string | null {
  if (activity.need === null) return null;
  const waiting = activity.items
    .filter((item) => item.state === "approval" || item.state === "user_input")
    .map((item) => ({
      hasPendingApprovals: item.state === "approval",
      lineage: {
        rootThreadId: item.threadId,
        parentThreadId: item.threadId,
        relationshipToParent: sideChat ? ("fork" as const) : ("subagent" as const),
        sideChat,
      },
    }));
  return childThreadInputsTitle(waiting, resolve);
}

const sameGroup = (left: ChildActivityGroup, right: ChildActivityGroup) =>
  left.running === right.running &&
  left.need === right.need &&
  left.items.length === right.items.length &&
  left.items.every(
    (item, index) =>
      item.threadId === right.items[index]?.threadId &&
      item.title === right.items[index]?.title &&
      item.state === right.items[index]?.state,
  );

export function createChildActivityAtom(input: {
  readonly environmentThreadIndexAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>>;
  readonly pendingSubagentRequestsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyMap<ThreadId, PendingSubagentRequest>>;
}) {
  // Direct subagents and side chats by parent, built once per shell change for every row.
  const childrenByParentAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      let byParent: Map<ThreadId, OrchestrationV2ThreadShell[]> | undefined;
      for (const thread of get(input.environmentThreadIndexAtom(environmentId)).values()) {
        const parentId = thread.lineage.parentThreadId;
        if (parentId === null || parentId === thread.id) continue;
        if (thread.lineage.sideChat !== true && thread.lineage.relationshipToParent !== "subagent")
          continue;
        byParent ??= new Map();
        const siblings = byParent.get(parentId);
        if (siblings) siblings.push(thread);
        else byParent.set(parentId, [thread]);
      }
      return byParent ?? EMPTY_CHILDREN;
    }).pipe(Atom.withLabel(`environment-children-by-parent:${environmentId}`)),
  );

  const family = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    let previous = EMPTY_CHILD_ACTIVITY;
    return Atom.make((get) => {
      const children = get(childrenByParentAtom(ref.environmentId)).get(ref.threadId);
      const parent =
        children === undefined
          ? undefined
          : get(input.environmentThreadIndexAtom(ref.environmentId)).get(ref.threadId);
      const next =
        children === undefined || parent === undefined
          ? EMPTY_CHILD_ACTIVITY
          : summarizeChildActivity(
              parent,
              children,
              get(input.pendingSubagentRequestsAtom(ref.environmentId)),
            );
      // Streaming ticks rebuild the shells; rows re-render only when a badge would change.
      if (
        sameGroup(previous.subagents, next.subagents) &&
        sameGroup(previous.sideChats, next.sideChats)
      ) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-child-activity:${key}`));
  });

  return (ref: ScopedThreadRef) => family(threadKey(ref));
}
