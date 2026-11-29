import * as NodeUtil from "node:util";
import type { AntigravitySettings, ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { PtyAdapter, PtyProcess } from "@t3tools/shared/PtyAdapter";
import { appendTerminalOutput, EMPTY_TERMINAL_OUTPUT } from "@t3tools/shared/terminalOutput";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

const CLI_WINDOW = /^(Five Hour|Weekly) Limit Remaining$/i;
const AUTH_REQUIRED =
  /\b(?:authentication required|sign in again|please (?:log|sign) in|invalid_grant|(?:access|refresh) token (?:has expired|is expired))\b/i;
// An expired access token briefly renders the unauthenticated login prompt while agy refreshes
// in the background; only treat it as signed-out if the interactive prompt never arrives.
const LOGIN_PROMPT = /\b(?:not signed in|select login method)\b/i;
const LOGIN_PROMPT_SETTLE = Duration.seconds(8);
// agy sends a Secondary Device Attributes query (CSI > c) to detect Apple Terminal when
// SSH_CONNECTION is set. On macOS, node-pty attaches a controlling /dev/tty whose blocking
// read never times out unless the host replies, deadlocking startup until the probe times out.
const DA2_QUERY = /\u001b\[>0?c/;
const DA2_RESPONSE = "\u001b[>0;0;0c";
const EXPECTED_WINDOW_COUNT = 4;
const PARTIAL_PANEL_SETTLE = Duration.millis(200);
const PERCENT = /^\[.*\]\s+(\d{1,3}(?:\.\d+)?)%$/;
const GROUPS = {
  "gemini models": { id: "gemini", label: "Gemini Models" },
  "claude and gpt models": { id: "3p", label: "Claude and GPT models" },
} as const;
const RESET_UNITS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 } as const;
const NETWORK_ENV =
  /^(PATH|LANG|LC_[A-Z_]+|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR)$/i;
const encodeQuotaSettings = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      auth: Schema.Struct({ type: Schema.Literal("oauth-personal") }),
      trustedWorkspaces: Schema.Array(Schema.String),
    }),
  ),
);
function quotaResetAt(line: string, now: number): string | undefined {
  const duration = line.match(/^Refreshes in <?((?:\d+[dhms]\s*)+)$/)?.[1];
  if (!duration) return undefined;
  let milliseconds = 0;
  for (const match of duration.matchAll(/(\d+)([dhms])/g)) {
    milliseconds += Number(match[1]) * RESET_UNITS[match[2] as keyof typeof RESET_UNITS];
  }
  const reset = DateTime.make(now + milliseconds);
  return reset._tag === "Some" ? DateTime.formatIso(reset.value) : undefined;
}

export function parseAntigravityCliQuota(screen: string, now: number): ServerProviderUsageWindow[] {
  const lines = screen.split("\n").map((line) => line.trim());
  const heading = lines.findLastIndex((line) =>
    /^(?:└\s+)?(?:Models & Quota|Quota & Credits)$/i.test(line),
  );
  if (heading === -1) return [];
  const windows = new Map<string, ServerProviderUsageWindow>();
  let group: (typeof GROUPS)[keyof typeof GROUPS] | undefined;
  for (let index = heading + 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    const groupName = line.toLowerCase();
    if (Object.hasOwn(GROUPS, groupName)) {
      group = GROUPS[groupName as keyof typeof GROUPS];
      continue;
    }
    const window = line.match(CLI_WINDOW)?.[1];
    const percent = lines[index + 1]?.match(PERCENT)?.[1];
    if (!group || !window || percent === undefined) continue;
    const left = Number(percent);
    if (left > 100) continue;
    const resetsAt = quotaResetAt(lines[index + 2] ?? "", now);
    const weekly = window.toLowerCase() === "weekly";
    const id = `${group.id}-${weekly ? "weekly" : "5h"}`;
    windows.set(id, {
      id,
      kind: weekly ? "weekly" : "session",
      label: `${group.label} · ${weekly ? "Weekly" : "5-hour"}`,
      usedPercent: 100 - left,
      windowDurationMins: weekly ? 7 * 24 * 60 : 5 * 60,
      ...(resetsAt === undefined ? {} : { resetsAt }),
    });
  }
  return [...windows.values()];
}

