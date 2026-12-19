import * as Context from "effect/Context";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as ServerConfig from "../config.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { encodeSpeechPcmRequest } from "@t3tools/shared/speech";
// oxlint-disable effecttsgo/global-fetch-in-effect -- real HTTP streaming boundary test.
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentInternalError,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentVoiceHttpApi,
} from "@t3tools/contracts/environmentHttp";
import {
  SpeechSynthesisError,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  SPEECH_SYNTHESIS_MAX_TEXT,
  type SpeechSynthesisCatalog,
} from "@t3tools/contracts/readAloud";
import {
  CloudSpeechError,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  type EnvironmentSpeechModel,
} from "@t3tools/contracts/speech";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import type * as NetAddress from "effect/net/NetAddress";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SpeechCleanupTagger from "./cleanup/CleanupTagger.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";
import * as SpeechService from "./SpeechService.ts";
import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";
import * as SpeechSynthesisStreams from "./synthesisStreams.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { speechHttpApiLayer } from "./http.ts";
import * as MathSpeech from "./MathSpeech.ts";

const decodeSessionId = Schema.decodeUnknownSync(AuthSessionId);
const decodeInternalError = Schema.decodeUnknownEffect(EnvironmentInternalError);

const principalWith = (scopes: ReadonlySet<AuthEnvironmentScope>) =>
  Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
    effect.pipe(
      Effect.provideService(EnvironmentAuthenticatedPrincipal, {
        sessionId: decodeSessionId("voice-test"),
        subject: "test",
        method: "bearer-access-token",
        scopes,
      }),
    ),
  );
const principal = (...scopes: AuthEnvironmentScope[]) => principalWith(new Set(scopes));

const makeLocalSpeechSynthesis = (
  overrides: Partial<LocalSpeechSynthesis.LocalSpeechSynthesis["Service"]> = {},
) =>
  Layer.succeed(
    LocalSpeechSynthesis.LocalSpeechSynthesis,
    LocalSpeechSynthesis.LocalSpeechSynthesis.of({
      catalog: Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
      download: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
      cancel: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
      prepare: () => Effect.void,
      link: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
      remove: () => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
      stream: () => Stream.empty,
      wordTiming: Effect.undefined,
      align: () => Effect.succeed([]),
      ...overrides,
    }),
  );

const makeSpeechSynthesisStreams = (
  overrides: Partial<SpeechSynthesisStreams.SpeechSynthesisStreams["Service"]> = {},
) =>
  Layer.succeed(
    SpeechSynthesisStreams.SpeechSynthesisStreams,
    SpeechSynthesisStreams.SpeechSynthesisStreams.of({
      start: () => Effect.succeed("stream-token"),
      read: () => Effect.undefined,
      timings: () => Effect.succeed({ words: [], done: true }),
      ...overrides,
    }),
  );

const makeSpeechService = (overrides: Partial<SpeechService.SpeechService["Service"]> = {}) =>
  Layer.succeed(
    SpeechService.SpeechService,
    SpeechService.SpeechService.of({
      status: Effect.succeed({ supported: false as const, reason: "test" }),
      prepareModel: Effect.void,
      unloadModel: () => Effect.void,
      models: () => Effect.succeed({ models: [] }),
      downloadModel: () => Effect.succeed({ models: [], cancelled: false }),
      linkModels: () => Effect.succeed({ models: [] }),
      selectModel: () => Effect.succeed({ models: [] }),
      cancelDownload: () => Effect.succeed({ models: [] }),
      updateAcceleration: () => Effect.succeed({ supported: false as const, reason: "test" }),
      updateModelUnloadTimeout: () => Effect.succeed({ supported: false as const, reason: "test" }),
      transcribe: () => Effect.succeed(""),
      startStream: () =>
        Effect.fail(
          new SpeechService.SpeechUnsupportedPlatformError({
            platform: "test",
            architecture: "test",
          }),
        ),
      removeModel: () => Effect.succeed({ models: [] }),
      ...overrides,
    }),
  );

