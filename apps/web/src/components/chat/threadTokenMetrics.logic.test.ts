import {
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2ProviderTurn } from "@t3tools/contracts/orchestrationV2";
import type { ThreadStructureTurnItem } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveThreadTokenMetrics,
  estimateTextTokens,
  formatTokenSpeed,
} from "./threadTokenMetrics.logic";

const PT_A = ProviderThreadId.make("pt-a");
const PT_B = ProviderThreadId.make("pt-b");
const NODE_A = NodeId.make("node-a");

function utc(iso: string): DateTime.Utc {
  return DateTime.makeUnsafe(iso);
}

function makeTurn(
  overrides: Omit<Partial<OrchestrationV2ProviderTurn>, "id"> & {
    readonly id: string;
  },
): OrchestrationV2ProviderTurn {
  return {
    id: ProviderTurnId.make(overrides.id),
    providerThreadId: overrides.providerThreadId ?? PT_A,
    nodeId: NODE_A,
    runAttemptId: null,
    nativeTurnRef: null,
    ordinal: overrides.ordinal ?? 1,
    status: overrides.status ?? "completed",
    startedAt: overrides.startedAt ?? utc("2026-12-23T07:00:00.000Z"),
    completedAt: overrides.completedAt ?? utc("2026-12-23T07:01:00.000Z"),
    ...(overrides.tokenUsage ? { tokenUsage: overrides.tokenUsage } : {}),
    ...(overrides.turnTokenUsage ? { turnTokenUsage: overrides.turnTokenUsage } : {}),
  };
}

function makeToolItem(input: {
  readonly id: string;
  readonly turnId: string;
  readonly startedAt: string;
  readonly completedAt: string;
}): ThreadStructureTurnItem {
  return {
    id: TurnItemId.make(input.id),
    threadId: ThreadId.make("thread-a"),
    runId: null,
    nodeId: NODE_A,
    providerThreadId: PT_A,
    providerTurnId: ProviderTurnId.make(input.turnId),
    parentItemId: null,
    nativeItemRef: null,
    ordinal: 1,
    type: "dynamic_tool",
    status: "completed",
    startedAt: utc(input.startedAt),
    completedAt: utc(input.completedAt),
    updatedAt: utc(input.completedAt),
    toolName: "run_command",
    title: "Run command",
    input: null,
  };
}

describe("deriveThreadTokenMetrics", () => {
  it("computes cache hit rate and pure generation speed from turnTokenUsage (Antigravity/ACP)", () => {
    const turn = makeTurn({
      id: "turn-1",
      startedAt: utc("2026-12-23T07:00:00.000Z"),
      completedAt: utc("2026-12-23T07:01:40.000Z"), // 100s total
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 1_812_461,
        cachedInputTokens: 1_787_902,
        outputTokens: 4_000,
      },
    });
    // Overlapping tool calls spanning 00:10..01:10 (60s total tool wait) -> 40s pure generation
    const turnItems = [
      makeToolItem({
        id: "tool-1",
        turnId: "turn-1",
        startedAt: "2026-12-23T07:00:10.000Z",
        completedAt: "2026-12-23T07:00:50.000Z",
      }),
      makeToolItem({
        id: "tool-2",
        turnId: "turn-1",
        startedAt: "2026-12-23T07:00:30.000Z",
        completedAt: "2026-12-23T07:01:10.000Z",
      }),
    ];

    const result = deriveThreadTokenMetrics({
      source: { providerTurns: [turn], turnItems, activeProviderThreadId: PT_A },
      contextWindow: null,
      nowMs: Date.parse("2026-12-23T07:02:00.000Z"),
    });

    expect(result.cacheHitPercent).toBe(99);
    expect(result.tokensPerSecond).toBe(100);
    expect(result.speedFillPercent).toBe(83);
    expect(result.isLive).toBe(false);
    expect(result.liveEstimateTurnId).toBeNull();
  });

  it("ignores retired provider threads when activeProviderThreadId is set", () => {
    const oldTurn = makeTurn({
      id: "turn-old",
      providerThreadId: PT_B,
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 10_000,
        cachedInputTokens: 1_000,
        outputTokens: 1_200,
      },
    });

    const result = deriveThreadTokenMetrics({
      source: { providerTurns: [oldTurn], turnItems: [], activeProviderThreadId: PT_A },
      contextWindow: null,
      nowMs: Date.parse("2026-12-23T07:02:00.000Z"),
    });

    expect(result.cacheHitPercent).toBeNull();
    expect(result.tokensPerSecond).toBeNull();
  });

  it("computes live speed for running turn using streamed estimate when outputTokens not yet reported", () => {
    const runningTurn = makeTurn({
      id: "turn-live",
      status: "running",
      startedAt: utc("2026-12-23T07:00:00.000Z"),
      completedAt: null,
    });

    const result = deriveThreadTokenMetrics({
      source: { providerTurns: [runningTurn], turnItems: [], activeProviderThreadId: PT_A },
      contextWindow: null,
      nowMs: Date.parse("2026-12-23T07:00:10.000Z"),
      streamedOutputTokensOverride: 860,
    });

    expect(result.isLive).toBe(true);
    expect(result.liveEstimateTurnId).toBe(ProviderTurnId.make("turn-live"));
    expect(result.tokensPerSecond).toBe(86);
    expect(result.speedFillPercent).toBe(72);
  });

  it("uses reported live outputTokens on running turn without requesting text estimation", () => {
    const runningTurn = makeTurn({
      id: "turn-claude-live",
      status: "running",
      startedAt: utc("2026-12-23T07:00:00.000Z"),
      completedAt: null,
      tokenUsage: {
        usedTokens: 50_000,
        inputTokens: 49_000,
        cachedInputTokens: 39_200,
        outputTokens: 600,
        updatedAt: "2026-12-23T07:00:10.000Z",
      },
    });

    const result = deriveThreadTokenMetrics({
      source: { providerTurns: [runningTurn], turnItems: [], activeProviderThreadId: PT_A },
      contextWindow: null,
      nowMs: Date.parse("2026-12-23T07:00:10.000Z"),
    });

    expect(result.cacheHitPercent).toBe(80);
    expect(result.tokensPerSecond).toBe(60);
    expect(result.isLive).toBe(true);
    expect(result.liveEstimateTurnId).toBeNull();
  });

  it("estimates tokens for CJK and ASCII text and formats speed cleanly", () => {
    expect(estimateTextTokens("你好世界")).toBe(3);
    expect(estimateTextTokens("hello world test")).toBe(4);
    expect(formatTokenSpeed(86, "en-US")).toBe("86 tok/s");
    expect(formatTokenSpeed(8.4, "en-US")).toBe("8.4 tok/s");
  });
});
