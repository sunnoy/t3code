import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import {
  memo,
  startTransition,
  useEffect,
  useRef,
  useState,
  type WheelEvent as ReactWheelEvent,
} from "react";

import { deferBackgroundCacheWrites } from "~/connection/cacheWriteDeferral";
import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useSessionTabsStore } from "~/sessionTabsStore";
import { useHiddenThreadKeys } from "~/state/entities";
import { environmentThreadResumeCacheAtom } from "~/state/threads";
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
// Hold in-memory resume snapshots (without background streams) for recently visited open tabs
// so switching back after >5 min avoids IndexedDB and full-snapshot round-trips.
const MAX_RETAINED_SESSION_TAB_CACHES = 4;

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function schedulePostPaint(run: () => void): () => void {
  let cancelled = false;
  let frameId: number | null = null;
  let timerId: ReturnType<typeof globalThis.setTimeout> | null = null;
  const dispatch = () => {
    timerId = null;
    if (cancelled) return;
    run();
  };
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    // rAF fires before paint; yielding to a macrotask inside rAF lets the browser
    // paint the optimistic active-tab highlight before TanStack Router swaps ChatView.
    frameId = window.requestAnimationFrame(() => {
      frameId = null;
      if (cancelled) return;
      timerId = globalThis.setTimeout(dispatch, 0);
    });
  } else {
    timerId = globalThis.setTimeout(dispatch, 0);
  }
  return () => {
    cancelled = true;
    if (frameId !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(frameId);
      frameId = null;
    }
    if (timerId !== null) {
      globalThis.clearTimeout(timerId);
      timerId = null;
    }
  };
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
  const [pendingSwitch, setPendingSwitch] = useState<{
    seq: number;
    fromKey: string | null;
    toKey: string;
  } | null>(null);
  const navSeqRef = useRef(0);
  const inFlightNavSeqRef = useRef<number | null>(null);
  const pendingNavCancelRef = useRef<(() => void) | null>(null);
  const recentTabKeysRef = useRef<string[]>([]);
  const retainedCachesRef = useRef<Map<string, () => void>>(new Map());

  const activeKey = activeThreadRef ? scopedThreadKey(activeThreadRef) : null;

  const activeTabKey = tabs.some(({ threadRef }) => scopedThreadKey(threadRef) === activeKey)
    ? activeKey
    : null;
  const displayActiveKey =
    pendingSwitch !== null &&
    pendingSwitch.fromKey === activeKey &&
    tabs.some(({ threadRef }) => scopedThreadKey(threadRef) === pendingSwitch.toKey)
      ? pendingSwitch.toKey
      : activeKey;

  const hasTabs = tabs.length > 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retains resume-cache atoms for the most recently used open tabs without keeping background streams open
  useEffect(() => {
    const openByKey = new Map(
      tabs.map((entry) => [scopedThreadKey(entry.threadRef), entry.threadRef]),
    );
    const nextRecent = recentTabKeysRef.current.filter((key) => openByKey.has(key));
    if (activeTabKey && openByKey.has(activeTabKey)) {
      const idx = nextRecent.indexOf(activeTabKey);
      if (idx >= 0) nextRecent.splice(idx, 1);
      nextRecent.unshift(activeTabKey);
    }
    recentTabKeysRef.current = nextRecent;
    const desiredKeys = new Set(nextRecent.slice(0, MAX_RETAINED_SESSION_TAB_CACHES));
    const retained = retainedCachesRef.current;
    for (const [key, release] of retained) {
      if (!desiredKeys.has(key)) {
        release();
        retained.delete(key);
      }
    }
    for (const key of desiredKeys) {
      if (retained.has(key)) continue;
      const ref = openByKey.get(key);
      if (!ref) continue;
      retained.set(
        key,
        appAtomRegistry.mount(environmentThreadResumeCacheAtom(ref.environmentId, ref.threadId)),
      );
    }
  }, [tabs, activeTabKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases retained resume-cache mounts and cancels any scheduled navigation when the tab bar unmounts
  useEffect(
    () => () => {
      pendingNavCancelRef.current?.();
      pendingNavCancelRef.current = null;
      for (const release of retainedCachesRef.current.values()) release();
      retainedCachesRef.current.clear();
    },
    [],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- defers heavy IndexedDB cache writes across route switches and debounces localStorage persistence while flushing on pagehide
  useEffect(() => {
    if (!activeTabKey) return;
    deferBackgroundCacheWrites();
    let flushed = false;
    const flush = () => {
      if (flushed) return;
      flushed = true;
      useSessionTabsStore.getState().rememberActive(activeTabKey);
    };
    const timer = window.setTimeout(flush, 250);
    window.addEventListener("pagehide", flush);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pagehide", flush);
    };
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
  }, [hasTabs, tabs, displayActiveKey]);
  const scroll = (direction: number) => {
    const el = scrollRef.current;
    if (el) el.scrollBy({ left: direction * el.clientWidth * 0.75 });
  };

  const cancelScheduledNavigation = () => {
    const cancel = pendingNavCancelRef.current;
    if (cancel !== null) {
      pendingNavCancelRef.current = null;
      cancel();
    }
  };

  const scheduleNavigation = (ref: ScopedThreadRef) => {
    const targetKey = scopedThreadKey(ref);
    deferBackgroundCacheWrites();
    cancelScheduledNavigation();
    if (targetKey === activeKey && inFlightNavSeqRef.current === null) {
      navSeqRef.current += 1;
      setPendingSwitch(null);
      return;
    }
    const seq = ++navSeqRef.current;
    setPendingSwitch({ seq, fromKey: activeKey, toKey: targetKey });
    pendingNavCancelRef.current = schedulePostPaint(() => {
      pendingNavCancelRef.current = null;
      if (navSeqRef.current !== seq) return;
      inFlightNavSeqRef.current = seq;
      startTransition(() => {
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(ref),
        }).finally(() => {
          if (inFlightNavSeqRef.current === seq) inFlightNavSeqRef.current = null;
          if (navSeqRef.current === seq) setPendingSwitch(null);
        });
      });
    });
  };

  // Stable callbacks keep memoized SessionTabItem rows from re-rendering across tab switches.
  const handleSelect = useStableCallback((ref: ScopedThreadRef) => {
    const targetKey = scopedThreadKey(ref);
    if (targetKey === activeKey && pendingSwitch === null && inFlightNavSeqRef.current === null) {
      return;
    }
    scheduleNavigation(ref);
  });

  const handleClose = useStableCallback((ref: ScopedThreadRef, _wasActive: boolean) => {
    const currentTabs = tabs;
    const targetKey = scopedThreadKey(ref);
    const idx = currentTabs.findIndex((entry) => scopedThreadKey(entry.threadRef) === targetKey);
    const wasActualActive = targetKey === activeKey;
    const wasPendingTarget = pendingSwitch?.toKey === targetKey;
    if (wasPendingTarget) {
      cancelScheduledNavigation();
      navSeqRef.current += 1;
      setPendingSwitch(null);
    }
    removeTab(ref);
    if (!(wasActualActive || wasPendingTarget) || idx < 0) return;
    const remaining = currentTabs.filter((entry) => scopedThreadKey(entry.threadRef) !== targetKey);
    const next = remaining[idx] ?? remaining[idx - 1];
    if (next) {
      scheduleNavigation(next.threadRef);
    }
  });

  const finishDrag = useStableCallback(() => {
    setDraggingKey(null);
    setDrop(null);
  });
  // Outside the map, so a tab switch re-renders only the two tabs whose props change.
  const handleDragOverKey = useStableCallback((key: string | null, edge?: "before" | "after") => {
    if (!draggingKey || key === draggingKey || !key || !edge) setDrop(null);
    else
      setDrop((current) =>
        current?.key === key && current.edge === edge ? current : { key, edge },
      );
  });
  const handleDropKey = useStableCallback((targetKey: string, edge: "before" | "after") => {
    if (draggingKey) reorderTab(draggingKey, targetKey, edge);
    finishDrag();
  });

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
      const currentIndex = displayActiveKey
        ? tabs.findIndex((entry) => scopedThreadKey(entry.threadRef) === displayActiveKey)
        : -1;
      const nextIndex = currentIndex < 0 ? 0 : (currentIndex + delta + tabs.length) % tabs.length;
      const nextTab = tabs[nextIndex];
      if (!nextTab) return;
      event.preventDefault();
      handleSelect(nextTab.threadRef);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [tabs, displayActiveKey, handleSelect]);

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
                isActive={tabKey === displayActiveKey}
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
