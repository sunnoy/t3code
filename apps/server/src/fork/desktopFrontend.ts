// oxlint-disable effecttsgo/node-builtin-import -- ML-DSA keys and signatures only exist in node:crypto.
import * as NodeCrypto from "node:crypto";

import {
  DESKTOP_FRONTEND_HEADER,
  DESKTOP_FRONTEND_HEARTBEAT_MS,
  DESKTOP_FRONTEND_KEY,
  DESKTOP_FRONTEND_KEY_TYPE,
  DESKTOP_FRONTEND_MAX_BYTES,
  DESKTOP_FRONTEND_PROOF,
  DESKTOP_FRONTEND_WATCH_PATH,
  frontendFingerprint,
  frontendProof,
  isDevProxiedPath,
} from "@t3tools/shared/devProxy";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { requestUrl } from "../requestUrl.ts";

const SIGNING_KEY = "desktop-frontend-ml-dsa-44-key";
const BUILD_POLL_INTERVAL = Duration.seconds(1);

/** Kept with the server's secrets, so trust survives restarts and upgrades. */
const loadIdentity = Effect.fnUntraced(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
) {
  const stored = yield* secrets.get(SIGNING_KEY);
  const key = yield* Effect.try({
    try: () =>
      Option.isSome(stored)
        ? NodeCrypto.createPrivateKey({
            key: Buffer.from(stored.value),
            format: "der",
            type: "pkcs8",
          })
        : // Throws before Node 24.7.
          NodeCrypto.generateKeyPairSync(DESKTOP_FRONTEND_KEY_TYPE).privateKey,
    catch: (cause) =>
      new ServerSecretStore.SecretStoreDecodeError({ resource: "desktop frontend key", cause }),
  });
  if (Option.isNone(stored)) {
    yield* secrets.create(SIGNING_KEY, key.export({ format: "der", type: "pkcs8" }));
  }
  const publicKey = NodeCrypto.createPublicKey(key)
    .export({ format: "der", type: "spki" })
    .toString("base64url");
  const digest = NodeCrypto.createHash("sha256").update(publicKey).digest("hex");
  yield* Effect.logInfo("Serving the web client to desktop apps that trust this server", {
    fingerprint: frontendFingerprint(digest),
  });
  return { key, publicKey };
});

const readBody = Effect.fnUntraced(function* (response: HttpServerResponse.HttpServerResponse) {
  const { body } = response;
  if (body._tag === "Empty") return new Uint8Array();
  if (body._tag === "Uint8Array") return body.body;
  if (body._tag !== "Stream" || (body.contentLength ?? 0) > DESKTOP_FRONTEND_MAX_BYTES) return;
  return Buffer.concat(yield* Stream.runCollect(Stream.orDie(body.stream)));
});

/**
 * Signs the static web client for desktop's "Use Custom Frontend", the way the Vite plugin does in
 * development. Wrap only the static route: compression must stay outside, because the signature
 * covers the uncompressed body.
 */
export const layer = HttpRouter.middleware(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const loadedIdentity = yield* loadIdentity(secrets).pipe(
      Effect.tapCause((cause) =>
        Effect.logWarning("Cannot sign the web client for desktop apps", cause),
      ),
      Effect.option,
      Effect.cached,
    );
    const boot = NodeCrypto.randomUUID();

    // Replacing index.html publishes a new web client without a restart, so it names the instance.
    const currentInstance = (staticDir: string) =>
      fileSystem.stat(path.join(staticDir, "index.html")).pipe(
        Effect.map(({ ino, mtime, size }) =>
          [
            boot,
            Option.getOrElse(ino, () => 0),
            Option.getOrUndefined(mtime)?.getTime(),
            size,
          ].join("-"),
        ),
        Effect.orElseSucceed(() => boot),
      );

    return (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const challenge = request.headers[DESKTOP_FRONTEND_HEADER];
        const url = Option.getOrUndefined(requestUrl(request));
        const { staticDir } = config;
        if (!challenge || !/^[a-f0-9]{32}$/.test(challenge) || !url || !staticDir) {
          return yield* httpEffect;
        }
        if (request.method !== "GET" || isDevProxiedPath(url.pathname)) {
          return HttpServerResponse.empty({ status: 404 });
        }
        const identity = yield* loadedIdentity;
        if (Option.isNone(identity)) return yield* httpEffect;

        const { key, publicKey } = identity.value;
        // Read before the body: a client replaced in between must not pass as the older instance.
        const instance = yield* currentInstance(staticDir);
        const sign = (url?: string, status?: number, type?: string, digest?: string) =>
          NodeCrypto.sign(
            null,
            frontendProof(challenge, instance, url, status, type, digest),
            key,
          ).toString("base64url");

        if (url.pathname === DESKTOP_FRONTEND_WATCH_PATH) {
          // Desktop reloads from the new build when this stream ends.
          const replaced = currentInstance(staticDir).pipe(
            Effect.repeat({
              until: (current) => current !== instance,
              schedule: Schedule.spaced(BUILD_POLL_INTERVAL),
            }),
          );
          return HttpServerResponse.stream(
            Stream.tick(Duration.millis(DESKTOP_FRONTEND_HEARTBEAT_MS)).pipe(
              Stream.map(() => ": ping\n\n"),
              Stream.interruptWhen(replaced),
              Stream.encodeText,
            ),
            {
              contentType: "text/event-stream",
              headers: {
                "cache-control": "no-store, no-transform",
                [DESKTOP_FRONTEND_HEADER]: instance,
                [DESKTOP_FRONTEND_KEY]: publicKey,
                [DESKTOP_FRONTEND_PROOF]: sign(),
              },
            },
          );
        }

        const response = yield* httpEffect;
        const body = yield* readBody(response);
        const status = body ? response.status : 502;
        const contentType = (body && response.headers["content-type"]) ?? "";
        const bytes = body ?? new Uint8Array();
        const digest = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
        return HttpServerResponse.uint8Array(bytes, {
          status,
          contentType,
          headers: {
            ...(body ? response.headers : {}),
            "cache-control": "no-store",
            [DESKTOP_FRONTEND_HEADER]: instance,
            [DESKTOP_FRONTEND_PROOF]: sign(url.pathname + url.search, status, contentType, digest),
          },
        });
      });
  }),
).layer;
