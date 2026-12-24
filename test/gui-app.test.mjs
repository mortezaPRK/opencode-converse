import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../gui/app.js", import.meta.url), "utf8");
const materializeSource = readFileSync(new URL("../gui/materialize.js", import.meta.url), "utf8");
const HELPER = { name: "bridge-host-0123456789abcdef.mjs", sha256: "abc", base64: "AAEC" };

/** The real materialize module, loaded the way the host loads a sibling `require("./materialize.js")`. */
function loadMaterialize() {
  const module = { exports: {} };
  runInNewContext(materializeSource, {
    module,
    exports: module.exports,
    Uint8Array,
    require: (id) => {
      if (id === "./helper.js") return HELPER;
      throw new Error(`unexpected require: ${id}`);
    },
  });
  return module.exports;
}

function signal() {
  let callback;
  return {
    Connect(fn) {
      callback = fn;
    },
    Fire(...args) {
      callback?.(...args);
    },
  };
}

function fixture({ writeFails = false } = {}) {
  const files = new Map();
  const module = {};
  const spawns = [];
  const calls = [];
  const requests = [];
  const deferred = [];
  let contract;
  let endpoint = "https://selected.invalid";
  const process = {
    Output: signal(),
    Exited: signal(),
    Write(frame) {
      calls.push(JSON.parse(frame));
      return true;
    },
    Kill() {},
  };
  const ctx = {
    Disposing: signal(),
    services: {
      App: {
        HostWindowClosed: signal(),
        BeforeQuit: signal(),
        PluginDataDir: () => "/profile/plugin-data/converse",
        ReadDataBytesAsync: async (name) => files.get(name) ?? null,
        WriteDataFileAsync: async (name, bytes) => {
          if (writeFails) return { ok: false, error: "disk full" };
          files.set(name, bytes);
          return { ok: true };
        },
        ListDataDirAsync: async () => [...files.keys()].map((name) => ({ name, isDir: false })),
        DeleteDataFileAsync: async (name) => files.delete(name),
      },
      Contracts: {
        Provide(_id, value) {
          contract = value;
        },
      },
      Process: {
        Spawn(options) {
          spawns.push(options);
          calls.push(JSON.parse(options.stdin));
          return process;
        },
      },
      Server: {
        async RequestAsync(...args) {
          requests.push(args);
          return { status: 200, json: { output: {} } };
        },
      },
      Servers: {
        Endpoint(id) {
          return id === "selected" ? { url: endpoint } : null;
        },
      },
      Store: {
        Value() {
          return { Get: () => ({}) };
        },
      },
      Toast: { Error() {} },
    },
  };
  runInNewContext(source, {
    module,
    require: (id) => {
      if (id === "@opencode/plugin") return { defineApp: (setup) => setup };
      if (id === "./materialize.js") return loadMaterialize();
      throw new Error(`unexpected require: ${id}`);
    },
    task: { defer: (callback) => deferred.push(callback) },
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  module.exports(ctx);
  const request = (kind, payload) =>
    contract.request(kind, { windowID: "owner", serverID: "selected", ...payload });
  return {
    files,
    calls,
    spawns,
    requests,
    process,
    request,
    snapshot: () => contract.snapshot,
    result: (id) => contract.results[id],
    stream: () => contract.stream,
    async flush() {
      for (const callback of deferred.splice(0)) callback();
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    },
    emit(message) {
      process.Output.Fire("stdout", `${JSON.stringify(message)}\n`);
    },
    changeEndpoint() {
      endpoint = "https://different.invalid";
    },
  };
}

test("Desktop app queues early Stop and waits for confirmed helper exit", async () => {
  const f = fixture();
  assert.equal(f.calls.length, 0, "must not start voice during setup");
  f.request("start", { directory: "/workspace" });
  await f.flush();
  assert.equal(f.calls[0].directory, "/workspace");
  const foreign = f.request("stop", { windowID: "other" });
  const stop = f.request("stop");
  await f.flush();
  assert.match(f.result(foreign).error, /another window/);
  assert.equal(f.calls.length, 1);
  f.process.Output.Fire("stdout", '{"type":');
  f.process.Output.Fire("stdout", '"ready"}\n');
  assert.deepEqual(f.calls[1], { type: "stop", id: stop });
  f.emit({ type: "result", id: stop });
  assert.equal(f.result(stop), undefined);
  f.process.Exited.Fire({ code: 0 });
  assert.equal(f.result(stop).error, undefined);
  assert.equal(f.snapshot(), null);
});

test("Desktop app only relays for the owning window and pinned endpoint", async () => {
  const f = fixture();
  f.request("start", { directory: "/workspace" });
  await f.flush();
  f.emit({ type: "ready" });
  f.emit({ type: "subscribe" });
  assert.equal(f.stream().serverID, "selected");
  assert.equal(f.request("stream-connected", { windowID: "other" }), false);
  assert.equal(f.request("stream-connected"), true);
  assert.equal(f.request("stream-event", { eventType: "permission.asked", data: {} }), false);
  assert.equal(f.request("stream-event", { eventType: "session.text.delta", data: {} }), true);
  f.emit({ type: "request", method: "POST", id: 5, path: "/api/rpc/converse/hello" });
  f.emit({ type: "request", method: "POST", id: 6, path: "/api/permission/approve" });
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0][3].server, "selected");
  f.changeEndpoint();
  f.emit({ type: "request", method: "POST", id: 7, path: "/api/rpc/converse/hello" });
  await Promise.resolve();
  assert.equal(f.requests.length, 1);
  assert.equal(f.stream(), null);
  assert.ok(f.calls.some((message) => message.type === "disconnected"));
});

