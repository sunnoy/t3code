import { useAtomMount } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { T, useGT, useMessages, Var } from "gt-react";
import { FilePenLineIcon, GitBranchIcon, TerminalIcon, WrenchIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { useThreadProjection, useThreadStatus, useThreadVisibleTurnItems } from "~/state/entities";
import { environmentThreadStateAtom, useThreadChildActivity } from "~/state/threads";
import { textDirection } from "~/textDirection";
import type { SidebarThreadSummary } from "~/types";
import { useUiStateStore } from "~/uiStateStore";
import { ProjectFavicon, type ProjectFaviconProject } from "./ProjectFavicon";
import { ChildActivityList } from "./ThreadChildActivity";
import { resolveThreadLastVisitedAt, resolveThreadStatusPill } from "./Sidebar.logic";
import { ThreadStatusGlyph } from "./ThreadStatusGlyph";
import { extractLatestTurnPreview } from "./threadPreviewSnippet.logic";

export function useSessionStatus(thread: SidebarThreadSummary | null) {
  const key = thread && scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const localVisit = useUiStateStore((state) =>
    key ? state.threadLastVisitedAtById[key] : undefined,
  );
  return (
    thread &&
    resolveThreadStatusPill({
      thread: {
        ...thread,
        lastVisitedAt: resolveThreadLastVisitedAt(thread.lastVisitedAt, localVisit),
      },
    })
  );
}

interface ThreadPreviewCardProps {
  readonly thread: SidebarThreadSummary;
  readonly project: ProjectFaviconProject | null;
  readonly projectName: string | null;
  readonly fallbacks?: ReadonlyArray<ProjectFaviconProject>;
  /** The sidebar row's own provider icons, so the card cannot drift from the row. */
  readonly providerIcon: ReactNode;
  readonly children?: ReactNode;
}

/** The shared tooltip mounts this only while visible, so the strip and sidebar stay on shell data. */
export function ThreadPreviewCard({
  thread,
  project,
  projectName,
  fallbacks,
  providerIcon,
  children,
}: ThreadPreviewCardProps) {
  const gt = useGT();
  const m = useMessages();
  const ref = scopeThreadRef(thread.environmentId, thread.id);
  useAtomMount(environmentThreadStateAtom(thread.environmentId, thread.id));
  const items = useThreadVisibleTurnItems(ref);
  const detail = useThreadProjection(ref);
  const status = useThreadStatus(ref);
  const pill = useSessionStatus(thread);
  const childActivity = useThreadChildActivity(ref);
  const preview = extractLatestTurnPreview(items, detail?.projection.messages ?? []);
  const loading = items.length === 0 && (status === "empty" || status === "synchronizing");
  const hasUser = preview.userText !== null || preview.userAttachmentCount > 0;
  const hasContent = hasUser || preview.assistantText !== null || preview.recentActions.length > 0;

  return (
    <div
      data-thread-preview=""
      className="flex w-76 max-w-[calc(100vw-2rem)] min-w-0 flex-col gap-2 px-1 py-2 text-xs"
    >
      <div className="min-w-0 space-y-1">
        <div className="flex items-center gap-2">
          <div
            className="min-w-0 flex-1 truncate font-medium text-foreground"
            dir={textDirection(thread.title)}
          >
            {thread.title}
          </div>
          {pill ? (
            <span className={cn("flex shrink-0 items-center gap-1 text-2xs", pill.colorClass)}>
              <ThreadStatusGlyph status={pill} className="size-3" />
              {m(pill.label)}
            </span>
          ) : null}
        </div>
        <div className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
          {projectName ? (
            <span className="inline-flex min-w-0 items-center gap-1">
              {project ? (
                <ProjectFavicon
                  project={project}
                  fallbackProjects={fallbacks ?? []}
                  className="size-3 shrink-0"
                />
              ) : null}
              <span className="truncate" dir={textDirection(projectName)}>
                {projectName}
              </span>
            </span>
          ) : null}
          {thread.branch ? (
            <span className="inline-flex min-w-0 shrink-[2] items-center gap-0.5">
              <GitBranchIcon className="size-3 shrink-0" />
              <span className="truncate">{thread.branch}</span>
            </span>
          ) : null}
          {preview.turnCount > 0 ? (
            <span className="shrink-0 whitespace-nowrap">
              {projectName || thread.branch ? "· " : null}
              <T>
                <Var>{preview.turnCount}</Var> turns
              </T>
            </span>
          ) : null}
          {preview.changedFilesCount > 0 ? (
            <span className="shrink-0 whitespace-nowrap">
              ·{" "}
              <T>
                <Var>{preview.changedFilesCount}</Var> files
              </T>
            </span>
          ) : null}
          {/* The instance badge hangs 0.1875rem past the icon's right edge. It is narrower than some
              initials, which the tooltip's wrapping would break onto two lines. */}
          <span className="ms-auto inline-flex shrink-0 items-center pe-0.75 whitespace-nowrap">
            {providerIcon}
          </span>
        </div>
      </div>
      <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2">
        {loading ? (
          <div
            className="space-y-2 py-1 motion-safe:animate-skeleton"
            aria-label={gt`Loading thread preview`}
          >
            <div className="h-3 w-3/4 rounded bg-muted" />
            <div className="h-3 rounded bg-muted" />
            <div className="h-3 w-2/3 rounded bg-muted" />
          </div>
        ) : !hasContent ? (
          <div className="text-muted-foreground">
            <T>No conversation messages yet.</T>
          </div>
        ) : (
          <>
            {hasUser ? (
              <p
                dir="auto"
                className="line-clamp-2 border-s-2 border-border ps-2 wrap-anywhere text-muted-foreground"
              >
                {preview.userText ?? gt`${{ count: preview.userAttachmentCount }} attachment(s)`}
              </p>
            ) : null}
            {preview.assistantText ? (
              <p dir="auto" className="line-clamp-3 leading-snug wrap-anywhere text-foreground/90">
                {preview.assistantText}
              </p>
            ) : null}
          </>
        )}
      </div>
      {preview.recentActions.length > 0 ? (
        <div className="space-y-1 border-t border-border/60 pt-2 font-mono text-2xs text-muted-foreground">
          {preview.recentActions.map((action) => {
            const Icon =
              action.kind === "command"
                ? TerminalIcon
                : action.kind === "file"
                  ? FilePenLineIcon
                  : WrenchIcon;
            return (
              <div
                key={action.id}
                className={cn("flex items-center gap-1.5", action.running && "text-foreground/85")}
              >
                <Icon className="size-3 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{action.label}</span>
                {action.detail ? <span>{action.detail}</span> : null}
              </div>
            );
          })}
        </div>
      ) : null}
      {childActivity.subagents.items.length > 0 || childActivity.sideChats.items.length > 0 ? (
        <ChildActivityList
          subagents={childActivity.subagents}
          sideChats={childActivity.sideChats}
          className="border-t border-border/60 pt-2 text-2xs text-muted-foreground"
        />
      ) : null}
      {children ? (
        <div className="grid gap-1 text-2xs text-muted-foreground empty:hidden">{children}</div>
      ) : null}
    </div>
  );
}
