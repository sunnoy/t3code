import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Tracer from "effect/Tracer";

export interface RelayClientTracingConfig {
  readonly tracesUrl: string;
  readonly tracesDataset: string;
  readonly tracesToken: string;
}

export interface RelayClientTracingResource {
  readonly serviceName: string;
  readonly serviceVersion?: string;
  readonly runtime: string;
  readonly serviceInstanceId: string;
  readonly client: string;
  readonly component?: string;
  readonly attributes?: Readonly<Record<string, string>> | undefined;
}

export class RelayClientTracer extends Context.Reference(
  "@t3tools/shared/relayTracing/RelayClientTracer",
  {
    defaultValue: () => Option.none<Tracer.Tracer>(),
  },
) {}

class LocalTracer extends Context.Reference("@t3tools/shared/relayTracing/LocalTracer", {
  defaultValue: () => Option.none<Tracer.Tracer>(),
}) {}

/** Export only T3 Connect spans; wrap local work with {@link withLocalTracing}. */
export const withRelayClientTracing = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  RelayClientTracer.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => effect,
        onSome: (tracer) =>
          Tracer.Tracer.pipe(
            Effect.flatMap((local) =>
              effect.pipe(
                Effect.provideService(Tracer.Tracer, tracer),
                Effect.provideService(LocalTracer, Option.some(local)),
              ),
            ),
          ),
      }),
    ),
  );

/** Keep local work in the local trace without exporting machine details through relay spans. */
export const withLocalTracing = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  LocalTracer.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => effect,
        onSome: (local) => effect.pipe(Effect.provideService(Tracer.Tracer, local)),
      }),
    ),
  );

// Relay exports keep error types. Messages and stacks can contain customer data.
function traceSafeError(value: unknown, seen = new WeakSet<object>()): Error {
  const name = scrubErrorTag(
    typeof value === "object" && value !== null && "name" in value ? value.name : undefined,
  );

  let cause: Error | undefined;
  if (typeof value === "object" && value !== null && !seen.has(value)) {
    seen.add(value);
    if ("cause" in value && value.cause !== undefined) {
      cause = traceSafeError(value.cause, seen);
    }
  }

  const error = new Error(name, cause ? { cause } : undefined);
  error.name = name;
  error.stack = cause ? `${name}\nCaused by: ${cause.stack}` : name;
  return error;
}

function traceSafeExit(exit: Exit.Exit<unknown, unknown>): Exit.Exit<unknown, unknown> {
  if (Exit.isSuccess(exit)) {
    return exit;
  }
  return Exit.failCause(
    Cause.fromReasons(
      exit.cause.reasons.map((reason) => {
        if (Cause.isFailReason(reason)) {
          return Cause.makeFailReason(traceSafeError(reason.error));
        }
        if (Cause.isDieReason(reason)) {
          return Cause.makeDieReason(traceSafeError(reason.defect));
        }
        return reason;
      }),
    ),
  );
}

// Relay-traced requests can target a user's machine, including over LAN or Tailscale.
const REQUEST_ADDRESS_ATTRIBUTES = new Set([
  "url.full",
  "url.query",
  "server.address",
  "server.port",
]);

const SECOND_NS = 1_000_000_000n;
const MAX_SPAN_AGE_NS = 24n * 60n * 60n * SECOND_NS;

/** The default clock uses device time. {@link layer} supplies a clock calibrated from upload responses. */
export function nonInterferingTracer(
  delegate: Tracer.Tracer,
  time = relayClock(Clock.Clock.defaultValue()),
): Tracer.Tracer {
  return Tracer.make({
    span(options) {
      // Measure age on the device clock before applying the server offset to both endpoints.
      const ticks = time.monotonicNanos();
      const local = time.localNanos();
      const started = time.now(ticks, local);
      const originalStart = options.startTime ?? 0n;
      const age = local - originalStart;
      const startTime =
        originalStart <= 0n || age < 0n || age > MAX_SPAN_AGE_NS ? started : started - age;
      const shift = startTime - originalStart;
      const span = delegate.span(
        startTime === options.startTime ? options : { ...options, startTime },
      );
      const end = span.end.bind(span);
      const attribute = span.attribute.bind(span);
      span.end = (endTime, exit) => {
        try {
          // Use the same shift for both ends, including Effect's 0/0 when timing is disabled.
          let safeEnd = (endTime ?? 0n) + shift;
          // Monotonic time can pause during suspend, so accept the wall clock when it is later.
          const ticksNow = time.monotonicNanos();
          const elapsed = started + (ticksNow - ticks);
          const wall = time.now(ticksNow);
          const finished = wall > elapsed ? wall : elapsed;
          if (safeEnd < startTime || safeEnd > finished) {
            safeEnd = finished < startTime ? startTime : finished;
          }
          if (shift !== 0n || safeEnd !== endTime) attribute("t3code.timestamp_corrected", true);
          end(safeEnd, traceSafeExit(exit));
        } catch {}
      };
      span.attribute = (key, value) => {
        if (!REQUEST_ADDRESS_ATTRIBUTES.has(key)) attribute(key, value);
      };
      // Effect adds raw logs to span events.
      span.event = () => {};
      return span;
    },
    ...(delegate.context ? { context: delegate.context } : {}),
  });
}

// Preserve callers' layer shape without provisioning a relay exporter.
export function layer(
  _config: RelayClientTracingConfig | null,
  _resource: RelayClientTracingResource,
  _options?: { readonly isEnabled?: () => boolean },
): Layer.Layer<never> {
  return Layer.succeed(RelayClientTracer, Option.none());
}