export const readAntigravityQuotaTerminal = Effect.fn("readAntigravityQuotaTerminal")(function* (
  process: PtyProcess,
  now: () => number,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const done = yield* Deferred.make<ServerProviderUsageWindow[] | null>();
      const sawLoginPrompt = yield* Deferred.make<void>();
      const partial = yield* Queue.unbounded<ServerProviderUsageWindow[]>();
      let output = EMPTY_TERMINAL_OUTPUT;
      let rawTail = "";
      let repliedDa2 = false;
      let requested = false;
      let partialWindows: ServerProviderUsageWindow[] = [];
      let finished = false;
      let removeExit = () => {};
      const complete = (windows: ServerProviderUsageWindow[] | null) => {
        if (finished) return;
        finished = true;
        removeData();
        removeExit();
        Deferred.doneUnsafe(done, Exit.succeed(windows));
      };
      const removeData = process.onData((chunk) => {
        rawTail = (rawTail + chunk).slice(-32);
        if (!repliedDa2 && DA2_QUERY.test(rawTail)) {
          repliedDa2 = true;
          try {
            process.write(DA2_RESPONSE);
          } catch {
            complete([]);
            return;
          }
        }
        output = appendTerminalOutput(output, chunk, 16 * 1024);
        const screen = NodeUtil.stripVTControlCharacters(output.text);
        if (AUTH_REQUIRED.test(screen)) {
          complete(null);
        } else if (!requested && /^\? for shortcuts\b/m.test(screen)) {
          requested = true;
          try {
            process.write("/usage\r");
          } catch {
            complete([]);
          }
        } else if (!requested && LOGIN_PROMPT.test(screen)) {
          Deferred.doneUnsafe(sawLoginPrompt, Exit.void);
        } else if (requested && /\besc Close\b/i.test(screen)) {
          // AGY renders the close hint while the quota request is still loading, and later
          // redraws top-to-bottom across multiple PTY chunks while the old close hint can still
          // sit below. Complete immediately once all expected groups arrive; otherwise let the
          // remaining chunks of the same frame land before accepting a smaller window set.
          const windows = parseAntigravityCliQuota(screen, now());
          if (windows.length >= EXPECTED_WINDOW_COUNT) {
            complete(windows);
          } else if (windows.length > 0) {
            partialWindows = windows;
            Queue.offerUnsafe(partial, windows);
          }
        }
      });
      removeExit = process.onExit(() => complete(partialWindows));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          finished = true;
          removeData();
          removeExit();
        }),
      );
      const settlePartial = Effect.gen(function* () {
        let latest = yield* Queue.take(partial);
        while (true) {
          const next = yield* Queue.take(partial).pipe(Effect.timeoutOption(PARTIAL_PANEL_SETTLE));
          if (Option.isNone(next)) return latest;
          latest = next.value;
        }
      });
      const loginPromptTimeout = Deferred.await(sawLoginPrompt).pipe(
        Effect.andThen(Effect.sleep(LOGIN_PROMPT_SETTLE)),
        Effect.andThen(Effect.suspend(() => (requested ? Effect.never : Effect.succeed(null)))),
      );
      return yield* Effect.raceFirst(
        Deferred.await(done),
        Effect.raceFirst(settlePartial, loginPromptTimeout),
      );
    }),
  );
});

type QuotaSandboxPlatform = "linux" | "darwin";

const isQuotaSandboxPlatform = (platform: NodeJS.Platform): platform is QuotaSandboxPlatform =>
  platform === "linux" || platform === "darwin";

