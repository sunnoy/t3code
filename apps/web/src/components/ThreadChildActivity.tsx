import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  childActivityNeedTitle,
  type ChildActivityGroup,
  type ChildActivityState,
  type ThreadChildActivity,
} from "@t3tools/client-runtime/state/child-activity";
import { sideThreadOpenIntentOf } from "@t3tools/client-runtime/side-thread";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { n, part, plural, useGT, useMessages } from "gt-react";
import { BotIcon, MessagesSquareIcon } from "lucide-react";
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";

import { openSideThread } from "~/lib/sideChatPane";
import { cn, isMacPlatform } from "~/lib/utils";
import {
  rightPanelHostRef,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "~/rightPanelStore";
import { buildThreadRouteParams } from "~/threadRoutes";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export type ChildActivityKind = "subagents" | "sideChats";

// The status pill's colors, so a badge and the pill it explains read as one.
const STATE_TEXT: Record<ChildActivityState, string> = {
  running: "text-sky-600 dark:text-sky-300/80",
  approval: "font-semibold text-amber-600 dark:text-amber-300/90",
  user_input: "font-semibold text-indigo-600 dark:text-indigo-300/90",
  idle: "text-secondary-label",
};
const STATE_DOT: Record<ChildActivityState, string> = {
  running: "bg-sky-500 dark:bg-sky-400",
  approval: "bg-amber-500 dark:bg-amber-400",
  user_input: "bg-indigo-500 dark:bg-indigo-400",
  idle: "bg-muted-foreground/50",
};
const TOOLTIP_ITEMS = 6;

/** The badge's state and number: what needs the user wins, then running, then idle side chats. */
function badgeOf(group: ChildActivityGroup, runningCount: number) {
  if (group.need !== null) return { state: group.need, text: "!" };
  if (runningCount > 0) return { state: "running" as const, text: String(runningCount) };
  if (group.items.length > 0) return { state: "idle" as const, text: String(group.items.length) };
  return null;
}

const isShown = (
  badge: ReturnType<typeof badgeOf>,
  variant: "row" | "tab",
): badge is NonNullable<ReturnType<typeof badgeOf>> =>
  badge !== null && (variant === "row" || badge.state !== "idle");

const runningOf = (
  kind: ChildActivityKind,
  group: ChildActivityGroup,
  runningSubagents: number | undefined,
) => (kind === "subagents" ? Math.max(runningSubagents ?? 0, group.running) : group.running);

/** Whether the badge renders, for layouts that fold a line with nothing on it. */
export function hasChildActivityBadge(
  kind: ChildActivityKind,
  activity: ThreadChildActivity,
  runningSubagents: number | undefined,
  variant: "row" | "tab",
): boolean {
  const group = activity[kind];
  return isShown(badgeOf(group, runningOf(kind, group, runningSubagents)), variant);
}

function useBadgeLabel(kind: ChildActivityKind, group: ChildActivityGroup, runningCount: number) {
  const gt = useGT();
  const m = useMessages();
  const need = childActivityNeedTitle(group, kind === "sideChats", m);
  if (need !== null) return need;
  if (kind === "subagents") {
    return gt`${plural(
      { count: runningCount },
      {
        one: part`${n} subagent running`,
        other: part`${n} subagents running`,
      },
    )}`;
  }
  return runningCount > 0
    ? gt`${plural(
        { count: runningCount },
        {
          one: part`${n} side chat running`,
          other: part`${n} side chats running`,
        },
      )}`
    : gt`${plural(
        { count: group.items.length },
        {
          one: part`${n} side chat`,
          other: part`${n} side chats`,
        },
      )}`;
}

/** The children behind a badge, each with its state as a dot. */
export function ChildActivityList(props: {
  readonly subagents?: ChildActivityGroup;
  readonly sideChats?: ChildActivityGroup;
  readonly className?: string;
}) {
  const rows = [
    ...(props.subagents?.items ?? []).map((item) => ({ ...item, Icon: BotIcon })),
    ...(props.sideChats?.items ?? []).map((item) => ({ ...item, Icon: MessagesSquareIcon })),
  ];
  if (rows.length === 0) return null;
  const shown = rows.slice(0, TOOLTIP_ITEMS);
  return (
    <div className={cn("grid gap-0.5", props.className)}>
      {shown.map(({ threadId, title, state, Icon }) => (
        <div key={threadId} className="flex min-w-0 items-center gap-1.5">
          <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", STATE_DOT[state])} />
          <Icon aria-hidden className="size-3 shrink-0 opacity-70" />
          <span className="min-w-0 truncate" dir="auto">
            {title}
          </span>
        </div>
      ))}
      {rows.length > shown.length ? (
        <span className="ps-3 opacity-70">+{rows.length - shown.length}</span>
      ) : null}
    </div>
  );
}

/**
 * A thread's subagents or side chats on its sidebar row or session tab. A click opens them: the
 * subagents panel, or the side chat that most needs attention, beside the thread or in its place
 * as the side-thread setting and modifier keys say. While the thread is on screen with what the
 * badge opens showing in its panel, a click closes the panel instead.
 */
export function ChildActivityBadge(props: {
  readonly kind: ChildActivityKind;
  readonly threadRef: ScopedThreadRef;
  readonly activity: ThreadChildActivity;
  /** The server's count of running subagents, which also covers ones that have no thread. */
  readonly runningSubagents: number | undefined;
  /** The tab hides idle side chats and leaves the list to its hover card. */
  readonly variant: "row" | "tab";
  /** Whether the thread is already on screen, so opening a panel need not navigate. */
  readonly isCurrent: boolean;
  readonly onActivate: (threadRef: ScopedThreadRef) => void;
}) {
  const navigate = useNavigate();
  const group = props.activity[props.kind];
  const runningCount = runningOf(props.kind, group, props.runningSubagents);
  const label = useBadgeLabel(props.kind, group, runningCount);
  const badge = badgeOf(group, runningCount);
  // Off screen the thread's panel is hidden anyway, so a click always opens.
  const expanded = useRightPanelStore((state) => {
    if (!props.isCurrent) return false;
    const shown = selectActiveRightPanelSurface(
      state.byThreadKey,
      rightPanelHostRef(props.threadRef),
    );
    if (shown === null) return false;
    return props.kind === "subagents"
      ? shown.kind === "subagents"
      : shown.kind === "thread" && group.items.some((item) => item.threadId === shown.threadId);
  });
  if (!isShown(badge, props.variant)) return null;
  const Icon = props.kind === "subagents" ? BotIcon : MessagesSquareIcon;

  const open = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (expanded) {
      useRightPanelStore.getState().close(props.threadRef);
      return;
    }
    const target = group.items[0];
    if (props.kind === "subagents" || target === undefined) {
      useRightPanelStore.getState().open(props.threadRef, "subagents");
      if (!props.isCurrent) props.onActivate(props.threadRef);
      return;
    }
    const place = openSideThread({
      threadRef: scopeThreadRef(props.threadRef.environmentId, target.threadId),
      panelRef: props.threadRef,
      intent: sideThreadOpenIntentOf(event, isMacPlatform(navigator.platform)),
      navigate: (ref) =>
        void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) }),
    });
    if (place === "panel" && !props.isCurrent) props.onActivate(props.threadRef);
  };

  const button = (children: ReactNode) => (
    <button
      type="button"
      aria-label={label}
      aria-expanded={expanded}
      data-child-activity={props.kind}
      data-state={badge.state}
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center rounded-sm tabular-nums outline-none hover:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        props.variant === "row" ? "gap-1 text-xs" : "gap-0.5 text-2xs",
        STATE_TEXT[badge.state],
      )}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onClick={open}
    >
      {children}
    </button>
  );
  const content = (
    <>
      <Icon
        aria-hidden
        className={cn(
          "shrink-0",
          props.variant === "row" ? "size-3.5" : "size-3",
          badge.state === "idle" && "text-icon-muted",
        )}
      />
      {badge.text}
    </>
  );
  if (props.variant === "tab") return button(content);
  return (
    <SharedTooltipTrigger
      render={button(content)}
      side="top"
      label={
        <div className="grid max-w-64 gap-1">
          <span className="font-medium">{label}</span>
          <ChildActivityList {...{ [props.kind]: group }} />
        </div>
      }
    />
  );
}
