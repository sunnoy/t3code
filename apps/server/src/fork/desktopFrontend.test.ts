// oxlint-disable effecttsgo/node-builtin-import -- verifies signatures the way Electron's main process does.
import * as NodeCrypto from "node:crypto";

import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DESKTOP_FRONTEND_HEADER,
  DESKTOP_FRONTEND_KEY,
  DESKTOP_FRONTEND_KEY_TYPE,
  DESKTOP_FRONTEND_PROOF,
  DESKTOP_FRONTEND_WATCH_PATH,
  frontendProof,
} from "@t3tools/shared/devProxy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import * as DesktopFrontend from "./desktopFrontend.ts";

const CHALLENGE = "0123456789abcdef0123456789abcdef";
const SIGNED = { [DESKTOP_FRONTEND_HEADER]: CHALLENGE };
const APP_JS = `export const build = "${"first".repeat(400)}";`;

const makeClient = Effect.fn(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const staticDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-frontend-" });
  yield* fs.writeFileString(path.join(staticDir, "index.html"), "<p>first</p>");
  yield* fs.writeFileString(path.join(staticDir, "app.js"), APP_JS);
  return { staticDir, index: path.join(staticDir, "index.html") };
});

/** Each call is a separate server process as far as the signing key is concerned. */
const serve = Effect.fn(function* (staticDir: string) {
  const config = yield* ServerConfig.ServerConfig;
  const services = yield* Layer.build(
    HttpRouter.serve(
      ServerHttp.layerStaticAndDevRoute.pipe(
        Layer.provide(DesktopFrontend.layer),
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ServerHttp.layerHttpCompression),
        Layer.provideMerge(NodeHttpPlatform.layer),
      ),
      { disableListenLog: true },
    ).pipe(
      Layer.provideMerge(ServerConfig.layer({ ...config, staticDir })),
      Layer.provideMerge(NodeHttpServer.layerTest),
    ),
  ).pipe(Effect.provideService(Layer.CurrentMemoMap, Layer.makeMemoMapUnsafe()));
  const client = Context.get(services, HttpClient.HttpClient);
  return (url: string, headers: Record<string, string> = {}) =>
    client.execute(HttpClientRequest.get(url, { headers }));
});

const openWatch = Effect.fn(function* (request: Effect.Success<ReturnType<typeof serve>>) {
  const response = yield* request(DESKTOP_FRONTEND_WATCH_PATH, SIGNED);
  const instance = response.headers[DESKTOP_FRONTEND_HEADER]!;
  const publicKey = response.headers[DESKTOP_FRONTEND_KEY]!;
  const key = NodeCrypto.createPublicKey({
    key: Buffer.from(publicKey, "base64url"),
    format: "der",
    type: "spki",
  });
  expect(key.asymmetricKeyType).toBe(DESKTOP_FRONTEND_KEY_TYPE);
  expect(response.headers["content-type"]).toBe("text/event-stream");
  const verify = (proof: Uint8Array, signature: string | undefined) =>
    NodeCrypto.verify(null, proof, key, Buffer.from(signature ?? "", "base64url"));
  expect(verify(frontendProof(CHALLENGE, instance), response.headers[DESKTOP_FRONTEND_PROOF])).toBe(
    true,
  );
  return { instance, publicKey, verify, closed: Stream.runDrain(response.stream) };
});

it.layer(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-desktop-frontend-test-" }).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer)),
  ),
  { excludeTestServices: true },
)("desktop frontend", (it) => {
  it.effect("signs the uncompressed web client and leaves other requests alone", () =>
    Effect.gen(function* () {
      const { staticDir } = yield* makeClient();
      const request = yield* serve(staticDir);
      const { instance, verify } = yield* openWatch(request);

      for (const [url, type, body] of [
        ["/", "text/html; charset=utf-8", "<p>first</p>"],
        ["/thread/one?tab=2", "text/html; charset=utf-8", "<p>first</p>"],
        ["/app.js", "text/javascript", APP_JS],
      ] as const) {
        const response = yield* request(url, { ...SIGNED, "accept-encoding": "gzip" });
        const received = new Uint8Array(yield* response.arrayBuffer);
        const digest = NodeCrypto.createHash("sha256").update(received).digest("hex");
        expect(new TextDecoder().decode(received)).toBe(body);
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(response.headers[DESKTOP_FRONTEND_HEADER]).toBe(instance);
        expect(
          verify(
            frontendProof(CHALLENGE, instance, url, 200, type, digest),
            response.headers[DESKTOP_FRONTEND_PROOF],
          ),
        ).toBe(true);
      }

      expect((yield* request("/api/auth/session", SIGNED)).status).toBe(404);
      for (const headers of [{}, { [DESKTOP_FRONTEND_HEADER]: "not-a-challenge" }]) {
        const response = yield* request("/app.js", headers);
        expect(response.headers["cache-control"]).toBe("no-cache");
        expect(response.headers[DESKTOP_FRONTEND_PROOF]).toBeUndefined();
        expect(yield* response.text).toBe(APP_JS);
      }
    }),
  );

  it.effect("ends the watch stream once index.html is replaced", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { staticDir, index } = yield* makeClient();
      const request = yield* serve(staticDir);
      const before = yield* openWatch(request);

      // Same size, as two builds usually are.
      yield* fs.writeFileString(`${index}.next`, "<p>again</p>");
      yield* fs.rename(`${index}.next`, index);
      yield* before.closed.pipe(Effect.timeout("5 seconds"));

      const after = yield* openWatch(request);
      expect(after.instance).not.toBe(before.instance);
      expect(after.publicKey).toBe(before.publicKey);
    }),
  );

  it.effect("keeps its key, but not its instance, across restarts", () =>
    Effect.gen(function* () {
      const { staticDir } = yield* makeClient();
      const first = yield* openWatch(yield* serve(staticDir));
      const second = yield* openWatch(yield* serve(staticDir));
      expect(second.publicKey).toBe(first.publicKey);
      expect(second.instance).not.toBe(first.instance);
    }),
  );
});