// Seatbelt matches resolved paths, so HOME_DIR must be the quota home's real path
// (/private/var/... rather than /var/...).
const MACOS_QUOTA_SANDBOX_PROFILE = [
  "(version 1)",
  "(allow default)",
  "(deny file-write*)",
  '(allow file-write* (subpath (param "HOME_DIR")) (subpath "/dev"))',
].join("\n");

/**
 * The command that runs the standalone CLI with writes confined to `home`, the instance's
 * persistent quota home. The CLI never sees the ACP sign-in itself, only its own copy.
 */
export function antigravityQuotaSandboxCommand(input: {
  readonly platform: QuotaSandboxPlatform;
  readonly home: string;
  readonly workspace: string;
  readonly executable: string;
}): { readonly command: string; readonly args: ReadonlyArray<string> } {
  if (input.platform === "darwin") {
    return {
      command: "/usr/bin/sandbox-exec",
      args: ["-D", `HOME_DIR=${input.home}`, "-p", MACOS_QUOTA_SANDBOX_PROFILE, input.executable],
    };
  }
  return {
    command: "bwrap",
    args: [
      "--die-with-parent",
      "--ro-bind",
      "/",
      "/",
      "--bind",
      input.home,
      input.home,
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--chdir",
      input.workspace,
      "--",
      input.executable,
    ],
  };
}

/** Per-instance home of the quota CLI, kept across reads (see `probeAntigravityCliQuota`). */
export const ANTIGRAVITY_QUOTA_HOME = "antigravity-quota-home";
// Written fresh by every CLI start; removed so the persistent home does not grow.
const PER_RUN_RESIDUE = ["log", "crashes", "implicit", "history.jsonl", "cli.log"];

const decodeQuotaLogin = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      token: Schema.Struct({
        refresh_token: Schema.optional(Schema.String),
        expiry: Schema.optional(Schema.String),
      }),
    }),
  ),
);

/**
 * True when the quota home must take the ACP sign-in again: it has none, it belongs to
 * another sign-in (a different refresh token), or ACP holds a later access token.
 */
export function quotaLoginNeedsSync(acp: string, copy: string | undefined): boolean {
  const source = Option.getOrUndefined(decodeQuotaLogin(acp))?.token;
  const current = copy === undefined ? undefined : Option.getOrUndefined(decodeQuotaLogin(copy));
  if (!source || !current) return true;
  if (source.refresh_token !== current.token.refresh_token) return true;
  const sourceExpiry = Date.parse(source.expiry ?? "");
  const copyExpiry = Date.parse(current.token.expiry ?? "");
  return !Number.isFinite(copyExpiry) || sourceExpiry > copyExpiry;
}

