import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";

import { cn } from "~/lib/utils";
import { useSessionTabsStore } from "~/sessionTabsStore";
import type { SidebarThreadSummary } from "~/types";

/** Marks a row open in the tab bar with a neutral rail. Dashes mean a temporary preview tab. */
export function SessionTabMark(props: { readonly thread: SidebarThreadSummary }) {
  const { thread } = props;
  const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const tab = useSessionTabsStore((state) =>
    state.tabs.find((entry) => scopedThreadKey(entry.threadRef) === key),
  );
  if (!tab) return null;
  return (
    <span
      aria-hidden
      data-session-tab-mark={tab.preview ? "preview" : "kept"}
      className={cn(
        "pointer-events-none absolute start-0.5 top-1/2 h-5 w-0.5 -translate-y-1/2",
        tab.preview
          ? "bg-sidebar-foreground/25 [mask-image:repeating-linear-gradient(black_0_0.3125rem,transparent_0.3125rem_0.5rem)]"
          : "rounded-full bg-sidebar-foreground/35",
      )}
    />
  );
}