const serverConfigLayer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-speech-http-" });
const serverSettingsLayer = ServerSettings.ServerSettingsService.layerTest();
const nodeLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const sourceControlRegistryLayer = Layer.effect(
  SourceControlProviderRegistry.SourceControlProviderRegistry,
  SourceControlProviderRegistry.makeWithProviders([]),
).pipe(
  Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provide(TestSourceControlHost.layer()),
  Layer.provide(serverSettingsLayer),
  Layer.provide(serverConfigLayer),
  Layer.provide(nodeLayer),
);
const baseDependencies = Layer.mergeAll(
  ProviderRegistry.layerEmpty,
  serverSettingsLayer,
  MathSpeech.layer,
  TextGeneration.layer.pipe(
    Layer.provide(ProviderInstanceRegistry.layerEmpty),
    Layer.provide(sourceControlRegistryLayer),
    Layer.provide(ProviderInstallationGate.layer),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(serverSettingsLayer),
    Layer.provide(nodeLayer),
  ),
);

const makeVoiceRoutes = (options: {
  readonly auth: Layer.Layer<EnvironmentAuthenticatedAuth>;
  readonly local?: Partial<LocalSpeechSynthesis.LocalSpeechSynthesis["Service"]>;
  readonly streams?: Partial<SpeechSynthesisStreams.SpeechSynthesisStreams["Service"]>;
  readonly speech?: Partial<SpeechService.SpeechService["Service"]>;
  readonly settings?: ServerSettings.ServerSettingsService["Service"];
}) =>
  HttpApiBuilder.layer(HttpApi.make("environment").add(EnvironmentVoiceHttpApi)).pipe(
    Layer.provide(speechHttpApiLayer),
    Layer.provide(makeLocalSpeechSynthesis(options.local)),
    Layer.provide(makeSpeechSynthesisStreams(options.streams)),
    Layer.provide(makeSpeechService(options.speech)),
    Layer.provide(options.auth),
    Layer.provide(
      options.settings
        ? Layer.succeed(ServerSettings.ServerSettingsService, options.settings)
        : serverSettingsLayer,
    ),
    Layer.provide(baseDependencies),
  );

const makeVoiceHandler = (options: Parameters<typeof makeVoiceRoutes>[0]) =>
  HttpRouter.toWebHandler(
    makeVoiceRoutes(options).pipe(
      Layer.provide(HttpServer.layerServices),
      Layer.provide(NodeServices.layer),
    ),
    { disableLogger: true },
  );

effectIt.effect.each([false, true])(
  "guards speech generation and model discovery with operate scope (%s)",
  (allowed) =>
    Effect.gen(function* () {
      const start = vi.fn<SpeechSynthesisStreams.SpeechSynthesisStreams["Service"]["start"]>(() =>
        Effect.succeed("stream-token"),
      );
      const local = {
        download: vi.fn(() => Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG)),
        catalog: Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
        wordTiming: Effect.succeed({ state: "downloadable" as const, size: 205 }),
      };
      const { handler, dispose } = makeVoiceHandler({
        auth: principal(allowed ? AuthOrchestrationOperateScope : AuthSettingsWriteScope),
        local,
        streams: { start },
      });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const context = yield* Layer.build(NodeServices.layer);
      const payload = {
        text: "Hello.",
        model: "speech",
        voice: "reader",
        speed: 1,
        language: "auto",
      };
      const call = (text: string, provider = "local") =>
        Effect.promise(() =>
          handler(
            new Request(`http://localhost/api/voice/synthesis/${provider}/stream`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ ...payload, text }),
            }),
            context,
          ),
        );
      const response = yield* call(payload.text);
      const catalog = yield* Effect.promise(() =>
        handler(new Request("http://localhost/api/voice/synthesis/local/models"), context),
      );
      expect(response.status).toBe(allowed ? 200 : 403);
      expect(catalog.status).toBe(allowed ? 200 : 403);
      // A provider without word timings offers the model that times them.
      if (allowed)
        expect(
          (yield* Effect.promise(() => catalog.json() as Promise<SpeechSynthesisCatalog>))
            .wordTimingModel,
        ).toEqual({
          state: "downloadable",
          size: 205,
        });
      // Installing a local model downloads hundreds of megabytes, so it needs settings access.
      const install = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/voice/synthesis/local/models/download", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ modelId: "supertonic-3" }),
          }),
          context,
        ),
      );
      expect(install.status).toBe(allowed ? 403 : 200);
      expect(local.download).toHaveBeenCalledTimes(allowed ? 0 : 1);
      const cloud = yield* call(payload.text, "xai");
      expect(cloud.status).toBe(allowed ? 422 : 403);
      expect(start).toHaveBeenCalledTimes(allowed ? 1 : 0);
      if (allowed) {
        expect(yield* Effect.promise(() => response.json())).toEqual({ token: "stream-token" });
        expect(start).toHaveBeenCalledWith(payload);
        expect((yield* call("a".repeat(SPEECH_SYNTHESIS_MAX_TEXT + 1))).status).toBe(400);
        expect(start).toHaveBeenCalledTimes(1);
        start.mockReturnValueOnce(
          Effect.fail(
            new SpeechSynthesisError({
              provider: "local",
              reason: "unavailable",
              cause: new Error("private provider diagnostic"),
            }),
          ),
        );
        const failure = yield* call(payload.text);
        expect(failure.status).toBe(422);
        const body = yield* Effect.promise(() => failure.json());
        expect(body).toMatchObject({ provider: "local", reason: "unavailable" });
        expect(body).not.toHaveProperty("cause");
        expect(JSON.stringify(body)).not.toContain("private provider diagnostic");
      }
    }).pipe(Effect.scoped),
);

