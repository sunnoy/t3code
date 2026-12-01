import type { AntigravitySettings, ServerProviderUsageWindow } from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

export const ANTIGRAVITY_QUOTA_PRINT_ARGS = [
  "-p",
  "/usage",
  "--output-format",
  "json",
  "--print-timeout",
  "15s",
] as const;

const MAX_STDOUT_BYTES = 128 * 1024;
const MAX_STDERR_BYTES = 32 * 1024;
const PROBE_FORCE_KILL_AFTER = "1 second";
const AUTH_REQUIRED =
  /\b(?:authentication required|waiting for authentication|sign in again|please (?:log|sign) in|invalid_grant|(?:access|refresh) token (?:has expired|is expired)|not signed in|select login method)\b/i;
const TSV_WINDOW = /^(Five Hour|Weekly) Limit Remaining$/i;
const TSV_PERCENT = /^(\d{1,3}(?:\.\d+)?)%$/;
const WINDOW_DURATION_MINS = new Map<string, number>([
  ["5h", 5 * 60],
  ["weekly", 7 * 24 * 60],
]);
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

const CliUsageBucket = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
});

const CliUsageGroup = Schema.Struct({
  name: Schema.optional(Schema.String),
  buckets: Schema.optional(Schema.Array(CliUsageBucket)),
});

const CliUsageEnvelope = Schema.Struct({
  status: Schema.optional(Schema.String),
  response: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  command: Schema.optional(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      data: Schema.optional(
        Schema.Struct({
          groups: Schema.optional(Schema.Array(CliUsageGroup)),
        }),
      ),
    }),
  ),
});

const decodeCliUsageEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(CliUsageEnvelope));

function parseResetIso(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = DateTime.make(value);
  if (Option.isNone(parsed)) return undefined;
  // The CLI uses Unix epoch when a quota window has no reset.
  return DateTime.toEpochMillis(parsed.value) > 0 ? DateTime.formatIso(parsed.value) : undefined;
}

function parseAntigravityCliQuotaGroups(
  groups: ReadonlyArray<typeof CliUsageGroup.Type>,
): ServerProviderUsageWindow[] {
  const windows = new Map<string, ServerProviderUsageWindow>();
  for (const group of groups) {
    const family = group.name?.trim();
    for (const bucket of group.buckets ?? []) {
      if (bucket.disabled) continue;
      const remaining = bucket.remaining_fraction;
      if (
        remaining === undefined ||
        !Number.isFinite(remaining) ||
        remaining < 0 ||
        remaining > 1
      ) {
        continue;
      }
      const weekly = bucket.window === "weekly";
      const session = bucket.window === "5h";
      const windowDurationMins = WINDOW_DURATION_MINS.get(bucket.window ?? "");
      const resetsAt = parseResetIso(bucket.reset_time);
      windows.set(bucket.id, {
        id: bucket.id,
        kind: weekly ? "weekly" : session ? "session" : "other",
        label: `${family || bucket.id} · ${weekly ? "Weekly" : session ? "5-hour" : bucket.name?.trim() || "Quota"}`,
        usedPercent: (1 - remaining) * 100,
        ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
        ...(resetsAt === undefined ? {} : { resetsAt }),
      });
    }
  }
  return [...windows.values()];
}

function parseAntigravityCliQuotaTsv(text: string): ServerProviderUsageWindow[] {
  const windows = new Map<string, ServerProviderUsageWindow>();
  for (const line of text.trim().split(/\r?\n/)) {
    const [group, interval, remaining, reset, ...extra] = line.split("\t");
    const window = interval?.match(TSV_WINDOW)?.[1];
    const percent = remaining?.match(TSV_PERCENT)?.[1];
    if (!group || !window || percent === undefined || !reset || extra.length > 0) continue;
    const left = Number(percent);
    if (!Number.isFinite(left) || left < 0 || left > 100) continue;
    const resetsAt = parseResetIso(reset);
    if (resetsAt === undefined && !Number.isFinite(Date.parse(reset))) continue;
    const weekly = window.toLowerCase() === "weekly";
    const family =
      group === "Gemini Models"
        ? "gemini"
        : group === "Claude and GPT models"
          ? "3p"
          : group.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const id = `${family}-${weekly ? "weekly" : "5h"}`;
    windows.set(id, {
      id,
      kind: weekly ? "weekly" : "session",
      label: `${group} · ${weekly ? "Weekly" : "5-hour"}`,
      usedPercent: 100 - left,
      windowDurationMins: weekly ? 7 * 24 * 60 : 5 * 60,
      ...(resetsAt === undefined ? {} : { resetsAt }),
    });
  }
  return [...windows.values()];
}

/**
 * Parses `agy -p /usage --output-format json` stdout into quota windows.
 * Returns `null` when the CLI reports that re-authentication is required.
 */
