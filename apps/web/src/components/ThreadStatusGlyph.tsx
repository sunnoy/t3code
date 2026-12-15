import { ClockIcon, WifiOffIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import type { ThreadStatusPill } from "./Sidebar.logic";

const DISC_GLYPH_PATHS = {
  attention: "M8 3.6v5.2M8 12v.2",
  failed: "M5 5l6 6M11 5l-6 6",
  completed: "M4 8.4l2.7 2.7L12 5.5",
} as const;

/**
 * A thread's status by shape as well as color. Beside a colored instance badge, color alone is
 * easy to misread. Decorative: callers name the status.
 */
export function ThreadStatusGlyph(props: { status: ThreadStatusPill; className?: string }) {
  const { kind, glyphClass } = props.status;
  const className = cn("size-3.25 shrink-0", glyphClass, props.className);
  switch (kind) {
    case "working":
      return (
        <span
          ref={observeVisibleAnimation}
          aria-hidden
          data-status-glyph={kind}
          className={cn(
            "box-border rounded-full border-2 border-current/25 border-e-current border-t-current motion-safe:visible-animate-spin-stepped",
            className,
          )}
        />
      );
    case "waiting":
      return <ClockIcon aria-hidden data-status-glyph={kind} className={className} />;
    case "offline":
      return <WifiOffIcon aria-hidden data-status-glyph={kind} className={className} />;
    case "attention":
    case "failed":
    case "completed":
      return (
        <svg aria-hidden data-status-glyph={kind} viewBox="0 0 16 16" className={className}>
          <circle cx="8" cy="8" r="8" fill="currentColor" />
          <path
            d={DISC_GLYPH_PATHS[kind]}
            className="stroke-background"
            fill="none"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
  }
}
