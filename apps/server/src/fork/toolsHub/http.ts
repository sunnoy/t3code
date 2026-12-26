/**
 * Fork-only HTTP routes for `/tools-hub` and `/api/fork/tools-hub/*`.
 * Reuses T3's native EnvironmentAuth, ServerSettingsService, AgentMcpServers,
 * McpGateway, and ProviderRegistry without touching official desktop schemas.
 */
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { McpServerConfig, McpServerName } from "@t3tools/contracts/agentTools";
import { type ServerSettings } from "@t3tools/contracts/settings";
import {
  normalizeToolsHubConfig,
  readToolsHubConfigSync,
  resolveInstanceMemoryRuleSync,
  scanToolsHubSourcesSync,
  syncAntigravityInstanceSkillsSync,
  writeToolsHubConfigSync,
} from "@t3tools/shared/toolsHub";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import * as AgentMcpServers from "../../mcp/AgentMcpServers.ts";
import * as McpGateway from "../../mcp/McpGateway.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { requestUrl } from "../../requestUrl.ts";
import * as ServerSettingsModule from "../../serverSettings.ts";
import { TOOLS_HUB_HTML } from "./ui.ts";

const decodeMcpServerName = Schema.decodeUnknownEffect(McpServerName);
const decodeMcpServerConfig = Schema.decodeUnknownEffect(McpServerConfig);

function jsonResponse(body: unknown, status = 200) {
  return HttpServerResponse.text(JSON.stringify(body), {
    status,
    contentType: "application/json; charset=utf-8",
    headers: { "Cache-Control": "no-store" },
  });
}

function redactMcpServersForClient(servers: ServerSettings["mcpServers"]): Record<string, unknown> {
  const redactVars = (
    vars: ReadonlyArray<{
      readonly name: string;
      readonly value: string;
      readonly sensitive: boolean;
      readonly valueRedacted?: boolean;
    }>,
  ) =>
    vars.map((v) =>
      v.sensitive
        ? {
            name: v.name,
            value: "",
            sensitive: true,
            valueRedacted: v.value.length > 0 || v.valueRedacted === true,
          }
        : { name: v.name, value: v.value, sensitive: false },
    );

  return Object.fromEntries(
    Object.entries(servers).map(([name, cfg]) => [
      name,
      {
        enabled: cfg.enabled,
        transport:
          cfg.transport.type === "http"
            ? {
                type: "http",
                url: cfg.transport.url,
                headers: redactVars(cfg.transport.headers),
                ...(cfg.transport.oauth === undefined
                  ? {}
                  : {
                      oauth: {
                        clientId: cfg.transport.oauth.clientId,
                        ...(cfg.transport.oauth.issuer
                          ? { issuer: cfg.transport.oauth.issuer }
                          : {}),
                        ...(cfg.transport.oauth.tokenEndpoint
                          ? { tokenEndpoint: cfg.transport.oauth.tokenEndpoint }
                          : {}),
                        ...(cfg.transport.oauth.clientSecret === undefined
                          ? {}
                          : {
                              clientSecret: cfg.transport.oauth.clientSecret.sensitive
                                ? {
                                    value: "",
                                    sensitive: true,
                                    valueRedacted:
                                      cfg.transport.oauth.clientSecret.value.length > 0 ||
                                      cfg.transport.oauth.clientSecret.valueRedacted === true,
                                  }
                                : cfg.transport.oauth.clientSecret,
                            }),
                      },
                    }),
              }
            : {
                type: "stdio",
                command: cfg.transport.command,
                args: [...cfg.transport.args],
                env: redactVars(cfg.transport.env),
              },
      },
    ]),
  );
}

function checkSameOriginCsrf(request: HttpServerRequest.HttpServerRequest): boolean {
  const origin = request.headers.origin;
  if (!origin) return true;
  const reqUrl = Option.getOrUndefined(requestUrl(request));
  if (!reqUrl) return false;
  try {
    return new URL(origin).origin === reqUrl.origin;
  } catch {
    return false;
  }
}

const authenticateToolsHub = Effect.fn("ToolsHub.authenticate")(function* (requireWrite: boolean) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth
    .authenticateHttpRequest(request)
    .pipe(Effect.orElseSucceed(() => undefined));
  if (session === undefined) {
    return {
      ok: false as const,
      response: jsonResponse({ error: "Authentication required" }, 401),
    };
  }
  if (requireWrite) {
    if (!checkSameOriginCsrf(request)) {
      return {
        ok: false as const,
        response: jsonResponse({ error: "Cross-origin write blocked" }, 403),
      };
    }
    if (!session.scopes.includes(AuthSettingsWriteScope)) {
      return {
        ok: false as const,
        response: jsonResponse({ error: "Missing settings write scope" }, 403),
      };
    }
  }
  return { ok: true as const, session };
});