effectIt.live("transcribes chunked audio longer than five minutes", () =>
  Effect.gen(function* () {
    const transcribe = vi.fn<SpeechService.SpeechService["Service"]["transcribe"]>(() =>
      Effect.succeed("transcript"),
    );
    const unloadModel = vi.fn(() => Effect.void);
    const routes = makeVoiceRoutes({
      auth: principal(AuthOrchestrationOperateScope),
      speech: { unloadModel, transcribe },
    });
    yield* Effect.gen(function* () {
      yield* Layer.build(HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }));
      const server = yield* HttpServer.HttpServer;
      const address = server.address as NetAddress.InetAddress;
      const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
      const url = `http://${host}:${address.port}/api/voice/transcribe`;
      const select = yield* Effect.promise(() =>
        fetch(new URL("models/select", url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ modelId: "test" }),
        }),
      );
      expect(select.status).toBe(403);
      const unload = yield* Effect.promise(() =>
        fetch(new URL("models/unload", url), { method: "POST" }),
      );
      expect(unload.status).toBe(403);
      expect(unloadModel).not.toHaveBeenCalled();
      const changeKey = yield* Effect.promise(() =>
        fetch(new URL("cloud/xai/key", url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key: "fixture" }),
        }),
      );
      expect(changeKey.status).toBe(403);
      const pcm = new Uint8Array(new Float32Array(16_000 * 6 * 60).buffer);
      const body = encodeSpeechPcmRequest(pcm, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
      const response = yield* Effect.promise(() =>
        fetch(url, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(body.subarray(0, body.length / 2));
              controller.enqueue(body.subarray(body.length / 2));
              controller.close();
            },
          }),
          duplex: "half",
        }),
      );
      expect(response.status).toBe(200);
      expect(transcribe).toHaveBeenCalledTimes(1);
      const [audio, options, format] = transcribe.mock.calls[0]!;
      expect(audio.byteLength).toBe(pcm.byteLength);
      expect(options).toEqual(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
      expect(format).toBe("float32");
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest));
  }),
);

