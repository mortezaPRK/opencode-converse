import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  appendFileSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createServer, Server, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { object, type RealtimeBridgeConfig } from "../config.js";
import { stateDir } from "../client/engine.js";
import { MAX_FRAME_BYTES } from "../protocol.js";
import {
  REALTIME_MODEL,
  RealtimeSession,
  type RealtimeSessionOptions,
  type RealtimeSocket,
} from "./session.js";

const MAX_BODY = 64 * 1024;
const MAX_MESSAGE = Math.ceil(MAX_FRAME_BYTES / 3) * 4 + MAX_BODY;
const MAX_PENDING_TOKENS = 256;
const SECRET_PATH = "/v1/realtime/client_secrets";
const REALTIME_PATH = "/v1/realtime";
const TOKEN_PROTOCOL = "openai-insecure-api-key.";
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const SHUTDOWN_REASON = "Converse Realtime is shutting down";

export interface RealtimeServerOptions
  extends RealtimeSessionOptions, Pick<RealtimeBridgeConfig, "host" | "port" | "auth"> {
  sharePort?: boolean;
}

export interface RealtimeRegistration {
  url?: string;
  unregister(): Promise<void>;
}

/** A registered location. Its key is how OpenCode names the location when it requests a token. */
interface Handler extends RealtimeServerOptions {
  key: string;
}

interface Connection {
  handler: Handler;
  model: string;
  socket?: RealtimeSocket;
  session?: RealtimeSession;
  done?: Promise<void>;
}

interface SharedListener {
  handlers: Set<Handler>;
  ready: ReturnType<typeof startRealtimeListener>;
  closing?: Promise<void>;
}

const LISTENERS = Symbol.for("@mortz.prk/opencode-converse/realtime-listeners");
const processGlobal = globalThis as typeof globalThis & {
  [LISTENERS]?: Map<string, SharedListener>;
};
const listeners = (processGlobal[LISTENERS] ??= new Map());

export async function registerRealtimeHandler(
  options: RealtimeServerOptions,
): Promise<RealtimeRegistration> {
  const { host, port } = options;
  const handler = { ...options, key: bridgeKey(options.ctx.location) };
  const address = `${host.includes(":") ? `[${host}]` : host}:${port}`;
  let entry = listeners.get(address);
  // Keep the address reserved until the previous transport has stopped.
  while (entry?.closing) {
    await entry.closing.catch(() => {});
    entry = listeners.get(address);
  }
  if (!entry) {
    const handlers = new Set<Handler>();
    entry = { handlers, ready: startRealtimeListener(host, port, handlers) };
    listeners.set(address, entry);
  }
  const shared = entry;
  shared.handlers.add(handler);
  const listener = await shared.ready;
  listener.updateSharing();
  let disposal: Promise<void> | undefined;
  return {
    url: listener.url,
    unregister() {
      if (disposal) return disposal;
      shared.handlers.delete(handler);
      listener.updateSharing();
      if (shared.handlers.size) {
        disposal = Promise.resolve(listener.disconnect(handler));
      } else {
        shared.closing = disposal = Promise.resolve()
          .then(() => listener.close())
          .finally(() => listeners.delete(address));
      }
      return disposal;
    },
  };
}

// Bun is provided by the OpenCode host and is not needed for Node clients/tests.
interface BunSocket {
  data: Connection;
  send(text: string): void;
  close(code: number, reason: string): void;
}
interface BunServer {
  port: number;
  stop(force: boolean): void | Promise<void>;
  upgrade(request: Request, options: { data: Connection; headers?: HeadersInit }): boolean;
}
interface BunAPI {
  serve(options: {
    hostname: string;
    port: number;
    fetch(request: Request, server: BunServer): Response | Promise<Response> | undefined;
    websocket: {
      maxPayloadLength: number;
      backpressureLimit: number;
      closeOnBackpressureLimit: boolean;
      idleTimeout: number;
      open(socket: BunSocket): void;
      message(socket: BunSocket, message: string | Buffer): void;
      close(socket: BunSocket): void;
    };
  }): BunServer;
}

function isUpgrade(value: string | null | undefined) {
  return value?.toLowerCase() === "websocket";
}

function bearer(authorization: string | null | undefined) {
  return /^Bearer\s+(\S+)$/iu.exec(authorization ?? "")?.[1];
}

