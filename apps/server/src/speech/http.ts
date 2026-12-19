import { decodeSpeechPcmRequestRaw } from "@t3tools/shared/speech";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import {
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EnvironmentVoiceBodyLimit,
} from "@t3tools/contracts/environmentHttp";
import { TextGenerationError } from "@t3tools/contracts/git";
import { SpeechSynthesisError, type SpeechSynthesisCatalog } from "@t3tools/contracts/readAloud";
import { requiredScopesForServerSettingsPatch } from "@t3tools/contracts/settings";
import type { EnvironmentSpeechModels } from "@t3tools/contracts/speech";
import { hasM4aHeader } from "@t3tools/shared/m4a";
import { decodeSpeechUpload } from "@t3tools/shared/speech";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  requireEnvironmentScope,
} from "../auth/http.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SpeechPostProcessing from "./postProcessing.ts";
import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";
import * as SpeechService from "./SpeechService.ts";
import * as MathSpeech from "./MathSpeech.ts";
import * as SpeechSynthesisStreams from "./synthesisStreams.ts";
import { rawAsset } from "../rawAsset.ts";

const parseAudio = Option.liftThrowable(decodeSpeechUpload);
const isTextGenerationError = Schema.is(TextGenerationError);

// The body is buffered in memory, so it keeps a bound: about 4.6 hours of 16 kHz Float32 PCM,
// far past any dictation, rather than the default API limit.
const MAX_TRANSCRIBE_BODY_BYTES = 1024 * 1024 * 1024;

const bodyLimit = Layer.succeed(EnvironmentVoiceBodyLimit, (effect) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (Number(request.headers["content-length"]) > MAX_TRANSCRIBE_BODY_BYTES)
      return yield* failEnvironmentInvalidRequest("invalid_audio");
    return yield* effect.pipe(
      Effect.provideService(
        HttpServerRequest.MaxBodySize,
        ByteSize.bytes(MAX_TRANSCRIBE_BODY_BYTES),
      ),
    );
  }),
);

const mapSpeechError = <A, R>(effect: Effect.Effect<A, SpeechService.SpeechError, R>) =>
  effect.pipe(
    Effect.catchTags({
      SpeechInvalidAudioError: () => failEnvironmentInvalidRequest("invalid_audio"),
      SpeechUnsupportedPlatformError: () => failEnvironmentInvalidRequest("speech_unavailable"),
      SpeechBusyError: () => failEnvironmentInvalidRequest("speech_busy"),
      SpeechDownloadCancelledError: () => failEnvironmentInvalidRequest("speech_busy"),
      SpeechModelNotFoundError: () => failEnvironmentInvalidRequest("invalid_command"),
      SpeechModelUnmatchedError: () => failEnvironmentInvalidRequest("speech_model_unmatched"),
      SpeechOperationError: (error) =>
        failEnvironmentInternal(
          "internal_error",
          error,
          error.operation === "model download"
            ? SpeechModelStore.describeSpeechModelDownloadFailure(error.cause)
            : undefined,
        ),
    }),
  );

// A linked model's origin is a path on this machine; only filesystem readers may see it.
// Untraced: it runs inside each handler's own span.
const withoutHostPaths = Effect.fnUntraced(function* <Fields extends EnvironmentSpeechModels>({
  models,
  ...fields
}: Fields) {
  const session = yield* EnvironmentAuthenticatedPrincipal;
  return {
    ...fields,
    models: session.scopes.has(AuthFilesystemReadScope)
      ? models
      : models.map(({ linkedFrom: _, ...model }) => model),
  };
});

// Untraced: it runs inside each handler's own span.
const withoutCatalogHostPaths = Effect.fnUntraced(function* (catalog: SpeechSynthesisCatalog) {
  const session = yield* EnvironmentAuthenticatedPrincipal;
  if (session.scopes.has(AuthFilesystemReadScope)) return catalog;
  return {
    ...catalog,
    models: catalog.models.map(({ install, ...model }) => {
      if (!install) return model;
      const { linkedFrom: _, ...visible } = install;
      return { ...model, install: visible };
    }),
  };
});