effectIt.effect(
  "rejects cloud dictation and continues to hide host paths in local speech model results",
  () =>
    Effect.gen(function* () {
      const settings = Context.get(
        yield* Layer.build(
          ServerSettings.layerTest({
            cloudSpeechCredentials: { xai: "fixture-saved-key" },
          }),
        ),
        ServerSettings.ServerSettingsService,
      );
      const linkSynthesis = vi.fn();
      const local: Partial<LocalSpeechSynthesis.LocalSpeechSynthesis["Service"]> = {
        wordTiming: Effect.undefined,
        catalog: Effect.succeed({
          ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
          models: [
            {
              id: "fixture-voice",
              name: "Fixture voice",
              voices: [],
              install: {
                state: "installed",
                size: 1,
                linkedFrom: "/home/someone/models/voice.gguf",
              },
            },
          ],
        }),
        link: (source) => {
          linkSynthesis(source);
          return Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG);
        },
      };
      const linkedModel: EnvironmentSpeechModel = {
        id: "fixture/model",
        name: "Fixture",
        description: "",
        size: 1,
        languages: ["en"],
        accuracy: 0,
        speed: 0,
        recommended: false,
        supportsStreaming: false,
        supportsLanguageDetection: false,
        supportsTranslation: false,
        active: true,
        state: "installed",
        linkedFrom: "/home/someone/models/fixture.gguf",
      };
      const { handler, dispose } = makeVoiceHandler({
        auth: principal(AuthOrchestrationOperateScope, AuthSettingsWriteScope),
        local,
        settings,
        speech: {
          models: () => Effect.succeed({ models: [linkedModel] }),
          downloadModel: () => Effect.succeed({ models: [linkedModel], cancelled: true }),
        },
      });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const context = yield* Layer.build(NodeServices.layer);
      const call = (path: string, init?: RequestInit) =>
        Effect.promise(() =>
          handler(new Request(`http://localhost/api/voice/${path}`, init), context),
        );
      const oauth = yield* call("cloud/openrouter/callback?state=fixture&code=fixture");
      expect(oauth.status).toBe(404);
      const keys = yield* call("cloud/keys");
      expect(yield* Effect.promise(() => keys.json())).toEqual({
        openai: false,
        xai: false,
        openrouter: false,
        elevenlabs: false,
      });
      const setReference = (key: unknown) =>
        call("cloud/xai/key", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key }),
        });
      const refused = yield* setReference("fixture");
      expect(refused.status).toBe(400);
      expect(yield* Effect.promise(() => refused.json())).toMatchObject({
        reason: "speech_unavailable",
      });
      expect((yield* settings.getSettings).cloudSpeechCredentials.xai).toBe("fixture-saved-key");
      expect((yield* setReference(null)).status).toBe(204);
      expect((yield* settings.getSettings).cloudSpeechCredentials.xai).toBe("");
      const failed = yield* call("cloud/openai/transcribe", {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: encodeSpeechPcmRequest(new Uint8Array(4), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
      });
      expect(failed.status).toBe(400);
      expect(yield* Effect.promise(() => failed.json())).toMatchObject({
        reason: "speech_unavailable",
      });
      const catalog = yield* call("cloud/openrouter/models");
      expect(yield* Effect.promise(() => catalog.json())).toEqual({ models: [] });
      // Naming a path on the environment needs filesystem access, not only settings access.
      const post = (path: string, body: unknown) =>
        call(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const linkSynthesisModel = yield* post("synthesis/local/models/link", { path: "/models" });
      expect(linkSynthesisModel.status).toBe(403);
      expect(linkSynthesis).not.toHaveBeenCalled();
      const synthesisModels = yield* call("synthesis/local/models");
      expect(yield* Effect.promise(() => synthesisModels.text())).not.toContain("/home/someone");
      expect((yield* post("models/link", { path: "/models" })).status).toBe(403);
      const listed = yield* call("models");
      expect(yield* Effect.promise(() => listed.text())).not.toContain("/home/someone");
      const downloaded = yield* post("models/download", { modelId: linkedModel.id });
      expect(downloaded.status).toBe(200);
      const { linkedFrom: _, ...publicModel } = linkedModel;
      expect(yield* Effect.promise(() => downloaded.json())).toEqual({
        models: [publicModel],
        cancelled: true,
      });
    }),
);

