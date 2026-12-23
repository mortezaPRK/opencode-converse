import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { OpenCode } from "@opencode/client";
import { createDesktopTransport } from "../dist/desktop/transport.js";
import { Converse } from "../dist/rpc.js";
import { fixtureEnvironment } from "./client-fixture-environment.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("Desktop relays scoped SDK calls without network credentials, and carries ordered events", async () => {
  const sent = [];
  const transport = createDesktopTransport((message) => sent.push(message));
  const client = OpenCode.make({ baseUrl: "http://desktop.invalid", fetch: transport.fetch });
  const hello = client.rpc(Converse).hello(undefined, { location: { directory: "/selected" } });
  await tick();
  assert.deepEqual(sent.shift(), {
    type: "request",
    id: 1,
    path: "/api/rpc/converse/hello?location%5Bdirectory%5D=%2Fselected",
    method: "POST",
    body: {},
  });
  transport.receive({ type: "response", id: 1, status: 200, body: { output: { protocol: 5 } } });
  assert.deepEqual(await hello, { protocol: 5 });
  const iterator = client.event
    .subscribe({ types: ["session.text.delta"] })
    [Symbol.asyncIterator]();
  const connected = iterator.next();
  await tick();
  assert.deepEqual(sent.shift(), { type: "subscribe" });
  transport.receive({ type: "connected" });
  assert.equal((await connected).value.type, "server.connected");
  transport.receive({
    type: "event",
    eventType: "session.text.delta",
    directory: "/selected",
    data: { sessionID: "ses_a", delta: "a" },
  });
  transport.receive({
    type: "event",
    eventType: "session.text.delta",
    directory: "/selected",
    data: { sessionID: "ses_a", delta: "b" },
  });
  const a = (await iterator.next()).value;
  const b = (await iterator.next()).value;
  assert.equal(a.location.directory, "/selected");
  assert.equal(a.data.delta + b.data.delta, "ab");
  assert.notEqual(a.id, b.id);
  const next = iterator.next();
  transport.receive({ type: "disconnected" });
  await assert.rejects(next);
  transport.close();
});

test("Desktop transport rejects other origins and aborts pending reads", async () => {
  const transport = createDesktopTransport(() => {});
  await assert.rejects(transport.fetch("https://other.invalid/api/plugin"), /unavailable/);
  const controller = new AbortController();
  const request = transport.fetch("http://desktop.invalid/api/plugin", {
    signal: controller.signal,
  });
  controller.abort(new Error("cancelled"));
  await assert.rejects(request, /cancelled/);
  transport.close();
});

test("Desktop helper cleans up a supervisor allocated after stop", { timeout: 5000 }, async (t) => {
  // The real helper takes the machine-wide conversation lock and writes the client identity, so
  // it must run against a throwaway home, never the developer's own state folder.
  const home = await mkdtemp(join(tmpdir(), "converse-helper-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const helper = spawn(
    process.execPath,
    [fileURLToPath(new URL("../dist/desktop/bridge-host.js", import.meta.url))],
    { stdio: ["pipe", "pipe", "inherit"], env: fixtureEnvironment(home) },
  );
  t.after(() => helper.kill());
  const exit = once(helper, "close");
  const reader = createInterface({ input: helper.stdout })[Symbol.asyncIterator]();
  const write = (message) => helper.stdin.write(`${JSON.stringify(message)}\n`);
  const response = (id, body) => write({ type: "response", id, status: 200, body });
  const until = async (predicate) => {
    for (;;) {
      const item = await reader.next();
      assert.equal(item.done, false, "helper ended before the expected message");
      const message = JSON.parse(item.value);
      if (predicate(message)) return message;
    }
  };
  write({ type: "start", id: 1, serverID: "chosen", directory: "/selected" });
  const list = await until((m) => m.type === "request" && m.path.startsWith("/api/plugin?"));
  response(list.id, {
    data: [{ id: "converse", state: { status: "active" }, features: { server: true, rpc: true } }],
  });
  const hello = await until(
    (m) => m.type === "request" && m.path.startsWith("/api/rpc/converse/hello?"),
  );
  response(hello.id, { output: { protocol: 5 } });
  const start = await until(
    (m) => m.type === "request" && m.path.startsWith("/api/rpc/converse/start?"),
  );
  write({ type: "stop", id: 2 });
  response(start.id, { output: { sessionID: "ses_late" } });
  const stop = await until(
    (m) => m.type === "request" && m.path.startsWith("/api/rpc/converse/stop?"),
  );
  assert.deepEqual(stop.body, { input: { sessionID: "ses_late" } });
  response(stop.id, { output: undefined });
  assert.deepEqual(await until((m) => m.type === "result" && m.id === 2), {
    type: "result",
    id: 2,
  });
  assert.deepEqual(await exit, [0, null]);
});
