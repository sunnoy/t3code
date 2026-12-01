import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect, it } from "vite-plus/test";
import {
  ANTIGRAVITY_QUOTA_HOME,
  ANTIGRAVITY_QUOTA_PRINT_ARGS,
  antigravityQuotaSandboxCommand,
  parseAntigravityCliQuota,
  probeAntigravityCliQuota,
  quotaLoginNeedsSync,
  readAntigravityQuotaProcess,
} from "./antigravityCliQuota.ts";

const jsonReport = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: [
    "Gemini Models\tWeekly Limit Remaining\t79%\t2026-11-30T23:22:00Z",
    "Gemini Models\tFive Hour Limit Remaining\t82%\t2026-11-26T06:23:00Z",
    "Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z",
    "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
  ].join("\n"),
  duration_seconds: 0,
  num_turns: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  },
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.785,
              reset_time: "2026-11-30T23:22:00Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.82,
              reset_time: "2026-11-26T06:23:00Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
            },
            {
              id: "disabled-bucket",
              name: "Disabled",
              window: "5h",
              remaining_fraction: 0.5,
              disabled: true,
            },
          ],
        },
      ],
    },
  },
});

const encoder = new TextEncoder();

function makeChildHandle(input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly hangExit?: boolean;
}): ChildProcessSpawner.ChildProcessHandle {
  const stdout = input.stdout ? Stream.make(encoder.encode(input.stdout)) : Stream.empty;
  const stderr = input.stderr ? Stream.make(encoder.encode(input.stderr)) : Stream.empty;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    stdin: Sink.drain,
    stdout,
    stderr,
    all: Stream.merge(stdout, stderr),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    exitCode: input.hangExit
      ? Effect.never
      : Effect.succeed(ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
    isRunning: Effect.succeed(Boolean(input.hangExit)),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
  });
}

