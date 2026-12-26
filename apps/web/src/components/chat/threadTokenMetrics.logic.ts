import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderThreadId, ProviderTurnId } from "@t3tools/contracts/baseSchemas";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type { ThreadStructureTurnItem } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";

export interface ThreadTokenMetricsSource {
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly turnItems: ReadonlyArray<ThreadStructureTurnItem>;
  readonly activeProviderThreadId: ProviderThreadId | null;
}

export interface ThreadTokenMetrics {
  readonly cacheHitPercent: number | null;
  readonly tokensPerSecond: number | null;
  readonly speedFillPercent: number | null;
  readonly isLive: boolean;
  /** Set when a turn is actively running but has not yet reported outputTokens. */
  readonly liveEstimateTurnId: ProviderTurnId | null;
}

const SPEED_BAR_MAX_TOKENS_PER_SECOND = 120;
const MIN_EFFECTIVE_DURATION_MS = 300;
const MIN_ESTIMATED_STREAM_TOKENS = 8;

/** Item types that represent tool execution or waiting rather than model token generation. */
const NON_GENERATION_ITEM_TYPES: ReadonlySet<ThreadStructureTurnItem["type"]> = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
  "approval_request",
  "user_input_request",
  "compaction",
  "handoff",
]);

function dateTimeMs(value: DateTime.Utc | null | undefined): number | null {
  if (value == null) return null;
  const ms = DateTime.toEpochMillis(value);
  return Number.isFinite(ms) ? ms : null;
}

function mergeIntervalDurationMs(
  intervals: ReadonlyArray<readonly [number, number]>,
  minMs: number,
  maxMs: number,
): number {
  const clamped: Array<readonly [number, number]> = [];
  for (const [rawStart, rawEnd] of intervals) {
    const start = Math.max(minMs, rawStart);
    const end = Math.min(maxMs, rawEnd);
    if (end > start) {
      clamped.push([start, end]);
    }
  }
  if (clamped.length === 0) return 0;
  clamped.sort((a, b) => a[0] - b[0]);

  let total = 0;
  let currentStart = clamped[0]![0];
  let currentEnd = clamped[0]![1];
  for (let i = 1; i < clamped.length; i += 1) {
    const [start, end] = clamped[i]!;
    if (start <= currentEnd) {
      if (end > currentEnd) currentEnd = end;
    } else {
      total += currentEnd - currentStart;
      currentStart = start;
      currentEnd = end;
    }
  }
  total += currentEnd - currentStart;
  return total;
}

function computeEffectiveGenerationMs(
  turnId: ProviderTurnId,
  startedMs: number,
  endedMs: number,
  turnItems: ReadonlyArray<ThreadStructureTurnItem>,
  fallbackEndMs: number,
): number {
  const totalMs = endedMs - startedMs;
  if (totalMs <= 0) return 0;

  const toolIntervals: Array<readonly [number, number]> = [];
  for (const item of turnItems) {
    if (item.providerTurnId !== turnId) continue;
    if (!NON_GENERATION_ITEM_TYPES.has(item.type)) continue;
    const itemStart = dateTimeMs(item.startedAt);
    if (itemStart === null) continue;
    const itemEnd = dateTimeMs(item.completedAt) ?? fallbackEndMs;
    if (itemEnd > itemStart) {
      toolIntervals.push([itemStart, itemEnd]);
    }
  }

  const toolMs = mergeIntervalDurationMs(toolIntervals, startedMs, endedMs);
  const netMs = totalMs - toolMs;
  // If tool timestamps swallow almost the entire span (e.g. clock skew), fall back to turn span.
  return netMs >= MIN_EFFECTIVE_DURATION_MS ? netMs : totalMs;
}