effectIt.effect.each([
  {
    error: new SpeechService.SpeechInvalidAudioError({ byteLength: 3, message: "invalid PCM" }),
    reason: "invalid_audio",
  },
  {
    error: new SpeechService.SpeechBusyError({ operation: "transcription" }),
    reason: "speech_busy",
  },
])("returns a typed client error for $reason instead of HTTP 500", ({ error, reason }) =>
  Effect.gen(function* () {
    // Only authentication and the native service are replaced; exercise the actual HTTP handlers and codecs.
    const transcribe = vi.fn(() => Effect.fail(error));
    const { handler, dispose } = makeVoiceHandler({
      auth: principal(AuthOrchestrationOperateScope),
      speech: { transcribe },
    });
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    const request = new Request("http://localhost/api/voice/transcribe", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: encodeSpeechPcmRequest(new Uint8Array(3), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
    });
    const context = yield* Layer.build(NodeServices.layer);
    const response = yield* Effect.promise(() => handler(request, context));
    expect(transcribe).toHaveBeenCalledWith(
      new Uint8Array(3),
      DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      "float32",
    );
    expect(response.status).toBe(400);
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      code: "invalid_request",
      reason,
    });
  }),
);

effectIt.effect(
  "surfaces safe download failure detail on /api/voice/models/download and omits raw defects",
  () =>
    Effect.gen(function* () {
      const tlsCause = new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({
          request: HttpClientRequest.get("https://huggingface.co/secret-org/model?token=secret"),
          cause: new TypeError("fetch failed", {
            cause: Object.assign(new Error("self signed certificate in certificate chain"), {
              code: "SELF_SIGNED_CERT_IN_CHAIN",
            }),
          }),
        }),
      });
      let nextFailure: "tls" | "defect" = "tls";
      const speechLayer = SpeechService.layer.pipe(
        Layer.provide(
          Layer.succeed(
            SpeechModelStore.SpeechModelStore,
            SpeechModelStore.SpeechModelStore.of({
              isReady: () => Effect.succeed(false),
              installedPath: () => Effect.undefined,
              download: () =>
                nextFailure === "tls"
                  ? Effect.fail(tlsCause)
                  : Effect.fail(
                      PlatformError.systemError({
                        _tag: "Unknown",
                        module: "FileSystem",
                        method: "writeFile",
                        cause: new Error("raw /secret/path defect"),
                      }),
                    ),
              link: () => Effect.succeed([]),
              linkedFrom: () => Effect.undefined,
              remove: () => Effect.void,
            }),
          ),
        ),
        Layer.provide(
          Layer.succeed(
            SpeechCleanupTagger.SpeechCleanupTagger,
            SpeechCleanupTagger.SpeechCleanupTagger.of({
              clean: () => Effect.undefined,
              release: Effect.void,
            }),
          ),
        ),
        Layer.provide(serverSettingsLayer),
        Layer.provide(NodeServices.layer),
        Layer.orDie,
      );
      const { handler, dispose } = HttpRouter.toWebHandler(
        makeVoiceRoutes({
          auth: principal(AuthSettingsWriteScope),
          speechLayer,
        }).pipe(Layer.provide(HttpServer.layerServices), Layer.provide(NodeServices.layer)),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const context = yield* Layer.build(NodeServices.layer);
      const post = () =>
        Effect.promise(() =>
          handler(
            new Request("http://localhost/api/voice/models/download", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ modelId: "handy-computer/parakeet-unified-en-0.6b-gguf" }),
            }),
            context,
          ),
        );

      const tlsResponse = yield* post();
      expect(tlsResponse.status).toBe(500);
      const tlsDecoded = yield* decodeInternalError(
        yield* Effect.promise(() => tlsResponse.json()),
      );
      expect(tlsDecoded.detail).toContain("SELF_SIGNED_CERT_IN_CHAIN");
      expect(tlsDecoded.detail).toContain("NODE_USE_SYSTEM_CA=1");
      expect(tlsDecoded.detail).toContain("NODE_EXTRA_CA_CERTS");
      expect(tlsDecoded.detail).not.toContain("token=secret");
      expect(tlsDecoded.message).toBe(tlsDecoded.detail);

      nextFailure = "defect";
      const rawResponse = yield* post();
      expect(rawResponse.status).toBe(500);
      const rawDecoded = yield* decodeInternalError(
        yield* Effect.promise(() => rawResponse.json()),
      );
      expect(rawDecoded.detail).toBeUndefined();
      expect(rawDecoded.message).toBe(
        "The environment failed to answer this request (internal_error).",
      );
    }),
);
