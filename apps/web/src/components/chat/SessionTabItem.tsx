import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, T, useGT, useMessages } from "gt-react";
import { FolderIcon, XIcon } from "lucide-react";
import {
  memo,
  useEffect,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { contextMenuSourceOf } from "~/contextMenuSource";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { shouldShowInstanceBadge } from "~/providerInstances";
import { isSessionTabAutoPruned, useSessionTabsStore } from "~/sessionTabsStore";
import { useAnyEnvironmentHiding, useProject, useQuietThreadShell } from "~/state/entities";
import { environmentUnreachableAtom } from "~/state/presentation";
import { useEnvironmentShellStatus } from "~/state/shell";
import { useEnvironmentQuery } from "~/state/query";
import { threadFamilies, useThreadChildActivity } from "~/state/threads";
import { isThreadRouteSnapshotAuthoritative } from "~/threadRoutes";
import { ProjectFavicon } from "../ProjectFavicon";
import {
  ChildActivityBadge,
  hasChildActivityBadge,
  type ChildActivityKind,
} from "../ThreadChildActivity";
import { ThreadHoverCardTrigger } from "../ThreadHoverCard";
import { ThreadPreviewCard, useSessionStatus } from "../ThreadPreviewCard";
import { ThreadStatusGlyph } from "../ThreadStatusGlyph";
import { sessionTabAccent } from "../sidebar/sessionTabAccent";
import { SidebarProviderStack, type SidebarProviderEntry } from "../sidebar/SidebarThreadRow";
import { useThreadIntentPrefetch } from "../sidebar/useThreadIntentPrefetch";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";

const TAB_INTENT_PREFETCH_DELAY_MS = 80;

type TabContextMenuAction =
  | "keep"
  | "close"
  | "move-start"
  | "close-right"
  | "close-others"
  | "clear-all";

interface SessionTabItemProps {
  readonly threadRef: ScopedThreadRef;
  readonly tabKey: string;
  readonly isActive: boolean;
  readonly index: number;
  readonly total: number;
  readonly preview: boolean;
  readonly dragging: boolean;
  readonly dropEdge: "before" | "after" | null;
  readonly providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  readonly onSelect: (ref: ScopedThreadRef) => void;
  readonly onClose: (ref: ScopedThreadRef, isActive: boolean) => void;
  readonly onAutoPrune: (ref: ScopedThreadRef) => void;
  readonly onDragStartKey: (key: string) => void;
  readonly onDragOverKey: (key: string | null, edge?: "before" | "after") => void;
  readonly onDropKey: (targetKey: string, edge: "before" | "after") => void;
  readonly onDragEnd: () => void;
}

export const SessionTabItem = memo(function SessionTabItem({
  threadRef,
  tabKey,
  isActive,
  index,
  total,
  preview,
  dragging,
  dropEdge,
  providerEntryByInstanceId,
  onSelect,
  onClose,
  onAutoPrune,
  onDragStartKey,
  onDragOverKey,
  onDropKey,
  onDragEnd,
}: SessionTabItemProps) {
  const gt = useGT();
  const m = useMessages();
  const shell = useQuietThreadShell(threadRef);
  const statusPill = useSessionStatus(shell);
  const shellStatus = useEnvironmentShellStatus(threadRef.environmentId);
  const environmentUnreachable = useAtomValue(environmentUnreachableAtom(threadRef.environmentId));
  const project = useProject(shell ? scopeProjectRef(shell.environmentId, shell.projectId) : null);
  const intentPrefetch = useThreadIntentPrefetch(threadRef, TAB_INTENT_PREFETCH_DELAY_MS);
  const childActivity = useThreadChildActivity(threadRef);

  // The shell can lag thread creation or omit a thread after reconnect. As on the
  // thread route, only a confirmed deletion or explicit archive/settle removes the tab.
  const live = isThreadRouteSnapshotAuthoritative(shellStatus) && !environmentUnreachable;
  const hiding = useAnyEnvironmentHiding();
  const checkMissing = !shell && live && !hiding;
  // The shell leaves out older settled threads. One family read carries their row without
  // subscribing to the whole conversation; a read without the thread means it is gone.
  const family = useEnvironmentQuery(
    checkMissing ? threadFamilies.familyAtom(threadRef.environmentId, threadRef.threadId) : null,
  );
  const unlisted = family.data?.threads.find((row) => row.id === threadRef.threadId) ?? null;
  const shouldPrune = shell
    ? live && isSessionTabAutoPruned(shell)
    : family.data !== null && (unlisted === null || isSessionTabAutoPruned(unlisted));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- auto-prunes archived, settled, or server-deleted sessions from the tab bar
  useEffect(() => {
    if (shouldPrune) {
      onAutoPrune(threadRef);
    }
  }, [shouldPrune, onAutoPrune, threadRef]);

  const provider = shell
    ? (providerEntryByInstanceId.get(
        shell.runtime?.providerInstanceId ?? shell.modelSelection.instanceId,
      ) ?? null)
    : null;
  const showInitials =
    provider !== null && shouldShowInstanceBadge(provider, providerEntryByInstanceId.values());
  const title =
    shell?.title?.trim() ||
    unlisted?.title?.trim() ||
    (environmentUnreachable || hiding || family.error !== null ? (
      <T>Thread unavailable</T>
    ) : (
      gt`Loading…`
    ));
  const accent = sessionTabAccent(provider?.accentColor);
  // Icons keep their color at full strength only on the active tab. The status glyph never
  // recedes: a background tab may be waiting on the user.
  const recede =
    !isActive &&
    "opacity-50 group-hover/session-tab:opacity-100 group-focus-visible/session-tab:opacity-100";
  const keep = () => useSessionTabsStore.getState().keepTab(threadRef);
  // Only live work shows here; finished side chats stay on the sidebar row and in the hover card.
  // Badges take about 3.5rem, so a tab showing them gets that much more room for its title.
  const hasChildBadges = (["subagents", "sideChats"] as const).some((kind) =>
    hasChildActivityBadge(kind, childActivity, shell?.runningSubagentCount, "tab"),
  );
  const childBadge = (kind: ChildActivityKind) => (
    <ChildActivityBadge
      kind={kind}
      threadRef={threadRef}
      activity={childActivity}
      runningSubagents={shell?.runningSubagentCount}
      variant="tab"
      isCurrent={isActive}
      onActivate={onSelect}
    />
  );
  const hoverCard = shell ? (
    <ThreadPreviewCard
      thread={shell}
      project={project}
      projectName={project && !project.isScratch ? project.title : null}
      providerIcon={
        <SidebarProviderStack
          thread={shell}
          providerEntryByInstanceId={providerEntryByInstanceId}
        />
      }
    />
  ) : null;

  const handleAuxClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button === 1) {
      event.preventDefault();
      event.stopPropagation();
      onClose(threadRef, isActive);
    }
  };

  const handleContextMenu = async (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const api = readLocalApi();
    if (!api) return;
    const picked = await api.contextMenu
      .show<TabContextMenuAction>(
        [
          ...(preview ? [{ id: "keep" as const, label: m(msg("Keep open")) }] : []),
          { id: "close", label: m(msg("Close tab")) },
          { id: "move-start", label: m(msg("Move tab to start")), disabled: index === 0 },
          {
            id: "close-right",
            label: m(msg("Close tabs to the right")),
            disabled: index >= total - 1,
            separatorBefore: true,
          },
          { id: "close-others", label: m(msg("Close other tabs")), disabled: total <= 1 },
          {
            id: "clear-all",
            label: m(msg("Clear all tabs")),
            destructive: true,
            separatorBefore: true,
          },
        ],
        { x: event.clientX, y: event.clientY },
        contextMenuSourceOf(event),
      )
      .catch(() => null);
    if (!picked) return;
    const store = useSessionTabsStore.getState();
    switch (picked) {
      case "keep":
        keep();
        return;
      case "close":
        onClose(threadRef, isActive);
        return;
      case "move-start":
        store.moveTabToStart(tabKey);
        return;
      case "close-right":
        store.closeTabsToRight(tabKey);
        return;
      case "close-others":
        store.closeOtherTabs(tabKey);
        return;
      case "clear-all":
        store.clearTabs();
        return;
    }
  };

  const handleDragStart = (event: ReactDragEvent<HTMLDivElement>) => {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", tabKey);
    onDragStartKey(tabKey);
  };

  const edgeAt = (event: ReactDragEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return event.clientX < rect.left + rect.width / 2 ? "before" : "after";
  };

  const handleDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    onDragOverKey(tabKey, edgeAt(event));
  };

  const handleDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    onDropKey(tabKey, edgeAt(event));
  };

  if (shouldPrune) return null;

  return (
    <ThreadHoverCardTrigger
      side="bottom"
      align="start"
      card={hoverCard}
      disabled={dragging || !shell}
      render={
        <div
          role="tab"
          tabIndex={0}
          aria-selected={isActive}
          draggable
          data-preview={preview || undefined}
          onClick={() => {
            if (!isActive) onSelect(threadRef);
          }}
          onDoubleClick={keep}
          onAuxClick={handleAuxClick}
          onPointerEnter={intentPrefetch.onPointerEnter}
          onPointerLeave={intentPrefetch.onPointerLeave}
          onPointerDown={intentPrefetch.onPointerDown}
          onContextMenu={(event) => {
            void handleContextMenu(event);
          }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return;
            if (event.key === "Delete") {
              event.preventDefault();
              onClose(threadRef, isActive);
            } else if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              if (event.key === "Enter") keep();
              if (!isActive) onSelect(threadRef);
            }
          }}
          onDragStart={handleDragStart}
          onDragOver={handleDragOver}
          onDragLeave={() => onDragOverKey(null)}
          onDrop={handleDrop}
          onDragEnd={onDragEnd}
          className={cn(
            "group/session-tab relative flex h-6 flex-1 cursor-pointer items-center gap-1.5 rounded-md ps-2 pe-1.5 text-xs select-none [-webkit-app-region:no-drag] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
            hasChildBadges ? "min-w-52 max-w-64" : "min-w-40 max-w-52",
            "before:absolute before:-start-px before:hidden before:h-3 before:w-px before:bg-border",
            isActive
              ? "font-semibold text-foreground light:bg-card light:shadow-xs light:ring-1 light:ring-border/80 light:ring-inset dark:bg-foreground/15 forced-colors:outline-2"
              : "text-muted-foreground hover:bg-accent/70 hover:text-foreground dark:not-hover:text-muted-foreground/75",
            dragging && "opacity-40",
            dropEdge &&
              "after:pointer-events-none after:absolute after:inset-y-0.5 after:w-0.5 after:rounded-full after:bg-primary",
            dropEdge === "before" && "after:start-0",
            dropEdge === "after" && "after:end-0",
          )}
        />
      }
    >
      {isActive ? (
        <span
          aria-hidden
          data-session-tab-underline=""
          className={cn(
            "pointer-events-none absolute inset-x-1.5 -bottom-0.75 h-0.5 rounded-full",
            accent.className,
          )}
          style={accent.style}
        />
      ) : null}
      {project ? (
        <ProjectFavicon project={project} className={cn("size-3.5 shrink-0 rounded-xs", recede)} />
      ) : (
        <FolderIcon className={cn("size-3.5 shrink-0 text-muted-foreground", recede)} />
      )}
      <span className={cn("min-w-0 flex-1 truncate", preview && "italic")} dir="auto">
        {title}
      </span>
      {childBadge("subagents")}
      {childBadge("sideChats")}
      {provider ? (
        <ProviderInstanceIcon
          driverKind={provider.driverKind}
          displayName={provider.displayName}
          acpRegistryAgentId={provider.acpRegistryAgentId}
          acpRegistryIconUrl={provider.acpRegistryIconUrl}
          accentColor={provider.accentColor}
          showBadge={showInitials}
          size="compact"
          className={cn("gap-1", recede)}
          badgeClassName="static h-3.5 min-w-4 rounded-sm border-0 px-0.75 font-mono text-3xs shadow-none"
        />
      ) : null}
      <button
        type="button"
        aria-label={gt`Close tab`}
        onClick={(event) => {
          event.stopPropagation();
          onClose(threadRef, isActive);
        }}
        className="flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
      >
        {statusPill ? (
          <ThreadStatusGlyph
            status={statusPill}
            className="group-has-focus-visible/session-tab:hidden group-hover/session-tab:hidden"
          />
        ) : null}
        <XIcon className="hidden size-3 group-has-focus-visible/session-tab:block group-hover/session-tab:block" />
      </button>
    </ThreadHoverCardTrigger>
  );
});
