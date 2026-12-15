import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { memo, useEffect, useRef, useState, type WheelEvent as ReactWheelEvent } from "react";

import { observeResize } from "~/lib/observeResize";
import { useSessionTabsStore } from "~/sessionTabsStore";
import { useHiddenThreadKeys } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";
import { sidebarProviderEntriesAtom } from "../Sidebar";
import type { SidebarProviderEntry } from "../sidebar/SidebarThreadRow";
import { Button } from "../ui/button";
import { TooltipScrollDismissArea } from "../ui/tooltip";
import { cn } from "~/lib/utils";
import { SessionTabItem } from "./SessionTabItem";

interface SessionTabBarProps {
  readonly activeThreadRef: ScopedThreadRef | null;
}

const EMPTY_PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map();

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export const SessionTabBar = memo(function SessionTabBar({ activeThreadRef }: SessionTabBarProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const savedTabs = useSessionTabsStore((state) => state.tabs);
  const hiddenKeys = useHiddenThreadKeys();
  // Visibility is a filter, not a request to forget the saved tab.
  const tabs =
    hiddenKeys.size === 0
      ? savedTabs
      : savedTabs.filter(({ threadRef }) => !hiddenKeys.has(threadKey(threadRef)));
  const removeTab = useSessionTabsStore((state) => state.removeTab);
  const reorderTab = useSessionTabsStore((state) => state.reorderTab);
  const providerEntriesByEnvironment = useAtomValue(sidebarProviderEntriesAtom);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ key: string; edge: "before" | "after" } | null>(null);
  const [left, setLeft] = useState(false);
  const [right, setRight] = useState(false);

  const activeKey = activeThreadRef ? scopedThreadKey(activeThreadRef) : null;

  const activeTabKey = tabs.some(({ threadRef }) => scopedThreadKey(threadRef) === activeKey)
    ? activeKey
    : null;

  const hasTabs = tabs.length > 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces localStorage persistence so rapid tab switches avoid synchronous JSON serialization on the switch frame
  useEffect(() => {
    if (!activeTabKey) return;
    const timer = window.setTimeout(() => {
      useSessionTabsStore.getState().rememberActive(activeTabKey);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [activeTabKey]);

  const updateScrollAffordances = () => {
    const el = scrollRef.current;
    if (!el) return;
    setLeft(el.scrollLeft > 1);
    setRight(el.scrollWidth - el.clientWidth - el.scrollLeft > 1);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches ResizeObserver and scroll listeners once while the bar is mounted so tab switches do not re-subscribe and flushSync
  useEffect(() => {
    if (!hasTabs) return;
    const el = scrollRef.current;
    if (!el) return;
    const stopObserving = observeResize(el, updateScrollAffordances);
    el.addEventListener("scroll", updateScrollAffordances, { passive: true });
    return () => {
      el.removeEventListener("scroll", updateScrollAffordances);
      stopObserving();
    };
  }, [hasTabs]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reveals the active tab and refreshes scroll affordances after paint instead of forcing synchronous layout during a tab switch
  useEffect(() => {
    if (!hasTabs) return;
    const frame = window.requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (!el) return;
      el.querySelector('[aria-selected="true"]')?.scrollIntoView({
        block: "nearest",
        inline: "nearest",
      });
      updateScrollAffordances();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [hasTabs, tabs, activeKey]);
  const scroll = (direction: number) => {
    const el = scrollRef.current;
    if (el) el.scrollBy({ left: direction * el.clientWidth * 0.75 });
  };

  const handleSelect = (ref: ScopedThreadRef) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(ref),
    });
  };

  const handleClose = (ref: ScopedThreadRef, wasActive: boolean) => {
    const currentTabs = tabs;
    const targetKey = scopedThreadKey(ref);
    const idx = currentTabs.findIndex((entry) => scopedThreadKey(entry.threadRef) === targetKey);
    removeTab(ref);
    if (!wasActive || idx < 0) return;
    const remaining = currentTabs.filter((entry) => scopedThreadKey(entry.threadRef) !== targetKey);
    const next = remaining[idx] ?? remaining[idx - 1];
    if (next) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(next.threadRef),
      });
    }
  };

  const finishDrag = () => {
    setDraggingKey(null);
    setDrop(null);
  };
  // Outside the map, so a tab switch re-renders only the two tabs whose props change.
  const handleDragOverKey = (key: string | null, edge?: "before" | "after") => {
    if (!draggingKey || key === draggingKey || !key || !edge) setDrop(null);
    else
      setDrop((current) =>
        current?.key === key && current.edge === edge ? current : { key, edge },
      );
  };
  const handleDropKey = (targetKey: string, edge: "before" | "after") => {
    if (draggingKey) reorderTab(draggingKey, targetKey, edge);
    finishDrag();
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window keyboard shortcuts for switching session tabs
  useEffect(() => {
    if (tabs.length < 2) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const isCtrlPage =
        event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        (event.key === "PageUp" || event.key === "PageDown");
      const isAltArrow =
        event.altKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        !isEditableTarget(event.target) &&
        (event.key === "ArrowLeft" || event.key === "ArrowRight");
      if (!isCtrlPage && !isAltArrow) return;

      const delta = event.key === "PageDown" || event.key === "ArrowRight" ? 1 : -1;
      const currentIndex = activeKey
        ? tabs.findIndex((entry) => scopedThreadKey(entry.threadRef) === activeKey)
        : -1;
      const nextIndex = currentIndex < 0 ? 0 : (currentIndex + delta + tabs.length) % tabs.length;
      const nextTab = tabs[nextIndex];
      if (!nextTab) return;
      event.preventDefault();
      handleSelect(nextTab.threadRef);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [tabs, activeKey, handleSelect]);

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (!el || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    if (el.scrollWidth <= el.clientWidth) return;
    el.scrollLeft += event.deltaY;
  };

  if (tabs.length === 0) return null;

  return (
    <div
      data-session-tab-bar=""
      className="relative flex h-8 shrink-0 items-center border-b border-border/60 bg-background px-5 [-webkit-app-region:no-drag]"
    >
      {left ? (
        // A mask on the scroller would put every running tab's spinner in a masked layer.
        <div className="absolute left-0 z-10 flex h-full items-center bg-linear-to-r from-background from-60% to-transparent pe-3">
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label={gt`Scroll left`}
            onClick={() => scroll(-1)}
          >
            <ChevronLeftIcon className="size-3.5" />
          </Button>
        </div>
      ) : null}
      <TooltipScrollDismissArea className="h-full min-w-0 flex-1">
        <div
          ref={scrollRef}
          role="tablist"
          aria-label={gt`Session tab bar`}
          onWheel={handleWheel}
          className={cn(
            "flex h-full items-center gap-0.5 overflow-x-auto overflow-y-hidden overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
            "[&>[aria-selected=false]:not(:hover)+[aria-selected=false]:not(:hover)]:before:block",
          )}
        >
          {tabs.map((entry, index) => {
            const tabKey = scopedThreadKey(entry.threadRef);
            return (
              <SessionTabItem
                key={tabKey}
                threadRef={entry.threadRef}
                tabKey={tabKey}
                isActive={tabKey === activeKey}
                preview={entry.preview === true}
                index={index}
                total={tabs.length}
                dragging={draggingKey === tabKey}
                dropEdge={drop?.key === tabKey ? drop.edge : null}
                providerEntryByInstanceId={
                  providerEntriesByEnvironment.get(entry.threadRef.environmentId) ??
                  EMPTY_PROVIDER_ENTRIES
                }
                onSelect={handleSelect}
                onClose={handleClose}
                onAutoPrune={removeTab}
                onDragStartKey={setDraggingKey}
                onDragOverKey={handleDragOverKey}
                onDropKey={handleDropKey}
                onDragEnd={finishDrag}
              />
            );
          })}
        </div>
      </TooltipScrollDismissArea>
      {right ? (
        <div className="absolute right-0 z-10 flex h-full items-center bg-linear-to-l from-background from-60% to-transparent ps-3">
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label={gt`Scroll right`}
            onClick={() => scroll(1)}
          >
            <ChevronRightIcon className="size-3.5" />
          </Button>
        </div>
      ) : null}
    </div>
  );
});