export const speechHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "voice",
  Effect.fnUntraced(function* (handlers) {
    const speech = yield* SpeechService.SpeechService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const local = yield* LocalSpeechSynthesis.LocalSpeechSynthesis;
    // Estimated words can be timed on this environment once its word timing model is installed.
    const withWordTiming = Effect.fnUntraced(function* (catalog: SpeechSynthesisCatalog) {
      if (catalog.wordTimings === "provider") return catalog;
      const wordTimingModel = yield* local.wordTiming;
      return wordTimingModel ? { ...catalog, wordTimingModel } : catalog;
    });
    const synthesisStreams = yield* SpeechSynthesisStreams.SpeechSynthesisStreams;
    const mathSpeech = yield* MathSpeech.MathSpeech;
    const mapInstallError =
      (includeDownloadDetail = false) =>
      <A, R>(effect: Effect.Effect<A, LocalSpeechSynthesis.LocalSynthesisInstallError, R>) =>
        effect.pipe(
          Effect.catchTags({
            LocalSynthesisUnknownModel: () => failEnvironmentInvalidRequest("invalid_command"),
            LocalSynthesisModelNotFound: () => failEnvironmentInvalidRequest("invalid_command"),
            LocalSynthesisBusy: () => failEnvironmentInvalidRequest("speech_busy"),
            LocalSynthesisUnsupportedPlatform: () =>
              failEnvironmentInvalidRequest("speech_unavailable"),
            LocalSynthesisInstallFailed: (error) =>
              failEnvironmentInternal(
                "internal_error",
                error,
                includeDownloadDetail
                  ? SpeechModelStore.describeSpeechModelDownloadFailure(error.cause)
                  : undefined,
              ),
          }),
        );
    const postProcessing = yield* SpeechPostProcessing.SpeechPostProcessing;
    const guard = Effect.fnUntraced(function* (
      endpoint: string,
      scope: AuthEnvironmentScope = AuthOrchestrationOperateScope,
    ) {
      yield* annotateEnvironmentRequest(endpoint);
      yield* requireEnvironmentScope(scope);
    });
    return handlers
      .handle(
        "synthesisModels",
        Effect.fn("environment.voice.synthesisModels")(function* (args) {
          yield* guard(args.endpoint.identifier);
          if (args.params.provider !== "local")
            return yield* new SpeechSynthesisError({
              provider: args.params.provider,
              reason: "unavailable",
            });
          const catalog = yield* local.catalog.pipe(Effect.flatMap(withoutCatalogHostPaths));
          return yield* withWordTiming(catalog);
        }),
      )
      .handle(
        "startSynthesis",
        Effect.fn("environment.voice.startSynthesis")(function* (args) {
          yield* guard(args.endpoint.identifier);
          if (args.params.provider !== "local")
            return yield* new SpeechSynthesisError({
              provider: args.params.provider,
              reason: "unavailable",
            });
          const token = yield* synthesisStreams.start(args.payload).pipe(
            Effect.catchTags({
              SpeechSynthesisError: (error) =>
                Effect.fail(
                  new SpeechSynthesisError({ provider: error.provider, reason: error.reason }),
                ),
            }),
          );
          return { token };
        }),
      )
      .handle(
        "synthesisTimings",
        Effect.fn("environment.voice.synthesisTimings")(function* (args) {
          yield* guard(args.endpoint.identifier);
          return yield* synthesisStreams.timings(
            args.payload.token,
            args.payload.after,
            args.payload.levelsAfter,
          );
        }),
      )
      .handle(
        "speakMath",
        Effect.fn("environment.voice.speakMath")(function* (args) {
          yield* guard(args.endpoint.identifier);
          return {
            words: yield* mathSpeech.speak(args.payload.formulas, args.payload.language),
          };
        }),
      )
      .handle(
        "prepareSynthesisModel",
        Effect.fn("environment.voice.prepareSynthesisModel")(function* (args) {
          yield* guard(args.endpoint.identifier);
          yield* local.prepare(args.payload.model);
        }),
      )
      .handle(
        "downloadSynthesisModel",
        Effect.fn("environment.voice.downloadSynthesisModel")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* local
            .download(args.payload.modelId)
            .pipe(
              mapInstallError(true),
              Effect.flatMap(withoutCatalogHostPaths),
              Effect.flatMap(withWordTiming),
            );
        }),
      )
      .handle(
        "cancelSynthesisModel",
        Effect.fn("environment.voice.cancelSynthesisModel")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* local
            .cancel(args.payload.modelId)
            .pipe(Effect.flatMap(withoutCatalogHostPaths), Effect.flatMap(withWordTiming));
        }),
      )
      .handle(
        "removeSynthesisModel",
        Effect.fn("environment.voice.removeSynthesisModel")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* local
            .remove(args.payload.modelId)
            .pipe(
              mapInstallError(),
              Effect.flatMap(withoutCatalogHostPaths),
              Effect.flatMap(withWordTiming),
            );
        }),
      )
      .handle(
        "linkSynthesisModels",
        Effect.fn("environment.voice.linkSynthesisModels")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          // The request names a path on this machine and the result reveals what is there.
          yield* requireEnvironmentScope(AuthFilesystemReadScope);
          return yield* local.link(args.payload.path).pipe(mapInstallError(true));
        }),
      )
      .handle(
        "cloudKeys",
        Effect.fn("environment.voice.cloudKeys")(function* (args) {
          yield* guard(args.endpoint.identifier);
          return { openai: false, xai: false, openrouter: false, elevenlabs: false };
        }),
      )
      .handle(
        "setCloudKey",
        Effect.fn("environment.voice.setCloudKey")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          // Existing clients can clear a stored key after upgrading.
          if (args.payload.key !== null)
            return yield* failEnvironmentInvalidRequest("speech_unavailable");
          yield* settings
            .updateSettings({ cloudSpeechCredentials: { [args.params.provider]: "" } })
            .pipe(Effect.catch((error) => failEnvironmentInternal("internal_error", error)));
        }),
      )
      .handle(
        "startOpenRouterSignIn",
        Effect.fn("environment.voice.startOpenRouterSignIn")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* failEnvironmentInvalidRequest("speech_unavailable");
        }),
      )
      .handle(
        "finishOpenRouterSignIn",
        Effect.fn("environment.voice.finishOpenRouterSignIn")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* new OpenRouterSignInError({ reason: "unavailable" });
        }),
      )
      .handle(
        "openRouterSignInStatus",
        Effect.fn("environment.voice.openRouterSignInStatus")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return { status: "expired" as const };
        }),
      )
      .handleRaw("openRouterCallback", () =>
        Effect.succeed(HttpServerResponse.empty({ status: 404 })),
      )
      .handle(
        "cloudModels",
        Effect.fn("environment.voice.cloudModels")(function* (args) {
          yield* guard(args.endpoint.identifier);
          return { models: [] };
        }),
      )
      .handle(
        "transcribeCloud",
        Effect.fn("environment.voice.transcribeCloud")(function* (args) {
          yield* guard(args.endpoint.identifier);
          return yield* failEnvironmentInvalidRequest("speech_unavailable");
        }),
      )
      .handle(
        "status",
        Effect.fn("environment.voice.status")(function* (args) {
          yield* guard(args.endpoint.identifier);
          return yield* speech.status.pipe(mapSpeechError);
        }),
      )
      .handle(
        "prepareModel",
        Effect.fn("environment.voice.prepareModel")(function* (args) {
          yield* guard(args.endpoint.identifier);
          yield* speech.prepareModel.pipe(mapSpeechError);
        }),
      )
      .handle(
        "unloadModel",
        Effect.fn("environment.voice.unloadModel")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          yield* speech.unloadModel().pipe(mapSpeechError);
        }),
      )
      .handle(
        "models",
        Effect.fn("environment.voice.models")(function* (args) {
          yield* guard(args.endpoint.identifier);
          return yield* speech
            .models(args.query.benchmarks === "1")
            .pipe(mapSpeechError, Effect.flatMap(withoutHostPaths));
        }),
      )
      .handle(
        "downloadModel",
        Effect.fn("environment.voice.downloadModel")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* speech
            .downloadModel(args.payload.modelId)
            .pipe(mapSpeechError, Effect.flatMap(withoutHostPaths));
        }),
      )
      .handle(
        "selectModel",
        Effect.fn("environment.voice.selectModel")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* speech
            .selectModel(args.payload.modelId)
            .pipe(mapSpeechError, Effect.flatMap(withoutHostPaths));
        }),
      )
      .handle(
        "cancelModelDownload",
        Effect.fn("environment.voice.cancelModelDownload")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* speech
            .cancelDownload(args.payload.modelId)
            .pipe(mapSpeechError, Effect.flatMap(withoutHostPaths));
        }),
      )
      .handle(
        "removeModel",
        Effect.fn("environment.voice.removeModel")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* speech
            .removeModel(args.payload.modelId)
            .pipe(mapSpeechError, Effect.flatMap(withoutHostPaths));
        }),
      )
      .handle(
        "linkModels",
        Effect.fn("environment.voice.linkModels")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          // The request names a path on this machine and the result reveals what is there.
          yield* requireEnvironmentScope(AuthFilesystemReadScope);
          return yield* speech.linkModels(args.payload.path).pipe(mapSpeechError);
        }),
      )
      .handle(
        "updateAcceleration",
        Effect.fn("environment.voice.updateAcceleration")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* speech.updateAcceleration(args.payload.acceleration).pipe(mapSpeechError);
        }),
      )
      .handle(
        "updateModelUnloadTimeout",
        Effect.fn("environment.voice.updateModelUnloadTimeout")(function* (args) {
          yield* guard(args.endpoint.identifier, AuthSettingsWriteScope);
          return yield* speech.updateModelUnloadTimeout(args.payload.timeout).pipe(mapSpeechError);
        }),
      )
      .handle(
        "transcribe",
        Effect.fn("environment.voice.transcribe")(function* (args) {
          yield* guard(args.endpoint.identifier);
          const decoded = parseAudio(args.payload);
          if (Option.isNone(decoded)) return yield* failEnvironmentInvalidRequest("invalid_audio");
          const { audio, encoding, options } = decoded.value;
          const text = yield* speech.transcribe(audio, options, encoding).pipe(mapSpeechError);
          return { text };
        }),
      )
      .handle(
        "postProcess",
        Effect.fn("environment.voice.postProcess")(function* (args) {
          yield* guard(args.endpoint.identifier);
          return yield* postProcessing
            .process(args.payload)
            .pipe(
              Effect.catch((error) =>
                failEnvironmentInternal(
                  "internal_error",
                  error,
                  isTextGenerationError(error.cause) ? error.cause.detail : undefined,
                ),
              ),
            );
        }),
      );
  }),
).pipe(Layer.provide(bodyLimit), Layer.provide(SpeechPostProcessing.layer));
