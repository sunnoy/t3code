const DEFAULT_DEFERRAL_MS = 2_500;

let interactionDeferredUntilMs = 0;
const listeners = new Set<() => void>();

/**
 * Postpones background IndexedDB cache encoding/writes so rapid UI interactions
 * (such as switching session tabs) do not contend with Schema JSON serialization
 * on the renderer main thread or LevelDB blob writes in the Electron main process.
 */
export function deferBackgroundCacheWrites(durationMs = DEFAULT_DEFERRAL_MS): void {
  const deadline = Date.now() + Math.max(0, durationMs);
  if (deadline > interactionDeferredUntilMs) {
    interactionDeferredUntilMs = deadline;
  }
  for (const listener of listeners) {
    listener();
  }
}

export function remainingBackgroundCacheDeferralMs(nowMs = Date.now()): number {
  return Math.max(0, interactionDeferredUntilMs - nowMs);
}

export function subscribeBackgroundCacheDeferral(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test-only reset for the module-level interaction deferral deadline. */
export function resetBackgroundCacheDeferralForTests(): void {
  interactionDeferredUntilMs = 0;
}
