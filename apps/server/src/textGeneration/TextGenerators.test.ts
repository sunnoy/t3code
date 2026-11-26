import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TextGeneratorConfig } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "./TextGenerators.ts";

const ID = ProviderInstanceId.make("router");

const layer = (generator: Partial<TextGeneratorConfig>, policy?: ManagedPolicySummary) =>
  TextGenerators.layer.pipe(
    Layer.provideMerge(
      ServerSettings.layerTest(
        {
          textGenerators: {
            [ID]: { kind: "openaiCompatible", baseUrl: "https://api.test/v1", ...generator },
          },
        },
        policy,
      ),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
  );

const request = {
  operation: "generateThreadTitle",
  cwd: "/unused",
  prompt: "Name this thread.",
  outputSchema: Schema.Struct({ title: Schema.String }),
  modelSelection: { instanceId: ID, model: "some/model" },
} as const;

it.effect.each([
  {
    kind: "openaiCompatible",
    path: "/v1/chat/completions",
    reply: { choices: [{ finish_reason: "stop", message: { content: '{"title":"Fix login"}' } }] },
  },
  {
    kind: "anthropic",
    path: "/v1/messages",
    reply: { stop_reason: "end_turn", content: [{ type: "text", text: '{"title":"Fix login"}' }] },
  },
] as const)("$kind generates structured text with its API's request shape", (api) =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      expect(new URL(String(url)).pathname).toBe(api.path);
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBeNull();
      expect(new Headers(init?.headers).get("x-api-key")).toBeNull();
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe("some/model");
      expect(body.messages).toEqual([{ role: "user", content: "Name this thread." }]);
      return Response.json(api.reply);
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ kind: api.kind })),
    );
    const run = yield* generators.runner(ID);
    expect(run).toBeDefined();
    const result = yield* run!(request).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    expect(result).toEqual({ title: "Fix login" });
    expect(yield* generators.runner(ProviderInstanceId.make("codex"))).toBeUndefined();

    upstream.mockResolvedValueOnce(
      Response.json({ error: { message: "Incorrect API key provided" } }, { status: 401 }),
    );
    const failure = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toMatch(/rejected the API key: Incorrect API key provided$/);
  }),
);

it.effect("a turned-off text generator fails instead of calling its API", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>();
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ enabled: false, label: "OpenRouter" })),
    );
    const run = yield* generators.runner(ID);
    const failure = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toBe("OpenRouter is off. Turn it on in Settings → Providers.");
    expect(upstream).not.toHaveBeenCalled();
  }),
);

it.effect("lists models once per config, following Anthropic pagination, until refreshed", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url) => {
      const parsed = new URL(String(url));
      expect(parsed.pathname).toBe("/v1/models");
      return parsed.searchParams.get("after_id") === "claude-b"
        ? Response.json({ data: [{ id: "claude-a" }], has_more: false })
        : Response.json({
            data: [{ id: "claude-b", display_name: "Claude B" }],
            has_more: true,
            last_id: "claude-b",
          });
    });
    const program = Effect.gen(function* () {
      const generators = yield* TextGenerators.TextGenerators;
      const settings = yield* ServerSettings.ServerSettingsService;
      const list = (refresh?: boolean) =>
        generators
          .listModels({ id: ID, ...(refresh ? { refresh } : {}) })
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));

      expect((yield* list()).models).toEqual([
        { id: "claude-a", name: "claude-a" },
        { id: "claude-b", name: "Claude B" },
      ]);
      yield* list();
      expect(upstream).toHaveBeenCalledTimes(2);

      yield* list(true);
      expect(upstream).toHaveBeenCalledTimes(4);

      yield* settings.updateSettings({
        textGenerators: {
          [ID]: {
            kind: "anthropic",
            baseUrl: "https://api.test/v1",
            apiKey: "",
            label: "Updated label",
            enabled: true,
          },
        },
      });
      yield* list();
      expect(upstream).toHaveBeenCalledTimes(6);
    });
    yield* program.pipe(Effect.provide(layer({ kind: "anthropic" })));
  }),
);

it.effect("rejects authenticated model APIs before sending a request", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>();
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ apiKey: "saved-key" })),
    );
    const run = yield* generators.runner(ID);
    const generation = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    const listing = yield* Effect.flip(
      generators
        .listModels({ id: ID, refresh: true })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(generation.detail).toBe("Use a provider instance for authenticated text generation.");
    expect(listing.detail).toBe(generation.detail);
    expect(upstream).not.toHaveBeenCalled();
  }),
);

it.effect("accepts null optional model names and content text", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/v1/messages") {
        return Response.json({
          stop_reason: "end_turn",
          content: [
            { type: "thinking", text: null },
            { type: "text", text: '{"title":"Fix login"}' },
          ],
        });
      }
      return String(url).includes("anthropic.test")
        ? Response.json({ data: [{ id: "claude-sonnet", display_name: null }], has_more: false })
        : Response.json({ data: [{ id: "gpt-4o", name: null }] });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ kind: "anthropic", apiKey: "secret" })),
    );
    const openAIModels = yield* generators
      .listModels({
        id: ProviderInstanceId.make("openai-draft"),
        config: {
          kind: "openaiCompatible",
          baseUrl: "https://openai.test/v1",
          apiKey: "secret",
          enabled: true,
        },
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(openAIModels.models).toEqual([{ id: "gpt-4o", name: "gpt-4o" }]);

    const anthropicModels = yield* generators
      .listModels({
        id: ProviderInstanceId.make("anthropic-draft"),
        config: {
          kind: "anthropic",
          baseUrl: "https://anthropic.test/v1",
          apiKey: "secret",
          enabled: true,
        },
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(anthropicModels.models).toEqual([{ id: "claude-sonnet", name: "claude-sonnet" }]);

    const run = yield* generators.runner(ID);
    const result = yield* run!(request).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    expect(result).toEqual({ title: "Fix login" });
  }),
);

it.effect.each([
  {
    name: "skips gemini and minimax substrings",
    models: ["gemini-2.5-pro", "minimax-m2.5", "gpt-4o-mini"],
    expected: "gpt-4o-mini",
  },
  {
    name: "skips words that only contain a small token",
    models: ["minicpm-v2", "nanobots", "flashlight", "haikus", "gemini-2.5-flash"],
    expected: "gemini-2.5-flash",
  },
  {
    name: "falls back to the first model",
    models: ["gemini-2.5-pro", "minimax-m2.5"],
    expected: "gemini-2.5-pro",
  },
])("picks the right automatic test model: $name", ({ models, expected }) =>
  Effect.gen(function* () {
    let sentModel: string | undefined;
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith("/chat/completions")) {
        sentModel = JSON.parse(String(init?.body)).model;
        return Response.json({
          model: sentModel,
          choices: [{ finish_reason: "stop", message: { content: "OK" } }],
        });
      }
      return Response.json({ data: models.map((id) => ({ id })) });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ apiKey: "secret" })),
    );
    const tested = yield* generators
      .listModels({ id: ID, test: true })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(tested.testedModel).toBe(expected);
    expect(sentModel).toBe(expected);
  }),
);