function protocols(value: string | null | undefined) {
  return value?.split(",").map((protocol) => protocol.trim()) ?? [];
}

async function readBody(body: AsyncIterable<Uint8Array>): Promise<string | undefined> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of body) {
    length += chunk.length;
    if (length > MAX_BODY) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length).toString("utf8");
}

/** A masked RFC 6455 text socket for Node hosts, with bounded fragmented messages. */
function nodeSocket(
  socket: Duplex,
  head: Buffer,
  onText: (text: string) => void,
  onClose: () => void,
): RealtimeSocket {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let fragments = Buffer.alloc(0);
  let fragmentBytes = 0;
  let fragmented = false;
  let closing = false;
  let header: Buffer | undefined;
  let frame: { opcode: number; final: boolean; size: number } | undefined;

  const packet = (opcode: number, payload: Buffer) => {
    const size = payload.length;
    const header = Buffer.alloc(size < 126 ? 2 : size <= 65535 ? 4 : 10);
    header[0] = 0x80 | opcode;
    if (size < 126) header[1] = size;
    else if (size <= 65535) {
      header[1] = 126;
      header.writeUInt16BE(size, 2);
    } else {
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(size), 2);
    }
    return Buffer.concat([header, payload]);
  };
  const finish = (payload: Buffer) => {
    if (closing || socket.destroyed) return;
    closing = true;
    const timeout = setTimeout(() => socket.destroy(), 1000).unref();
    socket.once("close", () => clearTimeout(timeout));
    socket.end(packet(8, payload), () => socket.destroy());
  };
  const close = (code: number, reason: string) => {
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code);
    payload.write(reason, 2);
    finish(payload);
  };
  const write = (opcode: number, payload: Buffer) => {
    if (closing || !socket.writable) return;
    if (socket.writableLength + payload.length > MAX_MESSAGE * 3)
      return close(1008, "Client is too slow");
    socket.write(packet(opcode, payload));
  };
  socket.on("error", () => socket.destroy());
  socket.once("close", onClose);
  socket.on("end", () => socket.end());
  if (head.length) socket.unshift(head);
  socket.on("readable", () => {
    while (!closing && !socket.destroyed) {
      if (!frame) {
        header ??= (socket.read(2) as Buffer | null) ?? undefined;
        if (!header) return;
        const opcode = header[0]! & 0x0f;
        const final = (header[0]! & 0x80) !== 0;
        const marker = header[1]! & 0x7f;
        if (header[0]! & 0x70 || !(header[1]! & 0x80) || (opcode >= 8 && (!final || marker > 125)))
          return close(1002, "Invalid WebSocket frame");
        let size = marker;
        if (marker >= 126) {
          const extended = socket.read(marker === 126 ? 2 : 8) as Buffer | null;
          if (!extended) return;
          const length =
            marker === 126 ? BigInt(extended.readUInt16BE()) : extended.readBigUInt64BE();
          if (length < (marker === 126 ? 126n : 65536n))
            return close(1002, "Invalid WebSocket length");
          if (length > MAX_MESSAGE) return close(1009, "WebSocket message exceeds limit");
          size = Number(length);
        }
        frame = { opcode, final, size };
        header = undefined;
      }
      const data = socket.read(frame.size + 4) as Buffer | null;
      if (!data) return;
      for (let i = 4; i < data.length; i++) data[i] = data[i]! ^ data[i % 4]!;
      const payload = data.subarray(4);
      const { opcode, final } = frame;
      frame = undefined;
      if (opcode === 8) {
        if (payload.length === 1) return close(1002, "Invalid close frame");
        return finish(payload);
      }
      if (opcode === 9) {
        write(10, payload);
        continue;
      }
      if (opcode === 10) continue;
      if (opcode === 2) return close(1003, "Text frames required");
      if (fragmented ? opcode !== 0 : opcode !== 1) return close(1002, "Invalid text frame");
      let message = payload;
      if (!final || fragmented) {
        const length = fragmentBytes + payload.length;
        if (length > MAX_MESSAGE) return close(1009, "WebSocket message exceeds limit");
        if (length > fragments.length) {
          const expanded = Buffer.allocUnsafe(
            Math.min(MAX_MESSAGE, Math.max(length, fragments.length * 2)),
          );
          fragments.copy(expanded, 0, 0, fragmentBytes);
          fragments = expanded;
        }
        payload.copy(fragments, fragmentBytes);
        fragmentBytes = length;
        fragmented = !final;
        if (!final) continue;
        message = fragments.subarray(0, fragmentBytes);
        fragments = Buffer.alloc(0);
        fragmentBytes = 0;
      }
      let text: string;
      try {
        text = decoder.decode(message);
      } catch {
        return close(1007, "Invalid WebSocket text");
      }
      onText(text);
    }
  });
  return { send: (text) => write(1, Buffer.from(text)), close };
}