export function parseAntigravityCliQuota(stdout: string): ServerProviderUsageWindow[] | null {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  const envelope = decodeCliUsageEnvelope(trimmed);
  if (Option.isSome(envelope)) {
    const parsed = envelope.value;
    if (parsed.status === "ERROR") {
      return AUTH_REQUIRED.test(parsed.error ?? "") ? null : [];
    }
    if (parsed.command?.name === "usage" && parsed.command.data?.groups) {
      const windows = parseAntigravityCliQuotaGroups(parsed.command.data.groups);
      if (windows.length > 0) return windows;
    }
    return parseAntigravityCliQuotaTsv(parsed.response ?? "");
  }
  if (AUTH_REQUIRED.test(trimmed)) return null;
  return parseAntigravityCliQuotaTsv(trimmed);
}

/**
 * Reads `agy -p /usage --output-format json` from a spawned child process.
 * Unauthenticated CLI runs block on stderr for 60s waiting for an auth code even with stdin closed,
 * so seeing an auth prompt on stderr terminates early instead of waiting for the probe timeout.
 */
export const readAntigravityQuotaProcess = Effect.fn("readAntigravityQuotaProcess")(function* (
  child: ChildProcessSpawner.ChildProcessHandle,
) {
  const authPrompted = yield* Deferred.make<null>();
  const stderrDecoder = new TextDecoder();
  let stderrTail = "";
  const watchedStderr = child.stderr.pipe(
    Stream.tap((chunk) =>
      Effect.suspend(() => {
        stderrTail = (stderrTail + stderrDecoder.decode(chunk, { stream: true })).slice(-4096);
        return AUTH_REQUIRED.test(stderrTail)
          ? Deferred.succeed(authPrompted, null).pipe(Effect.asVoid)
          : Effect.void;
      }),
    ),
  );
  const completed = Effect.all(
    [
      collectUint8StreamText({ stream: child.stdout, maxBytes: MAX_STDOUT_BYTES }),
      collectUint8StreamText({ stream: watchedStderr, maxBytes: MAX_STDERR_BYTES }),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.map(([stdout, stderr, exitCode]): ServerProviderUsageWindow[] | null => {
      if (AUTH_REQUIRED.test(stderr.text)) return null;
      const parsed = stdout.truncated ? [] : parseAntigravityCliQuota(stdout.text);
      if (parsed === null) return null;
      return exitCode === 0 ? parsed : [];
    }),
  );
  return yield* Effect.raceFirst(completed, Deferred.await(authPrompted));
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
 * The command that runs the standalone CLI in headless print mode with writes confined to `home`,
 * the instance's persistent quota home. The CLI never sees the ACP sign-in itself, only its copy.
 */
export function antigravityQuotaSandboxCommand(input: {
  readonly platform: QuotaSandboxPlatform;
  readonly home: string;
  readonly workspace: string;
  readonly executable: string;
  readonly args?: ReadonlyArray<string>;
}): { readonly command: string; readonly args: ReadonlyArray<string> } {
  const cliArgs = input.args ?? ANTIGRAVITY_QUOTA_PRINT_ARGS;
  if (input.platform === "darwin") {
    return {
      command: "/usr/bin/sandbox-exec",
      args: [
        "-D",
        `HOME_DIR=${input.home}`,
        "-p",
        MACOS_QUOTA_SANDBOX_PROFILE,
        input.executable,
        ...cliArgs,
      ],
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
      ...cliArgs,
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
}) {
  const started = yield* DateTime.now;
  const checkedAt = DateTime.formatIso(started);
  const unsupported = makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  const platform = yield* HostProcess.Platform;
  if (input.authMethod !== "oauth-personal" || !isQuotaSandboxPlatform(platform)) {
    return unsupported;
  }
  return yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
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
    const child = yield* spawner.spawn(
      ChildProcess.make(sandbox.command, [...sandbox.args], {
        cwd: workspace,
        stdin: "ignore",
        extendEnv: false,
        shell: false,
        forceKillAfter: PROBE_FORCE_KILL_AFTER,
        env: {
          ...env,
          HOME: home,
          TMPDIR: tmp,
          TERM: "dumb",
          // agy keeps Google sign-ins in the OS keyring unless forced onto profile files:
          // 1.5.12–1.5.15 check SSH_CONNECTION; 1.5.16+ checks AGY_CLI_FORCE_FILE_TOKEN_STORAGE.
          SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
          AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
          AGY_CLI_DISABLE_AUTO_UPDATE: "true",
          BROWSER: "/bin/false",
        },
      }),
    );
    const windows = yield* readAntigravityQuotaProcess(child);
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
          message: "Antigravity CLI could not read account quota.",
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