export const probeAntigravityCliQuota = Effect.fn("probeAntigravityCliQuota")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly executable: Effect.Effect<string, AntigravityInstallationError, Scope.Scope>;
  readonly environment: NodeJS.ProcessEnv;
  readonly pty: PtyAdapter["Service"] | undefined;
}) {
  const started = yield* DateTime.now;
  const checkedAt = DateTime.formatIso(started);
  const unsupported = makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  const platform = yield* HostProcess.Platform;
  if (input.authMethod !== "oauth-personal" || !isQuotaSandboxPlatform(platform) || !input.pty) {
    return unsupported;
  }
  const pty = input.pty;
  return yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const loginName = "antigravity-oauth-token";
    const loginPath = path.join(input.profileDirectory, "antigravity-acp", loginName);
    if (!(yield* fs.exists(loginPath))) return unsupported;

    const executable = yield* input.executable;
    // One persistent home per instance, like a CLI installed on one machine: a fresh home per
    // read made every read a new installation_id and a new OAuth refresh at Google.
    const quotaHome = path.join(input.profileDirectory, ANTIGRAVITY_QUOTA_HOME);
    yield* fs.makeDirectory(quotaHome, { recursive: true, mode: 0o700 });
    const home = yield* fs.realPath(quotaHome);
    const cliDirectory = path.join(home, ".gemini", "antigravity-cli");
    const loginTarget = path.join(cliDirectory, loginName);
    const workspace = path.join(home, "workspace");
    const cliCache = path.join(cliDirectory, "cache");
    const tmp = path.join(home, "tmp");
    for (const name of PER_RUN_RESIDUE) {
      yield* fs.remove(path.join(cliDirectory, name), { recursive: true, force: true });
    }
    yield* fs.remove(tmp, { recursive: true, force: true });
    yield* fs.makeDirectory(workspace, { recursive: true });
    yield* fs.makeDirectory(cliCache, { recursive: true });
    yield* fs.makeDirectory(tmp, { recursive: true });
    // The CLI refreshes and stores its own copy, so ACP's sign-in file is never written here.
    const login = yield* fs.readFileString(loginPath);
    const copy = (yield* fs.exists(loginTarget))
      ? yield* fs.readFileString(loginTarget)
      : undefined;
    if (quotaLoginNeedsSync(login, copy)) {
      yield* fs.writeFileString(`${loginTarget}.tmp`, login, { mode: 0o600 });
      yield* fs.rename(`${loginTarget}.tmp`, loginTarget);
    }
    yield* fs.writeFileString(
      path.join(cliDirectory, "settings.json"),
      yield* encodeQuotaSettings({
        auth: { type: "oauth-personal" },
        trustedWorkspaces: [workspace],
      }),
    );
    // ACP already owns sign-in. Prime only the CLI's local wizard state so the quota
    // subprocess does not show onboarding or submit data-use preferences.
    yield* fs.writeFileString(
      path.join(cliCache, "onboarding.json"),
      '{"onboardingComplete":true,"consumerOnboardingComplete":true,"enterpriseOnboardingComplete":true}',
    );
    const env = Object.fromEntries(
      Object.entries(input.environment).filter(([key]) => NETWORK_ENV.test(key)),
    );

    const sandbox = antigravityQuotaSandboxCommand({ platform, home, workspace, executable });
    let exited = false;
    const process = yield* Effect.acquireRelease(
      pty.spawn({
        shell: sandbox.command,
        args: [...sandbox.args],
        cwd: workspace,
        cols: 148,
        rows: 42,
        env: {
          ...env,
          HOME: home,
          TMPDIR: tmp,
          TERM: "xterm-256color",
          // agy keeps Google sign-ins in the OS keyring unless forced onto profile files:
          // 1.5.12–1.5.15 check SSH_CONNECTION; 1.5.16+ checks AGY_CLI_FORCE_FILE_TOKEN_STORAGE.
          SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
          AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
          AGY_CLI_DISABLE_AUTO_UPDATE: "true",
          BROWSER: "/bin/false",
        },
      }),
      (process) =>
        Effect.sync(() => {
          if (!exited) process.kill("SIGKILL");
        }).pipe(Effect.ignoreCause),
    );
    const removeExit = process.onExit(() => {
      exited = true;
    });
    yield* Effect.addFinalizer(() => Effect.sync(removeExit));
    const windows = yield* readAntigravityQuotaTerminal(process, Date.now);
    if (windows === null) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: "Sign in to Antigravity again to read account quota.",
      });
    }
    return windows.length > 0
      ? makeUsageLimits({ checkedAt, windows })
      : makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: "Antigravity CLI terminal could not read account quota.",
        });
  }).pipe(
    Effect.scoped,
    Effect.timeout("25 seconds"),
    Effect.tapError((cause) =>
      Effect.logWarning("Antigravity CLI quota probe failed.", { platform, cause }),
    ),
    Effect.orElseSucceed(() =>
      makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message:
          platform === "darwin"
            ? "Antigravity CLI quota needs a working sandbox-exec and a valid instance sign-in."
            : "Antigravity CLI quota needs a working bubblewrap and a valid instance sign-in.",
      }),
    ),
  );
});