async function httpResponse(response: ServerResponse, result: Response) {
  const body = await result.text();
  result.headers.forEach((value, key) => response.setHeader(key, value));
  response.writeHead(result.status).end(body);
}

/** Plugin console output is not captured by OpenCode, so diagnostics go to a bounded file in the state folder. */
const LOG_LIMIT = 512 * 1024;
function diagnostic(line: string) {
  try {
    const directory = stateDir();
    const file = join(directory, "realtime.log");
    mkdirSync(directory, { recursive: true });
    try {
      if (statSync(file).size > LOG_LIMIT) truncateSync(file, 0);
    } catch {
      // No log yet.
    }
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // Diagnostics must never affect the conversation.
  }
}

/** One redacted line per inbound request, so remote clients can be diagnosed. Never logs tokens. */
function logRequest(
  method: string | undefined,
  url: string | undefined,
  header: (name: string) => string | string[] | null | undefined,
  remote?: string,
) {
  const text = (name: string) => {
    const value = header(name);
    return Array.isArray(value) ? value.join(",") : (value ?? "-");
  };
  const auth = text("authorization");
  const offered = text("sec-websocket-protocol").replace(
    /openai-insecure-api-key\.\S+/gu,
    "openai-insecure-api-key.<redacted>",
  );
  diagnostic(
    `Converse Realtime request: ${method ?? "?"} ${(url ?? "/").replace(/\?.*/u, (query) => query)} from=${remote ?? "-"} ua=${JSON.stringify(text("user-agent"))} origin=${text("origin")} upgrade=${text("upgrade")} bearer=${auth === "-" ? "no" : "yes"} protocols=${offered} xff=${text("x-forwarded-for")}`,
  );
}

/**
 * Key OpenCode presents to request client tokens for one location. OpenCode uses the settings of
 * the location the call is for, so the key also says which project the call belongs to.
 */
export function bridgeKey(location: { directory: string; workspaceID?: string }): string {
  return createHmac("sha256", bridgeSecret())
    .update(JSON.stringify([location.directory, location.workspaceID ?? null]))
    .digest("base64url");
}

