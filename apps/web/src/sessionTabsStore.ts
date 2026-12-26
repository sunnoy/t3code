import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import type * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "./lib/storage";

const SESSION_TABS_STORAGE_KEY = "t3code:session-tabs:v1";

interface SessionTabEntry {
  readonly threadRef: ScopedThreadRef;
  readonly preview?: true;
}

interface SessionTabsStoreState {
  tabs: SessionTabEntry[];
  lastActiveKey: string | null;
  rememberActive: (key: string) => void;
  previewTab: (threadRef: ScopedThreadRef) => void;
  keepTab: (threadRef: ScopedThreadRef) => void;
  addTab: (threadRef: ScopedThreadRef) => void;
  removeTab: (threadRef: ScopedThreadRef) => void;
  removeTabsByKeys: (keys: ReadonlyArray<string>) => void;
  toggleTab: (threadRef: ScopedThreadRef) => boolean;
  reorderTab: (fromKey: string, toKey: string, edge: "before" | "after") => void;
  moveTabToStart: (key: string) => void;
  closeOtherTabs: (keepKey: string) => void;
  closeTabsToRight: (fromKey: string) => void;
  clearTabs: () => void;
}

const isThreadRef = Schema.is(ScopedThreadRef);

export function sanitizeSessionTabs(raw: unknown): SessionTabEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: SessionTabEntry[] = [];
  let hasPreview = false;
  for (const item of raw) {
    const candidate = item as SessionTabEntry | null;
    if (!candidate || !isThreadRef(candidate.threadRef)) continue;
    const key = scopedThreadKey(candidate.threadRef);
    if (seen.has(key)) continue;
    seen.add(key);
    // Old v1 snapshots contain only permanent entries. Never discard a valid tab on restore.
    if (candidate.preview === true && !hasPreview) {
      hasPreview = true;
      result.push({ threadRef: candidate.threadRef, preview: true });
    } else {
      result.push({ threadRef: candidate.threadRef });
    }
  }
  return result;
}

export function hasSessionTab(
  tabs: ReadonlyArray<SessionTabEntry>,
  threadRef: ScopedThreadRef | null,
): boolean {
  if (threadRef === null) return false;
  const target = scopedThreadKey(threadRef);
  return tabs.some((entry) => scopedThreadKey(entry.threadRef) === target);
}

/**
 * Removes a tab automatically once the user explicitly archives or settles the thread.
 * Idle auto-settlement alone does not evict a manually pinned tab.
 */
export function isSessionTabAutoPruned(shell: {
  readonly archivedAt?: string | DateTime.Utc | null;
  readonly deletedAt?: string | DateTime.Utc | null;
  readonly settledOverride?: string | null;
}): boolean {
  return shell.archivedAt != null || shell.deletedAt != null || shell.settledOverride === "settled";
}