describe("Antigravity CLI quota report", () => {
  it("parses structured JSON quota groups with fractional precision and skips disabled/epoch resets", () => {
    const windows = parseAntigravityCliQuota(jsonReport);
    expect(windows).not.toBeNull();
    expect(
      windows!.map(({ id, label, kind, usedPercent, resetsAt, windowDurationMins }) => ({
        id,
        label,
        kind,
        usedPercent: Number(usedPercent.toFixed(2)),
        resetsAt,
        windowDurationMins,
      })),
    ).toEqual([
      {
        id: "gemini-weekly",
        label: "Gemini Models · Weekly",
        kind: "weekly",
        usedPercent: 21.5,
        resetsAt: "2026-11-30T23:22:00.000Z",
        windowDurationMins: 10_080,
      },
      {
        id: "gemini-5h",
        label: "Gemini Models · 5-hour",
        kind: "session",
        usedPercent: 18,
        resetsAt: "2026-11-26T06:23:00.000Z",
        windowDurationMins: 300,
      },
      {
        id: "3p-weekly",
        label: "Claude and GPT models · Weekly",
        kind: "weekly",
        usedPercent: 0,
        resetsAt: undefined,
        windowDurationMins: 10_080,
      },
      {
        id: "3p-5h",
        label: "Claude and GPT models · 5-hour",
        kind: "session",
        usedPercent: 0,
        resetsAt: undefined,
        windowDurationMins: 300,
      },
    ]);
  });

  it("falls back to TSV response lines when command.data is absent", () => {
    const tsvOnlyEnvelope = JSON.stringify({
      status: "SUCCESS",
      response: [
        "Gemini Models\tWeekly Limit Remaining\t79%\t2026-11-30T23:22:00Z",
        "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
      ].join("\n"),
    });
    expect(parseAntigravityCliQuota(tsvOnlyEnvelope)).toEqual([
      {
        id: "gemini-weekly",
        kind: "weekly",
        label: "Gemini Models · Weekly",
        usedPercent: 21,
        windowDurationMins: 10_080,
        resetsAt: "2026-11-30T23:22:00.000Z",
      },
      {
        id: "3p-5h",
        kind: "session",
        label: "Claude and GPT models · 5-hour",
        usedPercent: 0,
        windowDurationMins: 300,
      },
    ]);
  });

  it("distinguishes authentication errors from unrelated or invalid output", () => {
    expect(
      parseAntigravityCliQuota(
        JSON.stringify({ status: "ERROR", error: "authentication required: invalid_grant" }),
      ),
    ).toBeNull();
    expect(parseAntigravityCliQuota("Authentication required")).toBeNull();
    expect(parseAntigravityCliQuota(JSON.stringify({ status: "ERROR", error: "network" }))).toEqual(
      [],
    );
    expect(
      parseAntigravityCliQuota(
        JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [{ id: "bad", window: "5h", remaining_fraction: 1.5 }],
                },
              ],
            },
          },
        }),
      ),
    ).toEqual([]);
  });

  effectIt.effect(
    "aborts immediately when stderr prints an interactive authentication prompt",
    () =>
      Effect.gen(function* () {
        const child = makeChildHandle({
          stderr:
            "Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth\nWaiting for authentication (timeout 60s)...\n",
          hangExit: true,
        });
        expect(yield* readAntigravityQuotaProcess(child)).toBeNull();
      }),
  );

  effectIt.effect.each([
    { stdout: jsonReport, stderr: "", exitCode: 0, reason: undefined },
    {
      stdout: "",
      stderr: "Authentication required: refresh token has expired\n",
      exitCode: 1,
      reason: "unsupported",
    },
  ])(
    "probes the instance's persistent quota home in headless print mode, result $reason",
    ({ stdout, stderr, exitCode, reason }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-fixture-" });
        const acpDirectory = path.join(profileDirectory, "antigravity-acp");
        const loginPath = path.join(acpDirectory, "antigravity-oauth-token");
        yield* fs.makeDirectory(acpDirectory);
        yield* fs.writeFileString(loginPath, "synthetic-login");
        const cliDirectory = path.join(
          profileDirectory,
          ANTIGRAVITY_QUOTA_HOME,
          ".gemini",
          "antigravity-cli",
        );
        // A previous read left its installation and per-run logs behind.
        yield* fs.makeDirectory(path.join(cliDirectory, "log"), { recursive: true });
        yield* fs.writeFileString(path.join(cliDirectory, "installation_id"), "fixture-install");

        const home = yield* fs.realPath(path.join(profileDirectory, ANTIGRAVITY_QUOTA_HOME));
        const homeLogin = path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            if (!ChildProcess.isStandardCommand(command)) {
              throw new Error("Expected standard command");
            }
            expect(command.command).toBe("bwrap");
            expect(command.args).not.toContain(loginPath);
            expect(command.args.slice(-ANTIGRAVITY_QUOTA_PRINT_ARGS.length)).toEqual([
              ...ANTIGRAVITY_QUOTA_PRINT_ARGS,
            ]);
            expect(command.options.stdin).toBe("ignore");
            expect(command.options.extendEnv).toBe(false);
            expect(command.options.env).toMatchObject({
              HOME: home,
              TMPDIR: path.join(home, "tmp"),
              TERM: "dumb",
              AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
            });
            expect(command.options.env?.AGY_ACCESS_TOKEN).toBeUndefined();
            return makeChildHandle({ stdout, stderr, exitCode });
          }),
        );

        const limits = yield* probeAntigravityCliQuota({
          profileDirectory,
          authMethod: "oauth-personal",
          executable: Effect.succeed("/fixture/agy"),
          environment: { PATH: "/usr/bin", AGY_ACCESS_TOKEN: "unrelated-fixture-token" },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
        expect(limits.unavailable?.reason).toBe(reason);
        expect(limits.windows).toHaveLength(reason ? 0 : 4);
        expect(yield* fs.readFileString(loginPath)).toBe("synthetic-login");
        expect(yield* fs.readFileString(homeLogin)).toBe("synthetic-login");
        const entries = yield* fs.readDirectory(path.dirname(homeLogin));
        expect(entries).toContain("installation_id");
        expect(entries).not.toContain("log");
      }).pipe(
        Effect.scoped,
        Effect.provide(NodeServices.layer),
        Effect.provideService(HostProcess.Platform, "linux"),
      ),
  );

  effectIt.effect("reports quota as unsupported for non-personal profiles", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() => Effect.die("unexpected quota spawn"));
      const limits = yield* probeAntigravityCliQuota({
        profileDirectory: "/fixture/antigravity",
        authMethod: "gemini-api-key",
        executable: Effect.die("unexpected quota executable"),
        environment: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      expect(limits).toMatchObject({ windows: [], unavailable: { reason: "unsupported" } });
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.Platform, "linux"),
    ),
  );

  const sandboxInput = {
    home: "/private/state/antigravity-quota-home",
    workspace: "/private/state/antigravity-quota-home/workspace",
    executable: "/managed/agy",
  };

  it("confines the macOS CLI's writes to its quota home with sandbox-exec", () => {
    const { command, args } = antigravityQuotaSandboxCommand({
      ...sandboxInput,
      platform: "darwin",
    });
    expect(command).toBe("/usr/bin/sandbox-exec");
    expect(args.slice(0, 2)).toEqual(["-D", `HOME_DIR=${sandboxInput.home}`]);
    expect(args[3]).toContain("(deny file-write*)");
    expect(args[3]).toContain('(subpath (param "HOME_DIR"))');
    expect(args.slice(4)).toEqual(["/managed/agy", ...ANTIGRAVITY_QUOTA_PRINT_ARGS]);
  });

  it("makes only the quota home writable inside bubblewrap", () => {
    const { command, args } = antigravityQuotaSandboxCommand({
      ...sandboxInput,
      platform: "linux",
    });
    expect(command).toBe("bwrap");
    expect(args.slice(1, 7)).toEqual([
      "--ro-bind",
      "/",
      "/",
      "--bind",
      sandboxInput.home,
      sandboxInput.home,
    ]);
    expect(args[args.indexOf("--chdir") + 1]).toBe(sandboxInput.workspace);
    expect(args.slice(args.indexOf("--") + 1)).toEqual([
      "/managed/agy",
      ...ANTIGRAVITY_QUOTA_PRINT_ARGS,
    ]);
  });

  const login = (refreshToken: string, expiry: string) =>
    JSON.stringify({
      token: { access_token: "a", refresh_token: refreshToken, expiry },
      auth_method: "oauth-personal",
    });

  it("keeps the quota home's refreshed login for the same sign-in", () => {
    const acp = login("r1", "2026-11-29T10:00:00Z");
    expect(quotaLoginNeedsSync(acp, undefined)).toBe(true);
    expect(quotaLoginNeedsSync(acp, "not json")).toBe(true);
    expect(quotaLoginNeedsSync(acp, login("r1", "2026-11-29T12:00:00Z"))).toBe(false);
    expect(quotaLoginNeedsSync(acp, login("r1", "2026-11-29T09:00:00Z"))).toBe(true);
    expect(quotaLoginNeedsSync(acp, login("r2", "2026-11-29T12:00:00Z"))).toBe(true);
  });
});