/** Kept in a private file because several OpenCode processes may use the one bridge that got the port. */
function bridgeSecret(): string {
  const directory = stateDir();
  const file = join(directory, "realtime-secret");
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  mkdirSync(directory, { recursive: true });
  const staged = `${file}.${randomBytes(8).toString("hex")}`;
  writeFileSync(staged, randomBytes(32).toString("base64url"), { mode: 0o600 });
  try {
    // Unlike a rename, a link never replaces a secret another process just published.
    linkSync(staged, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    rmSync(staged, { force: true });
  }
  return readFileSync(file, "utf8");
}

function sameKey(a: string, b: string) {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** One bridge that also answers on OpenCode's port. */
interface Sharer {
  /** The request carries a key or token this bridge gave out. */
  claims(request: IncomingMessage): boolean;
  onRequest(request: IncomingMessage, response: ServerResponse): void;
  onUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void;
}

const SHARING = Symbol.for("@mortz.prk/opencode-converse/realtime-sharing");
const sharingGlobal = globalThis as typeof globalThis & {
  [SHARING]?: { sharers: Set<Sharer>; unpatch?: () => void };
};
const sharing = (sharingGlobal[SHARING] ??= { sharers: new Set() });

/** Marks a bridge's own server, which answers for itself. */
const DEDICATED = Symbol.for("@mortz.prk/opencode-converse/realtime-server");

/**
 * Answer the Realtime paths on every other node:http server in this process. OpenCode has no plugin
 * HTTP routes, but its listener is such a server and plugins share its process. The prototype
 * is patched because plugins load after the listener started and cannot reach the instance.
 */
function shareServers(sharer: Sharer): () => void {
  sharing.sharers.add(sharer);
  sharing.unpatch ??= patchServers(sharing.sharers);
  return () => {
    sharing.sharers.delete(sharer);
    if (sharing.sharers.size) return;
    sharing.unpatch?.();
    sharing.unpatch = undefined;
  };
}

function patchServers(sharers: Set<Sharer>): () => void {
  const prototype = Server.prototype;
  const own = Object.hasOwn(prototype, "emit");
  const original = prototype.emit as (this: Server, event: string, ...args: unknown[]) => boolean;
  let shared = true;
  const emit = function (this: Server, event: string, ...args: unknown[]): boolean {
    if (shared && (event === "request" || event === "upgrade") && !(DEDICATED in this)) {
      const request = args[0] as IncomingMessage;
      const path = request.url?.split("?", 1)[0];
      if (path === SECRET_PATH || path === REALTIME_PATH) {
        // Projects may configure different bridges. A request none of them knows is refused
        // by any one of them.
        const all = [...sharers];
        const sharer = all.find((candidate) => candidate.claims(request)) ?? all[0]!;
        if (event === "request") sharer.onRequest(request, args[1] as ServerResponse);
        else sharer.onUpgrade(request, args[1] as Duplex, args[2] as Buffer);
        return true;
      }
    }
    return original.call(this, event, ...args);
  };
  prototype.emit = emit;
  return () => {
    shared = false;
    // Someone else (such as tracing) may have wrapped it since; then it stays as a pass-through.
    if (prototype.emit !== emit) return;
    if (own) prototype.emit = original;
    else delete (prototype as Partial<Server>).emit;
  };
}

async function startRealtimeListener(host: string, bindPort: number, handlers: Set<Handler>) {
  /** Outstanding client tokens and the location each was requested for. */
  const tokens = new Map<string, { expiry: number; key: string }>();
  let active: Connection | undefined;
  let closing: Promise<void> | undefined;

  const prune = (now: number) => {
    for (const [token, { expiry }] of tokens) if (expiry <= now) tokens.delete(token);
  };
  // `shared`: the request came in on OpenCode's port, which only opted-in locations may use.
  const reachable = (shared: boolean) =>
    [...handlers].filter((handler) => !shared || handler.sharePort);
  const keyHolder = (authorization: string | null | undefined, shared: boolean) => {
    const offered = bearer(authorization) ?? "";
    return reachable(shared).find(({ auth, key }) => auth === "ephemeral" && sameKey(offered, key));
  };
  const knownToken = (authorization: string | null | undefined, offered: string[]) =>
    [
      bearer(authorization),
      ...offered
        .filter((item) => item.startsWith(TOKEN_PROTOCOL))
        .map((item) => item.slice(TOKEN_PROTOCOL.length)),
    ].find((item) => item !== undefined && tokens.has(item));
  const mint = (
    authorization: string | null | undefined,
    text: string | undefined,
    shared: boolean,
  ): Response => {
    if (!handlers.size || closing) return new Response("Service Unavailable", { status: 503 });
    const handler = keyHolder(authorization, shared);
    if (!handler) {
      diagnostic("Converse Realtime client secret rejected: 401 Unauthorized");
      return new Response("Unauthorized", { status: 401 });
    }
    if (text === undefined) return new Response("Payload Too Large", { status: 413 });
    let seconds = 60;
    try {
      if (text.trim()) {
        const value = object(JSON.parse(text));
        if (value.expires_after !== undefined) {
          const expiry = object(value.expires_after);
          if (expiry.anchor !== undefined && expiry.anchor !== "created_at")
            throw new Error("Invalid expiry anchor");
          if (expiry.seconds !== undefined) {
            if (typeof expiry.seconds !== "number" || !Number.isFinite(expiry.seconds))
              throw new Error("Invalid expiry duration");
            seconds = Math.max(1, Math.min(600, Math.floor(expiry.seconds)));
          }
        }
      }
    } catch {
      return new Response("Invalid client secret request", { status: 400 });
    }
    const now = Date.now();
    prune(now);
    if (tokens.size >= MAX_PENDING_TOKENS) tokens.delete(tokens.keys().next().value!);
    const value = `ek_converse_${randomBytes(24).toString("base64url")}`;
    const expiry = now + seconds * 1000;
    const expires_at = Math.floor(expiry / 1000);
    tokens.set(value, { expiry, key: handler.key });
    return Response.json({ value, expires_at }, { headers: { "Cache-Control": "no-store" } });
  };

  const authorize = (
    authorization: string | null | undefined,
    offered: string[],
    shared: boolean,
  ) => {
    if (!handlers.size || closing) return { status: 503, reason: "Service Unavailable" };
    const rejected = (status: number, reason: string) => {
      diagnostic(`Converse Realtime upgrade rejected: ${status} ${reason}`);
      return { status, reason };
    };
    prune(Date.now());
    const token = knownToken(authorization, offered);
    const key = token && tokens.get(token)?.key;
    // Keyless locations cannot be told apart, so the first one registered answers.
    const handler = key
      ? reachable(shared).find((candidate) => candidate.key === key)
      : shared
        ? undefined
        : reachable(shared).find((candidate) => candidate.auth === "none");
    if (!handler) return rejected(401, "Unauthorized");
    if (active) return rejected(409, "Conflict");
    return { handler, token, protocol: offered.includes("realtime") ? "realtime" : undefined };
  };
  const reserve = (url: URL, handler: Handler): Connection =>
    (active = { handler, model: url.searchParams.get("model") || REALTIME_MODEL });
  const open = (connection: Connection, socket: RealtimeSocket) => {
    if (closing || connection.done) return socket.close(1001, SHUTDOWN_REASON);
    connection.socket = socket;
    connection.session = new RealtimeSession(socket, connection.handler, connection.model);
  };
  const release = (connection: Connection) => {
    connection.done ??= Promise.resolve().then(async () => {
      try {
        await connection.session?.close();
      } finally {
        if (active === connection) active = undefined;
      }
    });
    void connection.done.catch(() => {});
    return connection.done;
  };
  const disconnect = async (connection: Connection) => {
    if (connection.done) return connection.done;
    try {
      connection.socket?.close(1001, SHUTDOWN_REASON);
    } finally {
      await release(connection);
    }
  };

  const requestURL = (request: IncomingMessage) => new URL(request.url ?? "/", "http://localhost");
  const onRequest = (request: IncomingMessage, response: ServerResponse, shared: boolean) => {
    void (async () => {
      logRequest(
        request.method,
        request.url,
        (name) => request.headers[name],
        request.socket.remoteAddress,
      );
      const url = requestURL(request);
      if (url.pathname === SECRET_PATH && request.method === "POST")
        return httpResponse(
          response,
          mint(
            request.headers.authorization,
            await readBody(request.iterator({ destroyOnReturn: false })),
            shared,
          ),
        );
      const status = url.pathname === REALTIME_PATH && request.method === "GET" ? 426 : 404;
      response.writeHead(status).end();
    })().catch(() => {
      if (!response.headersSent && !response.destroyed) response.writeHead(400).end();
    });
  };
  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer, shared: boolean) => {
    logRequest(
      request.method,
      request.url,
      (name) => request.headers[name],
      request.socket.remoteAddress,
    );
    const reject = (status: number, reason: string) => {
      socket.on("error", () => socket.destroy());
      socket.end(
        `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        () => socket.destroy(),
      );
    };
    let url: URL;
    try {
      url = requestURL(request);
    } catch {
      return reject(400, "Bad Request");
    }
    if (url.pathname !== REALTIME_PATH || request.method !== "GET") return reject(404, "Not Found");
    const key = request.headers["sec-websocket-key"];
    if (
      !isUpgrade(request.headers.upgrade) ||
      request.headers["sec-websocket-version"] !== "13" ||
      typeof key !== "string" ||
      !/^[A-Za-z0-9+/]{22}==$/.test(key) ||
      Buffer.from(key, "base64").toString("base64") !== key
    )
      return reject(400, "Bad Request");
    const offered = protocols(request.headers["sec-websocket-protocol"]);
    const auth = authorize(request.headers.authorization, offered, shared);
    if (!auth.handler) return reject(auth.status, auth.reason);
    const connection = reserve(url, auth.handler);
    if (auth.token) tokens.delete(auth.token);
    const accept = createHash("sha1")
      .update(key + WS_GUID)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${auth.protocol ? "Sec-WebSocket-Protocol: realtime\r\n" : ""}\r\n`,
    );
    open(
      connection,
      nodeSocket(
        socket,
        head,
        (text) => connection.session?.receive(text),
        () => {
          void release(connection);
        },
      ),
    );
  };

  const authority = host.includes(":") ? `[${host}]` : host;
  let unshare: (() => void) | undefined;
  let stop: () => void | Promise<void> = () => {};
  let port: number | undefined;
  const bun = (globalThis as typeof globalThis & { Bun?: BunAPI }).Bun;
  try {
    if (typeof bun?.serve === "function") {
      const server = bun.serve({
        hostname: host,
        port: bindPort,
        fetch(request, server) {
          logRequest(request.method, request.url, (name) => request.headers.get(name));
          const url = new URL(request.url);
          if (url.pathname === SECRET_PATH && request.method === "POST") {
            // Bun's Fetch body is an async iterable, including when streamed.
            const body = request.body as
              | (ReadableStream<Uint8Array> & AsyncIterable<Uint8Array>)
              | null;
            const authorization = request.headers.get("Authorization");
            return body
              ? readBody(body).then(
                  (text) => mint(authorization, text, false),
                  () => new Response("Bad Request", { status: 400 }),
                )
              : mint(authorization, "", false);
          }
          if (url.pathname !== REALTIME_PATH || request.method !== "GET")
            return new Response("Not Found", { status: 404 });
          if (!isUpgrade(request.headers.get("Upgrade")))
            return new Response("Upgrade Required", { status: 426 });
          const auth = authorize(
            request.headers.get("Authorization"),
            protocols(request.headers.get("Sec-WebSocket-Protocol")),
            false,
          );
          if (!auth.handler) return new Response(auth.reason, { status: auth.status });
          const connection = reserve(url, auth.handler);
          if (
            !server.upgrade(request, {
              data: connection,
              headers: auth.protocol ? { "Sec-WebSocket-Protocol": auth.protocol } : undefined,
            })
          ) {
            active = undefined;
            return new Response("Bad WebSocket upgrade", { status: 400 });
          }
          if (auth.token) tokens.delete(auth.token);
          return undefined;
        },
        websocket: {
          maxPayloadLength: MAX_MESSAGE,
          backpressureLimit: MAX_MESSAGE * 3,
          closeOnBackpressureLimit: true,
          idleTimeout: 0,
          open(socket) {
            open(socket.data, socket);
          },
          message(socket, text) {
            if (typeof text === "string") socket.data.session?.receive(text);
            else socket.close(1003, "Text frames required");
          },
          close(socket) {
            void release(socket.data);
          },
        },
      });
      stop = () => server.stop(true);
      port = server.port;
    } else {
      const server = createServer((request, response) => onRequest(request, response, false));
      server.on("upgrade", (request, socket, head) => onUpgrade(request, socket, head, false));
      Object.assign(server, { [DEDICATED]: true });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(bindPort, host, () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("Converse Realtime did not bind");
      port = address.port;
      stop = () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        });
    }
  } catch (error) {
    // Usually another OpenCode process has the port. Locations still load and can share theirs.
    console.warn(`Converse Realtime could not listen on ${authority}:${bindPort}:`, error);
  }

  return {
    url: port === undefined ? undefined : `http://${authority}:${port}`,
    /** Answer on OpenCode's port exactly while some location asks for it. */
    updateSharing() {
      if (!closing && reachable(true).length)
        unshare ??= shareServers({
          claims: ({ headers }) =>
            !!keyHolder(headers.authorization, true) ||
            !!knownToken(headers.authorization, protocols(headers["sec-websocket-protocol"])),
          onRequest: (request, response) => onRequest(request, response, true),
          onUpgrade: (request, socket, head) => onUpgrade(request, socket, head, true),
        });
      else {
        unshare?.();
        unshare = undefined;
      }
    },
    async disconnect(handler: Handler) {
      const connection = active;
      if (connection?.handler !== handler) return;
      await disconnect(connection);
    },
    close() {
      closing ??= Promise.resolve().then(async () => {
        unshare?.();
        tokens.clear();
        const connection = active;
        const disconnected = connection ? disconnect(connection) : undefined;
        const results = await Promise.allSettled([Promise.resolve().then(stop), disconnected]);
        const failure = results.find((result) => result.status === "rejected");
        if (failure) throw failure.reason;
      });
      return closing;
    },
  };
}
