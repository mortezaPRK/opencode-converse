import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter, on, once } from "node:events";
import { createServer as createHttpServer, request, Server } from "node:http";
import { createConnection, createServer } from "node:net";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { startRuntime } from "../dist/client/runtime.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALREADY_RUNNING, acquireConversationLock } from "../dist/client/lock.js";
import { parseRealtimeBridgeConfig } from "../dist/config.js";
import plugin from "../dist/index.js";
import { bridgeKey, registerRealtimeHandler } from "../dist/realtime/index.js";
import { WORKER_UPDATE_MARKER } from "../dist/rpc.js";
import { parseOptions, Supervisor, SUPERVISOR_KEY } from "../dist/supervisor.js";

const HOST = "127.0.0.1";
const REALTIME_PATH = "/v1/realtime";
const SECRET_PATH = `${REALTIME_PATH}/client_secrets`;
const MODEL = "converse-realtime";
const DIRECTORY = "/realtime-test";
const SUPERVISOR_ID = "ses_voice";
const WORKER_ID = "ses_existing_worker";
const CODING_MODEL = { providerID: "test", id: "coding" };
const SUPERVISOR_OPTIONS = { supervisorModel: CODING_MODEL, workerModel: CODING_MODEL };

const PCM_IN = 0x01;
const CLEAR_IN = 0x02;
const PCM_OUT = 0x11;
const FLUSH_OUT = 0x12;
const END_OUT = 0x13;
const HEADER_BYTES = 13;
const wait = () => AbortSignal.timeout(5_000);

function sdkFixture(directory = DIRECTORY) {
  const events = new EventEmitter();
  const location = { directory };
  const worker = { id: WORKER_ID, agent: "build", title: "Existing worker", time: {}, location };
  const sessions = new Map([[WORKER_ID, worker]]);
  const storage = new Map();
  const subscriptions = [];
  let sequence = 0;
  const publish = (type, data) =>
    events.emit("sdk", {
      id: `evt_${++sequence}`,
      type,
      data: { sessionID: SUPERVISOR_ID, ...data },
      location,
      durable: { seq: sequence },
    });
  const ctx = {
    location,
    model: { list: async () => ({ data: [{ ...CODING_MODEL, enabled: true }] }) },
    event: {
      async *subscribe({ signal, types }) {
        subscriptions.push(signal);
        const stream = on(events, "sdk", { signal });
        try {
          yield { type: "server.connected", data: {} };
          for await (const [event] of stream) if (types.includes(event.type)) yield event;
        } catch (error) {
          if (!signal.aborted) throw error;
        } finally {
          await stream.return();
        }
      },
    },
    session: {
      create: async (input) => {
        const session = { id: SUPERVISOR_ID, ...input };
        sessions.set(session.id, session);
        return session;
      },
      get: async ({ sessionID }) => sessions.get(sessionID),
      update: async ({ sessionID, ...input }) => Object.assign(sessions.get(sessionID), input),
      synthetic: async () => {},
      prompt: async (input, options) => {
        const id = `inbox_user_${sequence + 1}`;
        events.emit("prompt", { input, options, id });
        return { id };
      },
      interrupt: async (input) => {
        events.emit("interrupt", input);
        publish("session.execution.interrupted");
      },
    },
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => storage.set(key, value),
      remove: async (key) => storage.delete(key),
    },
  };
  return { ctx, events, publish, subscriptions, sessions, worker, storage };
}

/** The fixture replaces the Rust process only; startRuntime still owns JSON-lines I/O. */
function runtimeFixture() {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kills = [];
  proc.kill = (signal) => {
    proc.kills.push(signal);
    proc.emit("close", null, signal);
    return true;
  };
  proc.stdin = new Writable({
    write(chunk, _encoding, done) {
      const message = JSON.parse(chunk.toString());
      proc.emit("host", message);
      if (message.type === "shutdown") queueMicrotask(() => proc.emit("close", 0, null));
      done();
    },
  });
  return {
    proc,
    factory(options) {
      proc.emit("args", options.args);
      const runtime = startRuntime({ ...options, spawn: () => proc });
      queueMicrotask(() => proc.stdout.write('{"type":"hello","protocol":4}\n'));
      return runtime;
    },
    engine(message) {
      proc.stdout.write(`${JSON.stringify(message)}\n`);
    },
  };
}

async function realtimeFixture(t, auth = "none", state = undefined, sharePort = false) {
  const sdk = sdkFixture();
  const runtime = runtimeFixture();
  const supervisor = new Supervisor(sdk.ctx, parseOptions(SUPERVISOR_OPTIONS));
  const server = await registerRealtimeHandler({
    host: HOST,
    port: 0,
    auth,
    sharePort,
    ctx: sdk.ctx,
    supervisor,
    packageRoot: ".",
    runtimeFactory: runtime.factory,
    ...(state ? { state } : {}),
  });
  t.after(() => server.unregister());
  assert.ok(server.url);
  return { ...sdk, ...runtime, supervisor, server };
}

async function listen(t, port = 0) {
  const server = createServer().listen(port, HOST);
  await once(server, "listening", { signal: wait() });
  t.after(() => {
    if (server.listening) return closeListener(server);
  });
  return server;
}

