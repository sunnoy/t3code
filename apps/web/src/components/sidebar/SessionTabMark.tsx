import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import type { CSSProperties } from "react";

import { cn } from "~/lib/utils";
import { useSessionTabsStore } from "~/sessionTabsStore";
import type { SidebarThreadSummary } from "~/types";
import type { SidebarProviderEntry } from "./SidebarThreadRow";

/** Marks a row open in the tab bar, in its instance badge's color. Dashes mean a temporary tab. */
export function SessionTabMark(props: {
  thread: SidebarThreadSummary;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
}) {
  const { thread } = props;
  const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const tab = useSessionTabsStore((state) =>
    state.tabs.find((entry) => scopedThreadKey(entry.threadRef) === key),
  );
  if (!tab) return null;
  const instanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  const accentColor = normalizeProviderAccentColor(
    props.providerEntryByInstanceId.get(instanceId)?.accentColor,
  );
  return (
    <span
      aria-hidden
      data-session-tab-mark={tab.preview ? "preview" : "kept"}
      className={cn(
        "pointer-events-none absolute start-0.5 top-1/2 h-6 w-0.75 -translate-y-1/2",
        // Darkened on light surfaces, where a bright accent such as yellow would vanish.
        accentColor ? "bg-(--tab-mark) light:bg-(--tab-mark-light)" : "bg-sidebar-foreground/80",
        tab.preview
          ? "[mask-image:repeating-linear-gradient(black_0_0.375rem,transparent_0.375rem_0.5625rem)]"
          : "rounded-full",
      )}
      style={
        accentColor
          ? ({
              "--tab-mark": accentColor,
              "--tab-mark-light": `color-mix(in oklab, ${accentColor} 65%, black)`,
            } as CSSProperties)
          : undefined
      }
    />
  );
}
