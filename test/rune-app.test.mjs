import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../rune/app.js", import.meta.url), "utf8");
const locateSource = readFileSync(new URL("../rune/locate.js", import.meta.url), "utf8");

/** The real locate module, loaded the way the host would load a sibling `require("./locate.js")`. */
function loadLocate() {
  const module = { exports: {} };
  runInNewContext(locateSource, { module, exports: module.exports });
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

function fixture({ dataDir = "/profile/plugin-data/converse", pluginDir = "" } = {}) {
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
        PluginDataDir: () => dataDir,
        Arg: (name) => (name === "plugin-dir" && pluginDir ? pluginDir : null),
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
      if (id === "./locate.js") return loadLocate();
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
    calls,
    spawns,
    requests,
    process,
    request,
    snapshot: () => contract.snapshot,
    result: (id) => contract.results[id],
    stream: () => contract.stream,
    flush() {
      for (const callback of deferred.splice(0)) callback();
    },
    emit(message) {
      process.Output.Fire("stdout", `${JSON.stringify(message)}\n`);
    },
    changeEndpoint() {
      endpoint = "https://different.invalid";
    },
  };
}

test("Rune app queues early Stop and waits for confirmed helper exit", () => {
  const f = fixture();
  assert.equal(f.calls.length, 0, "must not start voice during setup");
  f.request("start", { directory: "/workspace" });
  f.flush();
  assert.equal(f.calls[0].directory, "/workspace");
  const foreign = f.request("stop", { windowID: "other" });
  const stop = f.request("stop");
  f.flush();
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

test("Rune app only relays for the owning window and pinned endpoint", async () => {
  const f = fixture();
  f.request("start", { directory: "/workspace" });
  f.flush();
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

test("Rune app launches `node` with a launcher that finds its own folder, never a baked path", () => {
  const f = fixture();
  f.request("start", { directory: "/workspace", sessionID: "ses-1" });
  f.flush();
  assert.equal(f.spawns.length, 1);
  const spawn = f.spawns[0];
  assert.equal(spawn.program, "node");
  assert.deepEqual(JSON.parse(JSON.stringify(spawn.args.slice(0, 2))), [
    "--input-type=module",
    "-e",
  ]);
  assert.deepEqual(JSON.parse(spawn.args[3]), ["/profile/plugins/converse"]);
  assert.equal(f.calls[0].sessionID, "ses-1", "the session to follow reaches the helper");
});

test("Rune app falls back to --plugin-dir for a development run", () => {
  const f = fixture({ dataDir: "", pluginDir: "/work/dev" });
  f.request("start", { directory: "/workspace" });
  f.flush();
  assert.deepEqual(JSON.parse(f.spawns[0].args[3]), ["/work/dev/converse", "/work/dev"]);
  assert.equal("sessionID" in f.calls[0], false);
});

test("Rune app refuses to start when it cannot find its folder", () => {
  const f = fixture({ dataDir: "", pluginDir: "" });
  const id = f.request("start", { directory: "/workspace" });
  f.flush();
  assert.match(f.result(id).error, /opencode-converse rune install/);
  assert.equal(f.spawns.length, 0);
});

test("Rune app explains a missing Node.js and a launcher refusal", () => {
  const missing = fixture();
  const first = missing.request("start", { directory: "/workspace" });
  missing.flush();
  missing.process.Exited.Fire({ error: "node: No such file or directory (os error 2)" });
  assert.match(missing.result(first).error, /Node\.js 22 or newer/);

  const refused = fixture();
  const second = refused.request("start", { directory: "/workspace" });
  refused.flush();
  refused.process.Output.Fire("stderr", "bridge-host.mjs was changed after it was installed\n");
  refused.process.Exited.Fire({ code: 3 });
  assert.match(refused.result(second).error, /changed after it was installed/);
});

test("Rune app lets the helper renew its server lease", async () => {
  const f = fixture();
  f.request("start", { directory: "/workspace" });
  f.flush();
  f.emit({ type: "ready" });
  f.emit({ type: "request", method: "POST", id: 9, path: "/api/rpc/converse/renew" });
  await Promise.resolve();
  assert.equal(f.requests.length, 1);
});