function closeListener(server) {
  return new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

async function pluginFixture(t, origin, directory) {
  const sdk = sdkFixture(directory);
  const providers = [];
  const disposed = [];
  const registering = (name) => ({ dispose: async () => disposed.push(name) });
  const modelList = Promise.withResolvers();
  const modelListEntered = Promise.withResolvers();
  const dispose = await plugin.setup({
    ...sdk.ctx,
    options: {
      ...SUPERVISOR_OPTIONS,
      realtimeBridge: {
        enabled: true,
        publicBaseURL: `${origin}/v1/`,
        port: Number(new URL(origin).port),
        auth: "ephemeral",
      },
    },
    model: {
      list: () => {
        modelListEntered.resolve();
        return modelList.promise;
      },
    },
    agent: { transform: async () => registering("agent") },
    tool: { transform: async () => registering("tool") },
    session: { ...sdk.ctx.session, hook: async () => registering("session") },
    rpc: { register: async () => registering("rpc") },
    provider: {
      transform: async (edit) => {
        edit({ add: (provider) => providers.push(provider) });
        return registering("provider");
      },
    },
  });
  let disposal;
  const unregister = () => (disposal ??= dispose());
  t.after(() => {
    modelList.resolve({ data: [] });
    return unregister();
  });
  return { ...sdk, providers, disposed, modelList, modelListEntered, unregister };
}

function wsURL(baseURL) {
  const url = new URL(`${REALTIME_PATH}?model=${MODEL}`, baseURL);
  url.protocol = "ws:";
  return url;
}

function openSocket(baseURL, options) {
  const socket = new WebSocket(wsURL(baseURL), options);
  const messages = on(socket, "message", { signal: wait(), close: ["close"] });
  return {
    socket,
    closed: once(socket, "close", { signal: wait() }).then(([event]) => event),
    send: (event) => socket.send(JSON.stringify(event)),
    async next(type) {
      const { value, done } = await messages.next();
      assert.ok(!done, `WebSocket closed before ${type}`);
      const message = JSON.parse(value[0].data);
      assert.equal(message.type, type, JSON.stringify(message));
      assert.match(message.event_id, /^event_/);
      return message;
    },
  };
}

async function mint(baseURL, input, directory = DIRECTORY) {
  const response = await fetch(new URL(SECRET_PATH, baseURL), {
    method: "POST",
    headers: { authorization: `Bearer ${bridgeKey({ directory })}` },
    ...(input && { body: JSON.stringify(input) }),
    signal: wait(),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const secret = await response.json();
  assert.deepEqual(Object.keys(secret).sort(), ["expires_at", "value"]);
  assert.match(secret.value, /^ek_converse_[A-Za-z0-9_-]{32}$/);
  assert.ok(Number.isInteger(secret.expires_at));
  return secret;
}

// A failed WebSocket handshake does not expose the HTTP status to a WebSocket client.
function upgradeStatus(baseURL, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request(new URL(REALTIME_PATH, baseURL), {
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        "Sec-WebSocket-Version": "13",
        ...headers,
      },
      signal: wait(),
    });
    req.on("response", (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    req.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    req.on("error", reject);
    req.end();
  });
}

function encodeFrame(type, generation, pcm = Buffer.alloc(0)) {
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt8(type);
  header.writeBigUInt64LE(generation, 1);
  header.writeUInt32LE(pcm.length, 9);
  return Buffer.concat([header, pcm]);
}

async function connectAudio(t, { port, token }) {
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const socket = createConnection({ host: HOST, port });
  t.after(() => socket.destroy());
  const closed = once(socket, "close", { signal: wait() });
  const data = on(socket, "data", { signal: wait(), close: ["close"] });
  await once(socket, "connect", { signal: wait() });
  let pending = Buffer.alloc(0);
  return {
    closed,
    write: (bytes) => socket.write(bytes),
    send: (...frames) => socket.write(Buffer.concat(frames)),
    async next() {
      for (;;) {
        if (pending.length >= HEADER_BYTES) {
          const end = HEADER_BYTES + pending.readUInt32LE(9);
          if (end <= pending.length) {
            const frame = pending.subarray(0, end);
            pending = pending.subarray(end);
            return frame;
          }
        }
        const { value, done } = await data.next();
        assert.ok(!done, "Audio pipe closed before the next frame");
        pending = Buffer.concat([pending, value[0]]);
      }
    },
  };
}

async function connectRuntime(t, fixture) {
  const args = once(fixture.proc, "args", { signal: wait() });
  const init = once(fixture.proc, "host", { signal: wait() });
  const ws = openSocket(fixture.server.url);
  const created = await ws.next("session.created");
  assert.equal(created.session.model, MODEL);
  assert.deepEqual(await args, [["run", "--headless"]]);
  const [message] = await init;
  const { headlessAudio } = message.settings;
  assert.deepEqual(message, {
    type: "init",
    protocol: 4,
    settings: {
      headlessAudio: { port: headlessAudio.port, token: headlessAudio.token },
      participants: [{ id: "a1", name: "Converse", voice: "default" }],
    },
  });
  const pipe = await connectAudio(t, headlessAudio);
  return { ws, pipe, headlessAudio, session: created.session };
}

function pcm16(samples) {
  // Samples are signed little-endian, mono at 24 samples per millisecond.
  const pcm = Buffer.alloc(samples * 2);
  for (let sample = 0; sample < samples; sample++)
    pcm.writeInt16LE(sample * 23 - 12000, sample * 2);
  return pcm;
}

/** `started` is the speech_started event, or reads it once the prompt has revealed it. */
async function promptTurn(fixture, ws, text, started) {
  const prompted = once(fixture.events, "prompt", { signal: wait() });
  fixture.engine({ type: "prompt", turn: 1, speaker: "a1", addressed: false, text });
  if (typeof started === "function") started = await started();
  const stopped = await ws.next("input_audio_buffer.speech_stopped");
  assert.equal(stopped.item_id, started.item_id);
  assert.ok(stopped.audio_end_ms >= started.audio_start_ms);
  const transcription = await ws.next("conversation.item.input_audio_transcription.completed");
  assert.equal(transcription.transcript, text);
  assert.equal(transcription.item_id, stopped.item_id);
  const [{ input, options, id }] = await prompted;
  assert.deepEqual(input, { sessionID: SUPERVISOR_ID, text });
  assert.ok(options.signal instanceof AbortSignal);
  fixture.engine({ type: "status", state: "thinking", speaker: "a1" });
  return id;
}

function startReply(fixture, inboxID, assistantMessageID) {
  fixture.publish("session.execution.started");
  fixture.publish("session.inbox.delivered", { inboxID });
  fixture.publish("session.step.started", { assistantMessageID });
}

async function responseDone(ws, id, status) {
  const audio = await ws.next("response.audio.done");
  assert.equal(audio.response_id, id);
  const { response } = await ws.next("response.done");
  assert.equal(response.id, id);
  assert.equal(response.status, status);
}

test("realtime options default to disabled and validate the bind address and public API URL", () => {
  const defaults = {
    enabled: false,
    host: HOST,
    port: 8765,
    auth: "ephemeral",
    sharePort: false,
  };
  assert.deepEqual(parseOptions({}), { runtime: {} });
  assert.equal(parseRealtimeBridgeConfig(undefined), undefined);
  assert.deepEqual(parseOptions({ realtimeBridge: {} }), { realtimeBridge: defaults, runtime: {} });
  assert.deepEqual(
    parseRealtimeBridgeConfig({ enabled: true, publicBaseURL: "http://localhost:8765/v1" }),
    { ...defaults, enabled: true, publicBaseURL: "http://localhost:8765/v1" },
  );
  assert.deepEqual(
    parseRealtimeBridgeConfig({
      enabled: true,
      host: "::1",
      port: 0,
      auth: "none",
      publicBaseURL: "https://converse.example/v1///",
    }),
    {
      enabled: true,
      host: "::1",
      port: 0,
      auth: "none",
      sharePort: false,
      publicBaseURL: "https://converse.example/v1",
    },
  );
  assert.equal(parseRealtimeBridgeConfig({ host: "localhost", port: 65535 }).port, 65535);
  assert.throws(() => parseOptions({ realtimeBridge: { enabled: true } }), /publicBaseURL/);
  for (const [key, invalid] of Object.entries({
    enabled: [1, "true", null],
    port: [-1, 2.5, 65536, "8765", NaN],
    host: ["", "  ", "local host", "host:43", "http://localhost", "127.0.0.1\n", 42],
    auth: ["bearer", true, null],
    sharePort: [1, "true", null],
    publicBaseURL: [
      "",
      "/v1",
      "https:/localhost/v1",
      "ftp://localhost/v1",
      "https://",
      "https://user:pass@localhost/v1",
      "http://localhost/v1?q=1",
      "http://localhost/v1#fragment",
    ],
  })) {
    for (const value of invalid)
      assert.throws(() => parseRealtimeBridgeConfig({ [key]: value }), new RegExp(key));
  }
  assert.equal(parseRealtimeBridgeConfig({ sharePort: true }).sharePort, true);
  assert.throws(
    () => parseRealtimeBridgeConfig({ sharePort: true, auth: "none" }),
    /sharePort requires auth/,
  );
  for (const value of [null, [], true])
    assert.throws(() => parseRealtimeBridgeConfig(value), /Expected an object/);
  assert.throws(
    () => parseOptions({ realtimeBridge: { apiKey: "invalid" } }),
    /Unknown option: apiKey/,
  );
  assert.throws(() => parseOptions({ realtime: true }), /Unknown option: realtime/);
});

test("plugin locations share the Realtime listener and hand off new sessions on disposal", async (t) => {
  const portProbe = await listen(t);
  const { port } = portProbe.address();
  await closeListener(portProbe);
  const origin = `http://${HOST}:${port}`;
  const [first, second] = await Promise.all([
    pluginFixture(t, origin, `${DIRECTORY}/first`),
    pluginFixture(t, origin, `${DIRECTORY}/second`),
  ]);

  assert.equal(first.providers.length, 1);
  const [{ info, models }] = first.providers;
  assert.equal(info.id, "converse");
  assert.equal(info.activation, "enabled");
  assert.equal(models.length, 1);
  assert.equal(models[0].id, MODEL);
  assert.equal(models[0].providerID, "converse");
  assert.equal(models[0].type, "realtime");
  assert.deepEqual(models[0].realtime, {
    protocol: "openai-realtime",
    transports: ["websocket"],
    auth: "ephemeral",
  });
  const locations = [first, second].map((fixture) => fixture.ctx.location);
  for (const [index, fixture] of [first, second].entries())
    assert.deepEqual(fixture.providers[0].models[0].settings, {
      baseURL: `${origin}/v1`,
      apiKey: bridgeKey(locations[index]),
    });
  const firstSecret = await mint(origin, undefined, locations[0].directory);
  const firstSocket = openSocket(origin, [
    "realtime",
    `openai-insecure-api-key.${firstSecret.value}`,
  ]);
  assert.equal((await firstSocket.next("session.created")).session.model, MODEL);
  await first.modelListEntered.promise;

  // Each token reaches the location it was requested for, whichever loaded first.
  const staleSecret = await mint(origin, undefined, locations[0].directory);
  const secondSecret = await mint(origin, undefined, locations[1].directory);
  const headers = { Authorization: `Bearer ${secondSecret.value}` };
  assert.equal(await upgradeStatus(origin, headers), 409);
  const firstDisposal = first.unregister();
  assert.equal((await firstSocket.closed).code, 1001);
  first.modelList.resolve({ data: [] });
  await firstDisposal;
  assert.equal(await upgradeStatus(origin, { Authorization: `Bearer ${staleSecret.value}` }), 401);

  const secondSocket = openSocket(origin, { headers });
  assert.equal((await secondSocket.next("session.created")).session.model, MODEL);
  await second.modelListEntered.promise;

  const secondDisposal = second.unregister();
  assert.equal((await secondSocket.closed).code, 1001);
  second.modelList.resolve({ data: [] });
  await secondDisposal;
  for (const fixture of [first, second]) {
    assert.deepEqual(fixture.disposed.sort(), ["agent", "provider", "rpc", "session", "tool"]);
    assert.ok(fixture.subscriptions.every((signal) => signal.aborted));
  }
  await listen(t, port);
});

test("a port held by another listener only warns once and leaves plugin registrations active", async (t) => {
  const portProbe = await listen(t);
  const { port } = portProbe.address();
  const origin = `http://${HOST}:${port}`;
  const warn = t.mock.method(console, "warn", () => {});
  const first = await pluginFixture(t, origin, `${DIRECTORY}/first`);
  const second = await pluginFixture(t, origin, `${DIRECTORY}/second`);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /Converse Realtime could not listen/);
  for (const fixture of [first, second]) {
    assert.equal(fixture.providers[0].models[0].id, MODEL);
    assert.deepEqual(fixture.disposed, []);
    await fixture.unregister();
    assert.deepEqual(fixture.disposed.sort(), ["agent", "provider", "rpc", "session", "tool"]);
  }
  await closeListener(portProbe);
  await pluginFixture(t, origin, DIRECTORY);
  await mint(origin);
});

test("separately loaded Realtime server modules reuse the process listener", async (t) => {
  const { server } = await realtimeFixture(t, "ephemeral");
  const duplicate = await import("../dist/realtime/server.js?duplicate");
  const { ctx } = sdkFixture(`${DIRECTORY}/duplicate`);
  const registration = await duplicate.registerRealtimeHandler({
    host: HOST,
    port: 0,
    auth: "ephemeral",
    ctx,
    supervisor: new Supervisor(ctx, parseOptions(SUPERVISOR_OPTIONS)),
    packageRoot: ".",
  });
  t.after(() => registration.unregister());
  assert.equal(registration.url, server.url);
  await server.unregister();
  await mint(registration.url, undefined, `${DIRECTORY}/duplicate`);
});

test("sharePort answers only the Realtime paths on a server that was already listening", async (t) => {
  const hits = [];
  const host = createHttpServer((req, res) => {
    hits.push(req.url);
    res.writeHead(204).end();
  });
  host.on("upgrade", (req, socket) => {
    hits.push(`upgrade ${req.url}`);
    socket.end("HTTP/1.1 418 Host\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  host.listen(0, HOST);
  await once(host, "listening", { signal: wait() });
  t.after(() => {
    host.close();
    host.closeAllConnections();
  });
  const origin = `http://${HOST}:${host.address().port}`;
  const status = async (path, init) =>
    (await fetch(new URL(path, origin), { ...init, signal: wait() })).status;
  const emit = Server.prototype.emit;

  const { server } = await realtimeFixture(t, "ephemeral", undefined, true);
  assert.equal(await status(SECRET_PATH, { method: "POST" }), 401);
  assert.equal(await upgradeStatus(origin), 401);
  assert.equal(await status(REALTIME_PATH), 426);
  const { value } = await mint(origin);
  const ws = openSocket(origin, { headers: { Authorization: `Bearer ${value}` } });
  await ws.next("session.created");
  assert.deepEqual(hits, []);

  // The bridge's own port keeps working, and everything else still reaches the host.
  await mint(server.url);
  assert.equal(await status("/api/info"), 204);
  assert.equal(await status(`${REALTIME_PATH}/other`), 204);
  assert.deepEqual(hits.splice(0), ["/api/info", `${REALTIME_PATH}/other`]);

  // A later wrapper stays in place when we leave; ours then only passes through.
  const ours = Server.prototype.emit;
  const wrapper = function (...args) {
    return ours.apply(this, args);
  };
  Server.prototype.emit = wrapper;
  t.after(() => {
    delete Server.prototype.emit;
  });
  await server.unregister();
  assert.equal((await ws.closed).code, 1001);
  assert.equal(Server.prototype.emit, wrapper);
  assert.equal(await status(SECRET_PATH, { method: "POST" }), 204);
  assert.equal(await upgradeStatus(origin), 418);
  assert.deepEqual(hits, [SECRET_PATH, `upgrade ${REALTIME_PATH}`]);

  delete Server.prototype.emit;
  const again = await realtimeFixture(t, "ephemeral", undefined, true);
  assert.notEqual(Server.prototype.emit, emit);
  await again.server.unregister();
  assert.equal(Server.prototype.emit, emit);
});

test("a call reaches its own project even when another loaded first", async (t) => {
  const { server } = await realtimeFixture(t, "ephemeral");
  const { ctx } = sdkFixture(`${DIRECTORY}/other`);
  const contexts = [];
  const other = await registerRealtimeHandler({
    host: HOST,
    port: 0,
    auth: "ephemeral",
    ctx,
    supervisor: new Supervisor(ctx, parseOptions(SUPERVISOR_OPTIONS)),
    packageRoot: ".",
    runtimeFactory: () => {},
    bridgeFactory: (options) => {
      contexts.push(options.target.directory);
      return { start: async () => {}, stop: async () => {} };
    },
  });
  t.after(() => other.unregister());
  const { value } = await mint(server.url, undefined, `${DIRECTORY}/other`);
  const ws = openSocket(server.url, { headers: { Authorization: `Bearer ${value}` } });
  await ws.next("session.created");
  while (!contexts.length) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(contexts, [`${DIRECTORY}/other`]);
});

test("OpenCode's port serves only locations that share it, even without the bridge port", async (t) => {
  const host = createHttpServer((_req, res) => res.writeHead(204).end());
  host.on("upgrade", (_req, socket) => socket.destroy());
  host.listen(0, HOST);
  await once(host, "listening", { signal: wait() });
  t.after(() => {
    host.close();
    host.closeAllConnections();
  });
  const origin = `http://${HOST}:${host.address().port}`;
  const taken = await listen(t);
  const warn = t.mock.method(console, "warn", () => {});
  const emit = Server.prototype.emit;
  const register = (name, auth, sharePort) => {
    const { ctx } = sdkFixture(`${DIRECTORY}/${name}`);
    return registerRealtimeHandler({
      host: HOST,
      port: taken.address().port,
      auth,
      sharePort,
      ctx,
      supervisor: new Supervisor(ctx, parseOptions(SUPERVISOR_OPTIONS)),
      packageRoot: ".",
      runtimeFactory: () => {},
      bridgeFactory: () => ({ start: async () => {}, stop: async () => {} }),
    });
  };
  const keyless = await register("keyless", "none", false);
  const quiet = await register("quiet", "ephemeral", false);
  assert.equal(Server.prototype.emit, emit);
  const sharing = await register("sharing", "ephemeral", true);
  t.after(() => Promise.all([keyless, quiet, sharing].map((item) => item.unregister())));
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(sharing.url, undefined);

  assert.equal(await upgradeStatus(origin), 401);
  const request = (directory) =>
    fetch(new URL(SECRET_PATH, origin), {
      method: "POST",
      headers: { authorization: `Bearer ${bridgeKey({ directory })}` },
      signal: wait(),
    });
  assert.equal((await request(`${DIRECTORY}/quiet`)).status, 401);
  const { value } = await mint(origin, undefined, `${DIRECTORY}/sharing`);
  const ws = openSocket(origin, { headers: { Authorization: `Bearer ${value}` } });
  await ws.next("session.created");

  await sharing.unregister();
  assert.equal((await ws.closed).code, 1001);
  assert.equal(Server.prototype.emit, emit);
  assert.equal((await request(`${DIRECTORY}/sharing`)).status, 204);
});

test("projects with different bridge settings can all share OpenCode's port", async (t) => {
  const host = createHttpServer((_req, res) => res.writeHead(204).end());
  host.on("upgrade", (_req, socket) => socket.destroy());
  host.listen(0, HOST);
  await once(host, "listening", { signal: wait() });
  t.after(() => {
    host.close();
    host.closeAllConnections();
  });
  const origin = `http://${HOST}:${host.address().port}`;
  const emit = Server.prototype.emit;
  const register = (name, address) => {
    const { ctx } = sdkFixture(`${DIRECTORY}/${name}`);
    return registerRealtimeHandler({
      host: address,
      port: 0,
      auth: "ephemeral",
      sharePort: true,
      ctx,
      supervisor: new Supervisor(ctx, parseOptions(SUPERVISOR_OPTIONS)),
      packageRoot: ".",
      runtimeFactory: () => {},
      bridgeFactory: () => ({ start: async () => {}, stop: async () => {} }),
    });
  };
  const first = await register("first", HOST);
  const second = await register("second", "localhost");
  t.after(() => Promise.all([first.unregister(), second.unregister()]));
  assert.notEqual(first.url, second.url);
  const call = async (name) => {
    const { value } = await mint(origin, undefined, `${DIRECTORY}/${name}`);
    const ws = openSocket(origin, { headers: { Authorization: `Bearer ${value}` } });
    await ws.next("session.created");
    ws.socket.close(1000);
    await ws.closed;
  };
  await call("first");
  await call("second");
  assert.equal(await upgradeStatus(origin), 401);

  await first.unregister();
  assert.notEqual(Server.prototype.emit, emit);
  await call("second");
  await second.unregister();
  assert.equal(Server.prototype.emit, emit);
});

test("only OpenCode's key can request client secrets", async (t) => {
  const { server } = await realtimeFixture(t, "ephemeral");
  for (const headers of [{}, { authorization: "Bearer converse-local" }]) {
    const response = await fetch(new URL(SECRET_PATH, server.url), {
      method: "POST",
      headers,
      signal: wait(),
    });
    assert.equal(response.status, 401);
  }
  await mint(server.url);
});

test("ephemeral client secrets honor their TTL and only admit one bearer-authenticated upgrade", async (t) => {
  const { server } = await realtimeFixture(t, "ephemeral");
  const before = Math.floor(Date.now() / 1000);
  const secret = await mint(server.url, { expires_after: { anchor: "created_at", seconds: 22 } });
  assert.ok(secret.expires_at >= before + 22);
  assert.ok(secret.expires_at <= Math.floor(Date.now() / 1000) + 22);
  const headers = { Authorization: `Bearer ${secret.value}` };
  const ws = openSocket(server.url, { headers });
  await ws.next("session.created");
  assert.equal(ws.socket.protocol, "");
  ws.socket.close(1000);
  assert.equal((await ws.closed).code, 1000);
  assert.equal(await upgradeStatus(server.url, headers), 401);
});

test("expired, invalid, and missing client secrets are rejected with HTTP 401", async (t) => {
  const { server } = await realtimeFixture(t, "ephemeral");
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ["Date"], now });
  const secret = await mint(server.url, { expires_after: { seconds: 1 } });
  assert.equal(secret.expires_at, now / 1000 + 1);
  t.mock.timers.setTime(now + 1000);
  for (const headers of [
    {},
    { Authorization: "Bearer invalid" },
    { Authorization: `Bearer ${secret.value}` },
    { "Sec-WebSocket-Protocol": `realtime, openai-insecure-api-key.${secret.value}` },
  ]) {
    assert.equal(await upgradeStatus(server.url, headers), 401);
  }
});

test("browser-style subprotocol auth negotiates realtime without echoing the token", async (t) => {
  const { server } = await realtimeFixture(t, "ephemeral");
  const { value } = await mint(server.url);
  const ws = openSocket(server.url, ["realtime", `openai-insecure-api-key.${value}`]);
  await ws.next("session.created");
  assert.equal(ws.socket.protocol, "realtime");
  assert.equal(
    await upgradeStatus(server.url, {
      "Sec-WebSocket-Protocol": `realtime, openai-insecure-api-key.${value}`,
    }),
    401,
  );
});

test("keyless Realtime streams PCM16, VAD, transcripts, supervisor replies, and idle announcements", async (t) => {
  const fixture = await realtimeFixture(t);
  const { ws, pipe, headlessAudio, session } = await connectRuntime(t, fixture);
  const rejectedPipe = await connectAudio(t, headlessAudio);
  const wrongToken = (headlessAudio.token[0] === "0" ? "1" : "0") + headlessAudio.token.slice(1);
  rejectedPipe.write(wrongToken);
  await rejectedPipe.closed;
  assert.equal(ws.socket.protocol, "");
  assert.equal(session.input_audio_format, "pcm16");
  assert.equal(session.output_audio_format, "pcm16");
  assert.deepEqual(session.turn_detection, { type: "server_vad" });
  ws.send({ type: "session.update", session: { input_audio_format: "pcm16" } });
  assert.deepEqual((await ws.next("session.updated")).session, session);

  const input = pcm16(480);
  ws.send({
    type: "input_audio_buffer.append",
    audio: Buffer.alloc(input.length).toString("base64"),
  });
  ws.send({ type: "input_audio_buffer.clear" });
  await ws.next("input_audio_buffer.cleared");
  ws.send({ type: "input_audio_buffer.append", audio: input.toString("base64") });
  ws.send({ type: "input_audio_buffer.append", audio: "bad!" });
  assert.equal((await ws.next("error")).error.code, "invalid_audio");
  // The first append was cleared before the runtime authenticated. The second
  // must survive startup, even when the handshake itself arrives in fragments.
  pipe.write(headlessAudio.token.slice(0, 17));
  pipe.write(headlessAudio.token.slice(17));
  assert.deepEqual(await pipe.next(), encodeFrame(PCM_IN, 0n, input));
  ws.send({ type: "input_audio_buffer.append", audio: input.toString("base64") });
  assert.deepEqual(await pipe.next(), encodeFrame(PCM_IN, 0n, input));
  fixture.engine({ type: "status", state: "listening" });
  fixture.engine({ type: "status", state: "hearing" });
  const started = await ws.next("input_audio_buffer.speech_started");
  assert.match(started.item_id, /^item_/);
  assert.equal(started.audio_start_ms, 60);
  pipe.send(encodeFrame(FLUSH_OUT, 1n), encodeFrame(FLUSH_OUT, 2n));

  const inboxID = await promptTurn(fixture, ws, "How is the project doing?", started);
  startReply(fixture, inboxID, "reply");
  fixture.publish("session.text.delta", {
    assistantMessageID: "reply",
    ordinal: 0,
    delta: "It is ",
  });
  fixture.publish("session.text.ended", {
    assistantMessageID: "reply",
    ordinal: 0,
    text: "It is ready.",
  });
  fixture.publish("session.execution.succeeded");
  const { response } = await ws.next("response.created");
  assert.equal(response.status, "in_progress");
  const first = await ws.next("response.audio_transcript.delta");
  const last = await ws.next("response.audio_transcript.delta");
  assert.equal(first.delta + last.delta, "It is ready.");
  assert.equal(first.response_id, response.id);
  assert.equal(last.item_id, first.item_id);
  const replyPcm = pcm16(960);
  const frame = encodeFrame(PCM_OUT, 2n, replyPcm);
  pipe.write(frame.subarray(0, 6));
  pipe.write(frame.subarray(6, 26));
  pipe.send(frame.subarray(26), encodeFrame(END_OUT, 2n));
  const delta = await ws.next("response.audio.delta");
  assert.equal(delta.response_id, response.id);
  assert.equal(delta.item_id, first.item_id);
  assert.deepEqual(Buffer.from(delta.delta, "base64"), replyPcm);
  await responseDone(ws, response.id, "completed");

  fixture.engine({ type: "status", state: "listening" });
  fixture.engine({ type: "idle", idle: true });
  fixture.publish("session.inbox.enqueued", {
    inboxID: "worker_update",
    item: {
      type: "synthetic",
      delivery: "queue",
      payload: { metadata: { [WORKER_UPDATE_MARKER]: true } },
    },
  });
  startReply(fixture, "worker_update", "announcement");
  fixture.publish("session.text.ended", {
    assistantMessageID: "announcement",
    ordinal: 0,
    text: "The worker finished its update.",
  });
  fixture.publish("session.execution.succeeded");
  const announcement = (await ws.next("response.created")).response;
  assert.notEqual(announcement.id, response.id);
  const announcementText = await ws.next("response.audio_transcript.delta");
  assert.equal(announcementText.delta, "The worker finished its update.");
  assert.equal(announcementText.response_id, announcement.id);
  // The Rust controller cancels the old playback generation before starting
  // an idle announcement, even when there was no TTS left to cancel.
  const announcementPcm = pcm16(240);
  pipe.send(
    encodeFrame(FLUSH_OUT, 3n),
    encodeFrame(PCM_OUT, 3n, announcementPcm),
    encodeFrame(END_OUT, 3n),
  );
  const announcedAudio = await ws.next("response.audio.delta");
  assert.equal(announcedAudio.response_id, announcement.id);
  assert.deepEqual(Buffer.from(announcedAudio.delta, "base64"), announcementPcm);
  await responseDone(ws, announcement.id, "completed");
});

test("VAD barge-in and client cancellation fence stale playback and interrupt the owning turn", async (t) => {
  const fixture = await realtimeFixture(t);
  const { ws, pipe, headlessAudio } = await connectRuntime(t, fixture);
  // Exercise all eight generation bytes, including generations beyond Number.MAX_SAFE_INTEGER.
  const generation = 0x0102030405060708n;
  const pcm = pcm16(240);
  pipe.send(Buffer.from(headlessAudio.token, "ascii"), encodeFrame(PCM_OUT, generation, pcm));
  const first = (await ws.next("response.created")).response;
  await ws.next("response.audio.delta");
  // An "mhm" only holds the reply: the client hears nothing about it and playback goes on.
  fixture.engine({ type: "status", state: "hearing" });
  fixture.engine({ type: "status", state: "speaking", speaker: "a1" });
  pipe.send(encodeFrame(PCM_OUT, generation, pcm));
  assert.equal((await ws.next("response.audio.delta")).response_id, first.id);

  fixture.engine({ type: "status", state: "hearing" });
  const newer = generation + 2n;
  const inboxID = await promptTurn(fixture, ws, "Please keep this short.", async () => {
    const started = await ws.next("input_audio_buffer.speech_started");
    await responseDone(ws, first.id, "cancelled");
    pipe.send(encodeFrame(FLUSH_OUT, generation + 1n), encodeFrame(FLUSH_OUT, newer));
    return started;
  });
  startReply(fixture, inboxID, "cancelled_reply");
  fixture.publish("session.text.delta", {
    assistantMessageID: "cancelled_reply",
    ordinal: 0,
    delta: "This is the new reply.",
  });
  const second = (await ws.next("response.created")).response;
  const text = await ws.next("response.audio_transcript.delta");
  assert.equal(text.response_id, second.id);
  pipe.send(
    encodeFrame(PCM_OUT, generation, pcm16(96)),
    encodeFrame(END_OUT, generation),
    encodeFrame(PCM_OUT, newer, pcm),
  );
  const fresh = await ws.next("response.audio.delta");
  assert.equal(fresh.response_id, second.id);
  assert.deepEqual(Buffer.from(fresh.delta, "base64"), pcm);

  const host = on(fixture.proc, "host", { signal: wait() });
  const interrupted = once(fixture.events, "interrupt", { signal: wait() });
  ws.send({ type: "response.cancel", response_id: first.id });
  assert.equal((await ws.next("error")).error.code, "response_cancel_not_active");
  ws.send({ type: "response.cancel", response_id: second.id });
  await responseDone(ws, second.id, "cancelled");
  assert.deepEqual((await host.next()).value, [{ type: "mute", on: true }]);
  assert.deepEqual((await host.next()).value, [{ type: "mute", on: false }]);
  fixture.engine({ type: "interrupt", turn: 1, speaker: "a1" });
  assert.deepEqual((await host.next()).value, [
    { type: "turn_end", turn: 1, reason: "interrupted" },
  ]);
  assert.deepEqual(await interrupted, [{ sessionID: SUPERVISOR_ID }]);
  await host.return();

  ws.send({ type: "input_audio_buffer.clear" });
  await ws.next("input_audio_buffer.cleared");
  assert.deepEqual(await pipe.next(), encodeFrame(CLEAR_IN, 0n));
  pipe.send(
    encodeFrame(PCM_OUT, newer, pcm16(96)),
    encodeFrame(END_OUT, newer),
    encodeFrame(FLUSH_OUT, newer + 1n),
    encodeFrame(PCM_OUT, newer + 1n, pcm),
    encodeFrame(END_OUT, newer + 1n),
  );
  const resumed = (await ws.next("response.created")).response;
  assert.notEqual(resumed.id, second.id);
  assert.deepEqual(Buffer.from((await ws.next("response.audio.delta")).delta, "base64"), pcm);
  await responseDone(ws, resumed.id, "completed");
});

test("disconnect closes the audio pipe, stops Rust, and detaches followed sessions", async (t) => {
  const fixture = await realtimeFixture(t);
  const { ws, pipe, headlessAudio } = await connectRuntime(t, fixture);
  pipe.write(headlessAudio.token);
  ws.send({ type: "input_audio_buffer.append", audio: pcm16(240).toString("base64") });
  await pipe.next();
  await fixture.supervisor.attachForUser(SUPERVISOR_ID, WORKER_ID);
  assert.equal(fixture.storage.size, 3);
  const stopped = once(fixture.proc, "host", { signal: wait() });
  const interrupted = once(fixture.events, "interrupt", { signal: wait() });
  ws.socket.close(1000);
  assert.equal((await ws.closed).code, 1000);
  assert.deepEqual(await stopped, [{ type: "shutdown" }]);
  await pipe.closed;
  assert.deepEqual(await interrupted, [{ sessionID: SUPERVISOR_ID, resume: false }]);
  await fixture.server.unregister();
  assert.equal(fixture.proc.stdin.writableEnded, true);
  assert.deepEqual(fixture.proc.kills, []);
  assert.ok(fixture.subscriptions.every((signal) => signal.aborted));
  assert.equal(fixture.sessions.get(SUPERVISOR_ID).metadata[SUPERVISOR_KEY].active, false);
  assert.equal(fixture.sessions.get(WORKER_ID), fixture.worker);
  assert.equal(fixture.storage.size, 0);
  const retry = createConnection({ host: HOST, port: headlessAudio.port });
  try {
    await assert.rejects(once(retry, "connect", { signal: wait() }), { code: "ECONNREFUSED" });
  } finally {
    retry.destroy();
  }
});

test("a Realtime session shares the one-conversation lock with desktop clients", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "converse-realtime-state-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const state = { env: {}, home };
  const desktop = acquireConversationLock(state);
  const fixture = await realtimeFixture(t, "none", state);
  const sessions = fixture.sessions.size;
  let args = 0;
  fixture.proc.on("args", () => args++);
  const ws = openSocket(fixture.server.url);
  await ws.next("session.created");
  const refused = await ws.next("error");
  assert.equal(refused.error.code, "conversation_already_running");
  assert.equal(refused.error.message, ALREADY_RUNNING);
  assert.equal((await ws.closed).code, 1011);
  assert.equal(args, 0);
  assert.equal(fixture.sessions.size, sessions);
  assert.equal(fixture.storage.size, 0);

  desktop.release();
  const { ws: phone, pipe } = await connectRuntime(t, fixture);
  assert.throws(() => acquireConversationLock(state), { message: ALREADY_RUNNING });
  phone.socket.close(1000);
  await phone.closed;
  await pipe.closed;
  await fixture.server.unregister();
  acquireConversationLock(state).release();
});