function isCjkCodePoint(code: number): boolean {
  return (
    (code >= 0x3400 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x3000 && code <= 0x30ff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

/** Lightweight streaming token estimate used only while a provider has not pushed outputTokens yet. */
export function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0;
  let cjkCount = 0;
  let otherCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (isCjkCodePoint(code)) {
      cjkCount += 1;
    } else {
      otherCount += 1;
    }
  }
  return Math.round(cjkCount * 0.7 + otherCount * 0.25);
}

export function estimateTurnStreamedTokens(
  turnId: ProviderTurnId,
  visibleItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): number {
  let total = 0;
  for (const entry of visibleItems) {
    const { item } = entry;
    if (item.providerTurnId !== turnId) continue;
    if (item.type === "assistant_message" || item.type === "reasoning") {
      total += estimateTextTokens(item.text);
    }
  }
  return total;
}

function extractCacheHitPercent(turn: OrchestrationV2ProviderTurn): number | null {
  const perTurn = turn.turnTokenUsage;
  if (
    perTurn !== undefined &&
    perTurn.inputTokens !== undefined &&
    perTurn.inputTokens > 0 &&
    perTurn.cachedInputTokens !== undefined
  ) {
    return Math.round(
      Math.min(100, Math.max(0, (perTurn.cachedInputTokens / perTurn.inputTokens) * 100)),
    );
  }
  const live = turn.tokenUsage;
  if (
    live !== undefined &&
    live.inputTokens !== undefined &&
    live.inputTokens > 0 &&
    live.cachedInputTokens !== undefined
  ) {
    return Math.round(
      Math.min(100, Math.max(0, (live.cachedInputTokens / live.inputTokens) * 100)),
    );
  }
  return null;
}

function extractReportedOutputTokens(turn: OrchestrationV2ProviderTurn): number | null {
  const perTurn = turn.turnTokenUsage?.outputTokens;
  if (perTurn !== undefined && perTurn > 0) return perTurn;
  const live = turn.tokenUsage?.outputTokens;
  if (live !== undefined && live > 0) return live;
  return null;
}

function roundTokensPerSecond(raw: number): number | null {
  if (!Number.isFinite(raw) || raw <= 0) return null;
  if (raw >= 10) return Math.round(raw);
  const rounded = Math.round(raw * 10) / 10;
  return rounded > 0 ? rounded : null;
}

function toSpeedFillPercent(tokensPerSecond: number | null): number | null {
  if (tokensPerSecond === null) return null;
  return Math.max(
    4,
    Math.min(100, Math.round((tokensPerSecond / SPEED_BAR_MAX_TOKENS_PER_SECOND) * 100)),
  );
}

export function findRunningProviderTurn(
  source: ThreadTokenMetricsSource | null | undefined,
): OrchestrationV2ProviderTurn | null {
  if (!source) return null;
  for (let i = source.providerTurns.length - 1; i >= 0; i -= 1) {
    const turn = source.providerTurns[i]!;
    if (
      source.activeProviderThreadId !== null &&
      turn.providerThreadId !== source.activeProviderThreadId
    ) {
      continue;
    }
    if (turn.status === "running") return turn;
  }
  return null;
}

export function deriveThreadTokenMetrics(input: {
  readonly source: ThreadTokenMetricsSource | null | undefined;
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly nowMs: number;
  readonly streamedOutputTokensOverride?: number | null;
}): ThreadTokenMetrics {
  const { source, contextWindow, nowMs, streamedOutputTokensOverride = null } = input;
  const candidates = source
    ? source.activeProviderThreadId !== null
      ? source.providerTurns.filter(
          (turn) => turn.providerThreadId === source.activeProviderThreadId,
        )
      : source.providerTurns
    : [];
  const turnItems = source?.turnItems ?? [];

  let cacheHitPercent: number | null = null;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const hit = extractCacheHitPercent(candidates[i]!);
    if (hit !== null) {
      cacheHitPercent = hit;
      break;
    }
  }
  if (
    cacheHitPercent === null &&
    contextWindow !== null &&
    contextWindow.inputTokens != null &&
    contextWindow.inputTokens > 0 &&
    contextWindow.cachedInputTokens != null
  ) {
    cacheHitPercent = Math.round(
      Math.min(
        100,
        Math.max(0, (contextWindow.cachedInputTokens / contextWindow.inputTokens) * 100),
      ),
    );
  }

  // Prefer active running turn for live speed when available.
  const runningTurn = candidates.findLast((turn) => turn.status === "running") ?? null;
  if (runningTurn !== null) {
    const startedMs = dateTimeMs(runningTurn.startedAt);
    const reportedOutput = extractReportedOutputTokens(runningTurn);
    const liveEstimateTurnId = reportedOutput === null ? runningTurn.id : null;
    const outputTokens =
      reportedOutput ??
      (streamedOutputTokensOverride !== null &&
      streamedOutputTokensOverride >= MIN_ESTIMATED_STREAM_TOKENS
        ? streamedOutputTokensOverride
        : null);

    if (startedMs !== null && outputTokens !== null) {
      const effectiveMs = computeEffectiveGenerationMs(
        runningTurn.id,
        startedMs,
        Math.max(startedMs, nowMs),
        turnItems,
        nowMs,
      );
      if (effectiveMs >= MIN_EFFECTIVE_DURATION_MS) {
        const tokensPerSecond = roundTokensPerSecond(outputTokens / (effectiveMs / 1_000));
        return {
          cacheHitPercent,
          tokensPerSecond,
          speedFillPercent: toSpeedFillPercent(tokensPerSecond),
          isLive: true,
          liveEstimateTurnId,
        };
      }
    }

    // While running turn is warming up, fall back to the previous completed turn's speed if any.
    const previousCompleted = deriveLatestCompletedSpeed(candidates, turnItems);
    return {
      cacheHitPercent,
      tokensPerSecond: previousCompleted,
      speedFillPercent: toSpeedFillPercent(previousCompleted),
      isLive: previousCompleted !== null,
      liveEstimateTurnId,
    };
  }

  const completedSpeed = deriveLatestCompletedSpeed(candidates, turnItems);
  return {
    cacheHitPercent,
    tokensPerSecond: completedSpeed,
    speedFillPercent: toSpeedFillPercent(completedSpeed),
    isLive: false,
    liveEstimateTurnId: null,
  };
}

function deriveLatestCompletedSpeed(
  candidates: ReadonlyArray<OrchestrationV2ProviderTurn>,
  turnItems: ReadonlyArray<ThreadStructureTurnItem>,
): number | null {
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const turn = candidates[i]!;
    if (turn.status === "running" || turn.status === "pending") continue;
    const outputTokens = extractReportedOutputTokens(turn);
    if (outputTokens === null) continue;
    const startedMs = dateTimeMs(turn.startedAt);
    const completedMs = dateTimeMs(turn.completedAt);
    if (startedMs === null || completedMs === null || completedMs <= startedMs) continue;
    const effectiveMs = computeEffectiveGenerationMs(
      turn.id,
      startedMs,
      completedMs,
      turnItems,
      completedMs,
    );
    if (effectiveMs < MIN_EFFECTIVE_DURATION_MS) continue;
    const speed = roundTokensPerSecond(outputTokens / (effectiveMs / 1_000));
    if (speed !== null) return speed;
  }
  return null;
}

export function formatTokenSpeed(tokensPerSecond: number, locale?: string): string {
  const formatted = tokensPerSecond.toLocaleString(locale, {
    maximumFractionDigits: tokensPerSecond < 10 ? 1 : 0,
  });
  return `${formatted} tok/s`;
}
