import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  hasSessionTab,
  isSessionTabAutoPruned,
  sanitizeSessionTabs,
  useSessionTabsStore,
} from "./sessionTabsStore";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const ref1 = scopeThreadRef(envA, ThreadId.make("thread-1"));
const ref2 = scopeThreadRef(envA, ThreadId.make("thread-2"));
const ref3 = scopeThreadRef(envB, ThreadId.make("thread-3"));

describe("sessionTabsStore", () => {
  beforeEach(() => {
    useSessionTabsStore.getState().clearTabs();
  });

  it("adds unique tabs across environments and toggles cleanly", () => {
    const store = useSessionTabsStore.getState();
    store.addTab(ref1);
    store.addTab(ref1);
    store.addTab(ref2);
    store.addTab(ref3);

    expect(useSessionTabsStore.getState().tabs.map((t) => scopedThreadKey(t.threadRef))).toEqual([
      scopedThreadKey(ref1),
      scopedThreadKey(ref2),
      scopedThreadKey(ref3),
    ]);
    expect(hasSessionTab(useSessionTabsStore.getState().tabs, ref2)).toBe(true);

    expect(useSessionTabsStore.getState().toggleTab(ref2)).toBe(false);
    expect(hasSessionTab(useSessionTabsStore.getState().tabs, ref2)).toBe(false);
    expect(useSessionTabsStore.getState().toggleTab(ref2)).toBe(true);
    expect(useSessionTabsStore.getState().tabs.at(-1)?.threadRef).toEqual(ref2);
  });

  it("reorders, moves to start, closes right, and closes others", () => {
    const store = useSessionTabsStore.getState();
    store.addTab(ref1);
    store.addTab(ref2);
    store.addTab(ref3);

    store.reorderTab(scopedThreadKey(ref3), scopedThreadKey(ref1), "before");
    expect(useSessionTabsStore.getState().tabs.map((t) => scopedThreadKey(t.threadRef))).toEqual([
      scopedThreadKey(ref3),
      scopedThreadKey(ref1),
      scopedThreadKey(ref2),
    ]);

    store.moveTabToStart(scopedThreadKey(ref2));
    expect(useSessionTabsStore.getState().tabs.map((t) => scopedThreadKey(t.threadRef))).toEqual([
      scopedThreadKey(ref2),
      scopedThreadKey(ref3),
      scopedThreadKey(ref1),
    ]);

    store.closeTabsToRight(scopedThreadKey(ref3));
    expect(useSessionTabsStore.getState().tabs.map((t) => scopedThreadKey(t.threadRef))).toEqual([
      scopedThreadKey(ref2),
      scopedThreadKey(ref3),
    ]);

    store.closeOtherTabs(scopedThreadKey(ref3));
    expect(useSessionTabsStore.getState().tabs.map((t) => scopedThreadKey(t.threadRef))).toEqual([
      scopedThreadKey(ref3),
    ]);
  });

  it("batch removes keys and sanitizes invalid persisted entries", () => {
    const store = useSessionTabsStore.getState();
    store.addTab(ref1);
    store.addTab(ref2);
    store.addTab(ref3);
    store.removeTabsByKeys([scopedThreadKey(ref1), scopedThreadKey(ref3)]);
    expect(useSessionTabsStore.getState().tabs.map((t) => scopedThreadKey(t.threadRef))).toEqual([
      scopedThreadKey(ref2),
    ]);

    const cleaned = sanitizeSessionTabs([
      null,
      { threadRef: { bad: true } },
      { threadRef: ref1 },
      { threadRef: ref1 },
      { threadRef: ref2 },
    ]);
    expect(cleaned.map((t) => scopedThreadKey(t.threadRef))).toEqual([
      scopedThreadKey(ref1),
      scopedThreadKey(ref2),
    ]);
  });

  it("replaces only the preview, keeping existing tabs and their order", () => {
    const store = useSessionTabsStore.getState();
    store.addTab(ref1);
    store.previewTab(ref2);
    store.previewTab(ref1);
    store.previewTab(ref3);
    store.keepTab(ref2);
    expect(useSessionTabsStore.getState().tabs).toEqual([
      { threadRef: ref1 },
      { threadRef: ref3, preview: true },
    ]);
    expect(sanitizeSessionTabs(useSessionTabsStore.getState().tabs)).toEqual(
      useSessionTabsStore.getState().tabs,
    );
    store.keepTab(ref3);
    store.previewTab(ref2);
    expect(useSessionTabsStore.getState().tabs).toEqual([
      { threadRef: ref1 },
      { threadRef: ref3 },
      { threadRef: ref2, preview: true },
    ]);
  });

  it("restores permanent tabs and the replaceable slot in order after a cold start", async () => {
    const store = useSessionTabsStore.getState();
    store.addTab(ref1);
    store.previewTab(ref2);
    store.rememberActive(scopedThreadKey(ref2));
    const { storage, name } = useSessionTabsStore.persist.getOptions();
    const snapshot = await storage!.getItem(name!);
    expect(snapshot?.state).toEqual({
      tabs: [{ threadRef: ref1 }, { threadRef: ref2, preview: true }],
      lastActiveKey: scopedThreadKey(ref2),
    });
    store.clearTabs();
    await storage!.setItem(name!, snapshot!);
    await useSessionTabsStore.persist.rehydrate();
    expect(useSessionTabsStore.getState().lastActiveKey).toBe(scopedThreadKey(ref2));
    store.previewTab(ref3);
    expect(useSessionTabsStore.getState().tabs).toEqual([
      { threadRef: ref1 },
      { threadRef: ref3, preview: true },
    ]);
  });

  it("does not reopen a closed preview on a late send or confuse same IDs across machines", () => {
    const store = useSessionTabsStore.getState();
    const remote = scopeThreadRef(envB, ref1.threadId);
    store.previewTab(remote);
    store.keepTab(ref1);
    expect(useSessionTabsStore.getState().tabs[0]?.preview).toBe(true);
    store.removeTab(remote);
    store.keepTab(remote);
    expect(useSessionTabsStore.getState().tabs).toEqual([]);
  });

  it("keeps a dragged preview and inserts at the indicated edge in either direction", () => {
    const store = useSessionTabsStore.getState();
    store.addTab(ref1);
    store.previewTab(ref3);
    store.addTab(ref2);
    store.reorderTab(scopedThreadKey(ref3), scopedThreadKey(ref1), "after");
    store.reorderTab(scopedThreadKey(ref1), scopedThreadKey(ref2), "before");
    expect(useSessionTabsStore.getState().tabs).toEqual([
      { threadRef: ref3 },
      { threadRef: ref1 },
      { threadRef: ref2 },
    ]);
  });

  it("auto-prunes explicitly archived or settled threads", () => {
    expect(isSessionTabAutoPruned({ archivedAt: null, settledOverride: null })).toBe(false);
    expect(isSessionTabAutoPruned({ deletedAt: "2026-12-14T00:00:00Z" })).toBe(true);
    expect(isSessionTabAutoPruned({ archivedAt: null, settledOverride: "active" })).toBe(false);
    expect(
      isSessionTabAutoPruned({ archivedAt: "2026-12-14T00:00:00Z", settledOverride: null }),
    ).toBe(true);
    expect(isSessionTabAutoPruned({ archivedAt: null, settledOverride: "settled" })).toBe(true);
  });
});