const buildToolsHubStatePayload = Effect.fn("ToolsHub.buildStatePayload")(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const agentMcpServers = yield* Effect.serviceOption(AgentMcpServers.AgentMcpServers);

  const config = readToolsHubConfigSync(serverConfig.stateDir);
  const skills = scanToolsHubSourcesSync(config.sources);
  const settings = yield* serverSettings.getSettings;
  const providers = yield* providerRegistry.getProviders;
  const discoveredAgentMcpServers = Option.isSome(agentMcpServers)
    ? (yield* agentMcpServers.value.list.pipe(Effect.orElseSucceed(() => ({ servers: [] }))))
        .servers
    : [];

  const memoryPreviewByInstance = Object.fromEntries(
    providers.map((p) => [
      p.instanceId,
      resolveInstanceMemoryRuleSync(serverConfig.stateDir, p.instanceId).text,
    ]),
  );

  return {
    config,
    skills,
    memoryPreviewByInstance,
    mcpServers: redactMcpServersForClient(settings.mcpServers),
    discoveredAgentMcpServers,
    providers: providers.map((p) => ({
      instanceId: p.instanceId,
      driver: p.driver,
      displayName: p.displayName ?? p.instanceId,
      enabled: p.enabled,
    })),
  };
});

const syncAllAntigravityInstances = Effect.fn("ToolsHub.syncAllAntigravity")(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providers = yield* providerRegistry.getProviders;
  for (const p of providers) {
    if (p.driver === "antigravity") {
      syncAntigravityInstanceSkillsSync(serverConfig.stateDir, p.instanceId);
    }
  }
});

export const layerToolsHubRoutes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/tools-hub",
    Effect.succeed(
      HttpServerResponse.text(TOOLS_HUB_HTML, {
        status: 200,
        contentType: "text/html; charset=utf-8",
        headers: { "Cache-Control": "no-cache" },
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/api/fork/tools-hub",
    Effect.gen(function* () {
      const auth = yield* authenticateToolsHub(false);
      if (!auth.ok) return auth.response;
      const payload = yield* buildToolsHubStatePayload();
      return jsonResponse(payload);
    }).pipe(Effect.catch((error) => Effect.succeed(jsonResponse({ error: String(error) }, 500)))),
  ),
  HttpRouter.add(
    "PUT",
    "/api/fork/tools-hub/config",
    Effect.gen(function* () {
      const auth = yield* authenticateToolsHub(true);
      if (!auth.ok) return auth.response;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const rawBody = yield* request.json;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const next = normalizeToolsHubConfig(rawBody);
      writeToolsHubConfigSync(serverConfig.stateDir, next);
      yield* syncAllAntigravityInstances();
      const gateway = yield* Effect.serviceOption(McpGateway.McpGateway);
      if (Option.isSome(gateway)) {
        const settings = yield* ServerSettingsModule.ServerSettingsService;
        yield* settings.getSettings.pipe(
          Effect.flatMap(gateway.value.policyChanged),
          Effect.ignore,
        );
      }
      const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
      yield* Effect.forkDetach(providerRegistry.refresh().pipe(Effect.ignore));
      const payload = yield* buildToolsHubStatePayload();
      return jsonResponse(payload);
    }).pipe(Effect.catch((error) => Effect.succeed(jsonResponse({ error: String(error) }, 400)))),
  ),
  HttpRouter.add(
    "POST",
    "/api/fork/tools-hub/rescan",
    Effect.gen(function* () {
      const auth = yield* authenticateToolsHub(false);
      if (!auth.ok) return auth.response;
      yield* syncAllAntigravityInstances();
      const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
      yield* providerRegistry.refresh().pipe(Effect.ignore);
      const payload = yield* buildToolsHubStatePayload();
      return jsonResponse(payload);
    }).pipe(Effect.catch((error) => Effect.succeed(jsonResponse({ error: String(error) }, 500)))),
  ),
  HttpRouter.add(
    "POST",
    "/api/fork/tools-hub/mcp",
    Effect.gen(function* () {
      const auth = yield* authenticateToolsHub(true);
      if (!auth.ok) return auth.response;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const raw = (yield* request.json) as { readonly name?: unknown; readonly config?: unknown };
      const name = yield* decodeMcpServerName(raw?.name);
      const config = yield* decodeMcpServerConfig(raw?.config);
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* serverSettings.updateSettings({
        mcpServers: { [name]: config },
      });
      const gateway = yield* Effect.serviceOption(McpGateway.McpGateway);
      if (Option.isSome(gateway)) {
        yield* gateway.value.serverChanged(name).pipe(Effect.ignore);
      }
      const payload = yield* buildToolsHubStatePayload();
      return jsonResponse(payload);
    }).pipe(Effect.catch((error) => Effect.succeed(jsonResponse({ error: String(error) }, 400)))),
  ),
  HttpRouter.add(
    "DELETE",
    "/api/fork/tools-hub/mcp/:name",
    Effect.gen(function* () {
      const auth = yield* authenticateToolsHub(true);
      if (!auth.ok) return auth.response;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const reqUrl = Option.getOrUndefined(requestUrl(request));
      const rawName = decodeURIComponent(reqUrl?.pathname.split("/").pop() ?? "");
      const name = yield* decodeMcpServerName(rawName);
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* serverSettings.updateSettings({
        mcpServers: { [name]: null },
      });
      const gateway = yield* Effect.serviceOption(McpGateway.McpGateway);
      if (Option.isSome(gateway)) {
        yield* gateway.value.serverChanged(name).pipe(Effect.ignore);
      }
      const payload = yield* buildToolsHubStatePayload();
      return jsonResponse(payload);
    }).pipe(Effect.catch((error) => Effect.succeed(jsonResponse({ error: String(error) }, 400)))),
  ),
);