test("Desktop app writes the bundled helper to its data folder and launches `node` on it", async () => {
  const f = fixture();
  f.files.set("bridge-host-old.mjs", new Uint8Array([9]));
  f.files.set("notes.txt", new Uint8Array([9]));
  f.request("start", { directory: "/workspace", sessionID: "ses-1" });
  await f.flush();
  assert.equal(f.spawns.length, 1);
  const spawn = f.spawns[0];
  assert.equal(spawn.program, "node");
  assert.deepEqual(JSON.parse(JSON.stringify(spawn.args.slice(0, 2))), [
    "--input-type=module",
    "-e",
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(spawn.args.slice(3))), [
    "/profile/plugin-data/converse/" + HELPER.name,
    HELPER.sha256,
  ]);
  assert.deepEqual([...f.files.get(HELPER.name)], [0, 1, 2]);
  assert.deepEqual([...f.files.keys()].sort(), [HELPER.name, "notes.txt"], "stale helpers go");
  assert.equal(f.calls[0].sessionID, "ses-1", "the session to follow reaches the helper");
});

test("Desktop app reports a helper it cannot write and does not spawn", async () => {
  const f = fixture({ writeFails: true });
  const id = f.request("start", { directory: "/workspace" });
  await f.flush();
  assert.match(f.result(id).error, /could not write its voice helper: disk full/);
  assert.equal(f.spawns.length, 0);
});

test("Desktop app does not spawn when Stop arrives while the helper is being prepared", async () => {
  const f = fixture();
  const start = f.request("start", { directory: "/workspace" });
  const stop = f.request("stop");
  await f.flush();
  assert.equal(f.spawns.length, 0);
  assert.match(f.result(start).error, /stopped before it started/);
  assert.equal(f.result(stop).error, undefined);
});

test("Desktop app repairs a damaged helper on the next start", async () => {
  const f = fixture();
  await f.flush();
  const [name, bytes] = [...f.files][0];
  f.files.set(name, new Uint8Array([1, 2, 3]));
  f.request("start", { directory: "/workspace" });
  await f.flush();
  assert.equal(f.spawns.length, 1);
  assert.deepEqual([...f.files.get(name)], [...bytes]);
});

test("Desktop app does not start against a server that changed while it was preparing", async () => {
  const f = fixture();
  await f.flush();
  const start = f.request("start", { directory: "/workspace" });
  const flushed = f.flush();
  f.changeEndpoint();
  await flushed;
  assert.match(f.result(start).error, /server changed while Converse was starting/);
  assert.equal(f.spawns.length, 0);
});

test("Desktop app explains a missing Node.js and a launcher refusal", async () => {
  const missing = fixture();
  const first = missing.request("start", { directory: "/workspace" });
  await missing.flush();
  missing.process.Exited.Fire({ error: "node: No such file or directory (os error 2)" });
  assert.match(missing.result(first).error, /Node\.js 22 or newer/);

  const refused = fixture();
  const second = refused.request("start", { directory: "/workspace" });
  await refused.flush();
  refused.process.Output.Fire("stderr", "The Converse voice helper failed its integrity check\n");
  refused.process.Exited.Fire({ code: 3 });
  assert.match(refused.result(second).error, /failed its integrity check/);
});

test("Desktop app lets the helper renew its server lease", async () => {
  const f = fixture();
  f.request("start", { directory: "/workspace" });
  await f.flush();
  f.emit({ type: "ready" });
  f.emit({ type: "request", method: "POST", id: 9, path: "/api/rpc/converse/renew" });
  await Promise.resolve();
  assert.equal(f.requests.length, 1);
});
