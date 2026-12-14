import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import type { CSSProperties } from "react";

/** The instance color shared by a sidebar row's tab mark and the active tab's underline. */
export function sessionTabAccent(value: string | undefined): {
  readonly className: string;
  readonly style?: CSSProperties;
} {
  const accentColor = normalizeProviderAccentColor(value);
  if (!accentColor) return { className: "bg-sidebar-foreground/80" };
  return {
    // Darkened on light surfaces, where a bright accent such as yellow would vanish.
    className: "bg-(--tab-mark) light:bg-(--tab-mark-light)",
    style: {
      "--tab-mark": accentColor,
      "--tab-mark-light": `color-mix(in oklab, ${accentColor} 65%, black)`,
    } as CSSProperties,
  };
}