export const useSessionTabsStore = create<SessionTabsStoreState>()(
  persist(
    (set, get) => ({
      tabs: [],
      lastActiveKey: null,
      rememberActive: (key) => {
        const { tabs, lastActiveKey } = get();
        if (key !== lastActiveKey && tabs.some((tab) => scopedThreadKey(tab.threadRef) === key)) {
          set({ lastActiveKey: key });
        }
      },
      previewTab: (threadRef) => {
        const { tabs } = get();
        if (hasSessionTab(tabs, threadRef)) return;
        const next = [...tabs];
        const index = next.findIndex((tab) => tab.preview);
        next[index < 0 ? next.length : index] = { threadRef, preview: true };
        set({ tabs: next });
      },
      keepTab: (threadRef) => {
        const { tabs } = get();
        const pending = tabs.find((tab) => tab.preview);
        if (!pending || scopedThreadKey(pending.threadRef) !== scopedThreadKey(threadRef)) return;
        set({ tabs: tabs.map((tab) => (tab === pending ? { threadRef } : tab)) });
      },
      addTab: (threadRef) => {
        const { tabs, keepTab } = get();
        if (hasSessionTab(tabs, threadRef)) return keepTab(threadRef);
        const next = [...tabs];
        next.splice(tabs.at(-1)?.preview ? tabs.length - 1 : tabs.length, 0, { threadRef });
        set({ tabs: next });
      },
      removeTab: (threadRef) =>
        set((state) => {
          const target = scopedThreadKey(threadRef);
          const next = state.tabs.filter((entry) => scopedThreadKey(entry.threadRef) !== target);
          return next.length === state.tabs.length ? state : { tabs: next };
        }),
      removeTabsByKeys: (keys) => {
        if (keys.length === 0) return;
        const drop = new Set(keys);
        set((state) => {
          const next = state.tabs.filter((entry) => !drop.has(scopedThreadKey(entry.threadRef)));
          return next.length === state.tabs.length ? state : { tabs: next };
        });
      },
      toggleTab: (threadRef) => {
        const exists = hasSessionTab(get().tabs, threadRef);
        if (exists) {
          get().removeTab(threadRef);
          return false;
        }
        get().addTab(threadRef);
        return true;
      },
      reorderTab: (fromKey, toKey, edge) => {
        if (fromKey === toKey) return;
        set((state) => {
          const fromIndex = state.tabs.findIndex(
            (entry) => scopedThreadKey(entry.threadRef) === fromKey,
          );
          const toIndex = state.tabs.findIndex(
            (entry) => scopedThreadKey(entry.threadRef) === toKey,
          );
          if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return state;
          const next = [...state.tabs];
          const [moved] = next.splice(fromIndex, 1);
          if (!moved) return state;
          const target = toIndex - (fromIndex < toIndex ? 1 : 0);
          next.splice(target + (edge === "after" ? 1 : 0), 0, { threadRef: moved.threadRef });
          return { tabs: next };
        });
      },
      moveTabToStart: (key) =>
        set((state) => {
          const index = state.tabs.findIndex((entry) => scopedThreadKey(entry.threadRef) === key);
          if (index <= 0) return state;
          const next = [...state.tabs];
          const [moved] = next.splice(index, 1);
          if (!moved) return state;
          next.unshift({ threadRef: moved.threadRef });
          return { tabs: next };
        }),
      closeOtherTabs: (keepKey) =>
        set((state) => {
          const next = state.tabs.filter((entry) => scopedThreadKey(entry.threadRef) === keepKey);
          return next.length === state.tabs.length ? state : { tabs: next };
        }),
      closeTabsToRight: (fromKey) =>
        set((state) => {
          const index = state.tabs.findIndex(
            (entry) => scopedThreadKey(entry.threadRef) === fromKey,
          );
          if (index < 0 || index === state.tabs.length - 1) return state;
          return { tabs: state.tabs.slice(0, index + 1) };
        }),
      clearTabs: () => set((state) => (state.tabs.length === 0 ? state : { tabs: [] })),
    }),
    {
      name: SESSION_TABS_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      // A preview survives reload but remains replaceable on the next sidebar click.
      partialize: ({ tabs, lastActiveKey }) => ({ tabs, lastActiveKey }),
      merge: (persisted, current) => {
        const record = persisted as { tabs?: unknown; lastActiveKey?: unknown } | undefined;
        const tabs = sanitizeSessionTabs(record?.tabs);
        return {
          ...current,
          tabs,
          lastActiveKey:
            typeof record?.lastActiveKey === "string" &&
            tabs.some((tab) => scopedThreadKey(tab.threadRef) === record.lastActiveKey)
              ? record.lastActiveKey
              : null,
        };
      },
    },
  ),
);

// Read the latest snapshot instead of replaying a possibly stale event. Rehydration does
// not write back, and routing stays local even when another window selects a different tab.
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  const reloadTabs = () => {
    void useSessionTabsStore.persist?.rehydrate();
  };
  const handleStorage = (event: StorageEvent) => {
    if (event.key === SESSION_TABS_STORAGE_KEY || event.key === null) reloadTabs();
  };
  const handlePageShow = (event: PageTransitionEvent) => {
    if (event.persisted) reloadTabs();
  };
  window.addEventListener("storage", handleStorage);
  window.addEventListener("pageshow", handlePageShow);
  import.meta.hot?.dispose(() => {
    window.removeEventListener("storage", handleStorage);
    window.removeEventListener("pageshow", handlePageShow);
  });
}

export function isThreadInSessionTabs(threadRef: ScopedThreadRef | null): boolean {
  return hasSessionTab(useSessionTabsStore.getState().tabs, threadRef);
}

export function toggleThreadInSessionTabs(threadRef: ScopedThreadRef): boolean {
  return useSessionTabsStore.getState().toggleTab(threadRef);
}
