import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const SOURCE = await readFile(new URL("../rune/init.js", import.meta.url), "utf8");

function makeSignal() {
  const listeners = new Set();
  let version = 0;
  return {
    Connect(callback) {
      listeners.add(callback);
      return {
        Connected: true,
        Disconnect() {
          listeners.delete(callback);
        },
      };
    },
    Once(callback) {
      const connection = this.Connect((...args) => {
        connection.Disconnect();
        callback(...args);
      });
      return connection;
    },
    Wait() {
      return new Promise(() => {});
    },
    Fire(...args) {
      version += 1;
      for (const listener of Array.from(listeners)) listener(...args);
    },
    Version() {
      return version;
    },
    Size() {
      return listeners.size;
    },
  };
}

function makeUi() {
  const element = (type) => (props, children) => ({
    type,
    props: props ?? {},
    children,
  });
  return {
    box: element("box"),
    row: element("row"),
    col: element("col"),
    frame: element("frame"),
    spacer: (props) => ({ type: "spacer", props: props ?? {} }),
    divider: (props) => ({ type: "divider", props: props ?? {} }),
    text: (content, props) => ({ type: "text", content, props: props ?? {} }),
    icon: (name, props) => ({ type: "icon", name, props: props ?? {} }),
    button: (props) => ({ type: "button", props: props ?? {} }),
    switch: (props) => ({ type: "switch", props: props ?? {} }),
  };
}

function collectText(node) {
  if (!node) return [];
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap(collectText);
  const out = [];
  if (node.type === "text") out.push(String(node.content));
  if (node.type === "button" && node.props?.text) out.push(String(node.props.text));
  if (node.children) out.push(...collectText(node.children));
  return out;
}

function findButton(node, text) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findButton(child, text);
      if (found) return found;
    }
    return null;
  }
  if (node.type === "button" && node.props?.text === text) return node;
  return findButton(node.children, text);
}

function hasText(node, text) {
  return collectText(node).some((value) => value.includes(text));
}

/** Values cross the vm realm boundary, so compare their data rather than their prototypes. */
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeHarness(options = {}) {
  const uses = [];
  const commands = [];
  const titlebars = [];
  const toasts = [];
  const requests = [];
  const streamCalls = [];
  const openedTabs = [];
  const windowCalls = [];
  const windowSpecs = [];
  let voiceOpen = false;
  const disposing = [];
  const settings = [];
  const eventSignals = [];
  const serversChanged = makeSignal();
  const serverConnected = makeSignal();
  let routed = options.routed ?? null;
  let tabs = options.tabs ?? [];
  let sessions = options.sessions ?? [];
  let endpoint = options.endpoint ?? { key: "srv-1", url: "http://srv-1", sameMachine: true };
  let serverList = options.serverList ?? [{ key: "srv-1", state: "ready" }];
  let health = options.health ?? { healthy: true };
  let currentServer = options.currentServer ?? "srv-1";
  let streamConnected = options.streamConnected ?? true;
  let hot = null;
  let generation = 0;
  let liveState = options.liveState ?? "active";

  const contractChanged = makeSignal();
  let contract = {
    snapshot: options.snapshot ?? null,
    results: {},
    stream: options.stream ?? null,
    request:
      options.request ??
      ((kind, payload) => {
        if (kind.startsWith("stream-")) {
          streamCalls.push({ kind, payload });
          return kind === "stream-connected" ? streamConnected : true;
        }
        requests.push({ kind, payload });
        return requests.length;
      }),
  };
  const live = {
    Get: () => contract,
    State: () => liveState,
    Generation: () => generation,
    Changed: contractChanged,
  };

  // Global stores the window half declares: one value and one signal per name, shared across
  // setups in the same harness (as the host shares them across hot reloads).
  const stores = {};
  function storeValue(name, initial) {
    if (!stores[name]) stores[name] = { value: initial, signal: makeSignal() };
    const entry = stores[name];
    return {
      Get: () => entry.value,
      Set(next) {
        if (entry.value === next) return;
        entry.value = next;
        entry.signal.Fire(next);
      },
      Version: () => entry.signal.Version(),
      Changed: entry.signal,
    };
  }

  const ctx = {
    id: "converse",
    half: "window",
    contract: "1.0",
    CreateSignal: () => makeSignal(),
    CreateEditor: (initial) => ({ value: initial ?? "" }),
    BindHotState(save, load) {
      hot = { save, load };
    },
    services: {},
    GetService(name) {
      switch (name) {
        case "Contracts":
          return {
            Use(id) {
              uses.push(id);
              return live;
            },
          };
        case "Sessions":
          return {
            Routed: () => routed,
            Get: (id, server) =>
              sessions.find(
                (session) => session.id === id && (!server || session.serverId === server),
              ) ?? null,
          };
        case "Tabs":
          return {
            List: () => tabs,
            Open(spec) {
              openedTabs.push(spec);
              return options.tabID ?? "tab-1";
            },
          };
        case "Windows":
          return {
            Open(...args) {
              windowCalls.push(["open", ...args]);
              voiceOpen = true;
            },
            Close(...args) {
              windowCalls.push(["close", ...args]);
              voiceOpen = false;
            },
            IsOpen: () => voiceOpen,
          };
        case "Toast":
          return {
            Info(title, description) {
              toasts.push({ kind: "info", title, description });
            },
            Error(title, description) {
              toasts.push({ kind: "error", title, description });
            },
          };
        case "System":
          return {
            RandomId: () => options.windowID ?? "win-test",
          };
        case "Server":
          return {
            OnEvent(prefix, opts) {
              const signal = makeSignal();
              eventSignals.push({ prefix, options: opts, signal });
              return signal;
            },
            Connected: serverConnected,
          };
        case "Servers":
          return {
            Endpoint: () => endpoint,
            List: () => serverList,
            Health: () => health,
            Current: () => currentServer,
            Changed: serversChanged,
          };
        case "Store":
          return { Value: storeValue };
        default:
          throw new Error(`unexpected service: ${name}`);
      }
    },
    AddCommand(spec) {
      commands.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddWindow(spec) {
      windowSpecs.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddPanel() {
      throw new Error("the sidebar panel is gone: Converse uses a floating window");
    },
    AddTitlebarItem(spec) {
      titlebars.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddSetting(spec) {
      settings.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddSlot() {
      throw new Error("unexpected AddSlot");
    },
    Disposing: {
      Connect(callback) {
        disposing.push(callback);
        return { Connected: true, Disconnect() {} };
      },
    },
    FocusChanged: {
      Connect() {
        return { Connected: true, Disconnect() {} };
      },
    },
  };

  const module = { exports: {} };
  vm.runInNewContext(
    SOURCE,
    {
      module,
      exports: module.exports,
      require(id) {
        if (id === "@opencode/plugin")
          return {
            contract: "1.0",
            defineWindow: (setup) => ({ kind: "window", setup }),
          };
        if (id === "@opencode/ui") return makeUi();
        throw new Error(`unexpected require: ${id}`);
      },
      console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
      task: {
        delay(seconds, callback) {
          const handle = {
            seconds,
            callback,
            cancel() {
              handle.cancelled = true;
            },
          };
          return handle;
        },
        defer(callback) {
          callback();
          return { cancel() {} };
        },
        spawn(callback) {
          callback();
          return { cancel() {} };
        },
        wait() {
          return Promise.resolve(0);
        },
        signal: { aborted: false },
      },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    },
    { filename: "rune/init.js" },
  );
  module.exports.setup(ctx);

  const command = (id) => commands.find((entry) => entry.id === id);
  return {
    uses,
    commands,
    titlebars,
    settings,
    toasts,
    requests,
    streamCalls,
    eventSignals,
    openedTabs,
    windowCalls,
    windowSpecs,
    live,
    hot,
    command,
    store(name) {
      return stores[name]?.value;
    },
    setStore(name, value) {
      const entry = stores[name];
      if (!entry) throw new Error(`unknown store: ${name}`);
      if (entry.value === value) return;
      entry.value = value;
      entry.signal.Fire(value);
    },
    publish(snapshot, results = {}, streamValue = null) {
      contract = { ...contract, snapshot, results, stream: streamValue };
      generation += 1;
      contractChanged.Fire("active");
    },
    setLiveState(state) {
      liveState = state;
      generation += 1;
      contractChanged.Fire(state);
    },
    setRouted(session) {
      routed = session;
    },
    setTabs(next) {
      tabs = next;
    },
    setSessions(next) {
      sessions = next;
    },
    setEndpoint(next) {
      endpoint = next;
    },
    setServerList(next) {
      serverList = next;
    },
    setHealth(next) {
      health = next;
    },
    setCurrentServer(next) {
      currentServer = next;
    },
    setStreamConnected(next) {
      streamConnected = next;
    },
    fireServersChanged() {
      serversChanged.Fire();
    },
    fireServerConnected(up) {
      serverConnected.Fire(up);
    },
    fireServerEvent(event) {
      for (const entry of eventSignals) entry.signal.Fire(event);
    },
    dispose(reason) {
      for (const callback of disposing) callback(reason);
    },
  };
}

const workspace = { id: "ses-1", serverId: "srv-1", directory: "/workspace" };
const running = {
  status: "listening",
  paused: false,
  serverID: "srv-1",
  sessionID: "sup-1",
  interrupted: null,
  transcript: [],
  participants: [],
  speaker: null,
};

test("registers the palette commands, status pill and floating voice window", () => {
  const h = makeHarness({ routed: workspace });
  assert.deepEqual(h.uses, ["converse.audio"]);
  assert.deepEqual(
    h.commands.map((command) => command.id),
    ["start", "stop", "pause", "mute", "attach", "detach", "open", "window"],
  );
  for (const command of h.commands) {
    assert.equal(command.group, "Converse");
    assert.equal(command.slash.name, `converse-${command.id}`);
  }
  assert.equal(h.windowSpecs.length, 1);
  assert.equal(h.windowSpecs[0].id, "voice");
  assert.equal(h.windowSpecs[0].alwaysOnTop, true);
  assert.equal(h.windowSpecs[0].resizable, true);
  assert.equal(h.titlebars.length, 1);
  assert.equal(h.titlebars[0].id, "status");
  // The pill defaults to always visible, so it shows Idle before a conversation starts.
  assert.equal(h.titlebars[0].show().label, "Converse: Idle");
  // "Hidden while idle" (the old behavior) is one setting away.
  h.setStore("titlebarPill", "idle");
  assert.equal(h.titlebars[0].show(), null);
  h.setStore("titlebarPill", "always");
  assert.equal(h.titlebars[0].show().label, "Converse: Idle");
  assert.equal(h.settings.length, 1);
  assert.equal(h.settings[0].id, "titlebar-pill");
});

test("the Titlebar pill setting switches the idle behavior", () => {
  const h = makeHarness();
  assert.equal(h.settings.length, 1);
  const node = h.settings[0].render({ Memo: (key, version, build) => build() });
  assert.equal(node.type, "row");
  const control = node.children[0];
  assert.equal(control.type, "switch");
  assert.equal(control.props.checked, true);
  control.props.onChange({ checked: false });
  assert.equal(h.store("titlebarPill"), "idle");
  assert.equal(h.titlebars[0].show(), null);
  control.props.onChange({ checked: true });
  assert.equal(h.store("titlebarPill"), "always");
  assert.equal(h.titlebars[0].show().label, "Converse: Idle");
});

test("start uses the routed session and never starts on setup", () => {
  const h = makeHarness({ routed: workspace });
  assert.equal(h.requests.length, 0);
  h.command("start").run();
  assert.deepEqual(plain(h.requests), [
    {
      kind: "start",
      payload: {
        serverID: "srv-1",
        directory: "/workspace",
        sessionID: "ses-1",
        windowID: "win-test",
      },
    },
  ]);
});

const draftTab = {
  id: "draft-1",
  kind: "draft",
  server: "srv-1",
  directory: "/workspace",
  active: true,
};

test("start works from a new-session page, which has a folder but no session yet", () => {
  const h = makeHarness({ routed: null, tabs: [draftTab] });
  h.command("start").run();
  assert.deepEqual(plain(h.requests), [
    {
      kind: "start",
      payload: { serverID: "srv-1", directory: "/workspace", windowID: "win-test" },
    },
  ]);
  assert.equal(
    "sessionID" in h.requests[0].payload,
    false,
    "nothing is followed when there is no session yet",
  );
  assert.equal(h.toasts.filter((toast) => toast.kind === "error").length, 0);
});

test("start from Home explains what to open instead of guessing a folder", () => {
  for (const tabs of [[], [{ ...draftTab, active: false }]]) {
    const h = makeHarness({ routed: null, tabs });
    h.command("start").run();
    assert.equal(h.requests.length, 0);
    const info = h.toasts.find((toast) => toast.kind === "info");
    assert.match(info.description, /folder you are viewing/);
    assert.match(info.description, /new session in a folder/);
  }
});

test("a session on screen wins over the active tab, and is the one followed", () => {
  const h = makeHarness({
    routed: workspace,
    tabs: [{ ...draftTab, directory: "/elsewhere", server: "srv-2" }],
  });
  h.command("start").run();
  assert.equal(h.requests[0].payload.sessionID, "ses-1");
  assert.equal(h.requests[0].payload.directory, "/workspace");
  assert.equal(h.requests[0].payload.serverID, "srv-1");
});

test("a page without a folder is refused clearly", () => {
  const h = makeHarness({ routed: null, tabs: [{ ...draftTab, directory: "" }] });
  h.command("start").run();
  assert.equal(h.requests.length, 0);
  assert.ok(
    h.toasts.some((toast) => toast.kind === "error" && toast.description.includes("no folder")),
  );
});

test("the voice window's start button uses the same target as the command", () => {
  const draft = makeHarness({ routed: null, tabs: [draftTab] });
  const node = draft.windowSpecs[0].render(memo(), windowProps);
  const button = findButton(node, "Start conversation");
  button.props.onPress();
  assert.equal(draft.requests[0].kind, "start");
  assert.equal(draft.requests[0].payload.directory, "/workspace");

  const home = makeHarness({ routed: null, tabs: [] });
  findButton(home.windowSpecs[0].render(memo(), windowProps), "Start conversation").props.onPress();
  assert.equal(home.requests.length, 0);
});

test("start refuses to retarget a running conversation", () => {
  const h = makeHarness({ routed: workspace });
  h.publish(running);
  h.command("start").run();
  assert.equal(h.requests.length, 0);
  assert.ok(
    h.toasts.some(
      (toast) => toast.kind === "info" && toast.description.includes("already running"),
    ),
  );
});

test("pause toggles spoken output and mute targets the running conversation", () => {
  const h = makeHarness({ routed: workspace });
  h.publish({ ...running, paused: false });
  h.command("pause").run();
  assert.deepEqual(plain(h.requests[0]), {
    kind: "pause",
    payload: {
      serverID: "srv-1",
      sessionID: "sup-1",
      paused: true,
      windowID: "win-test",
    },
  });
  h.command("mute").run();
  assert.deepEqual(plain(h.requests[1]), {
    kind: "mute",
    payload: { serverID: "srv-1", sessionID: "sup-1", windowID: "win-test" },
  });
});

test("attach starts the conversation with the session when idle, then follows later ones", () => {
  const h = makeHarness({ routed: workspace });
  h.command("attach").run();
  // Idle: starting follows the viewed session by itself, so there is exactly one request.
  assert.deepEqual(plain(h.requests), [
    {
      kind: "start",
      payload: {
        serverID: "srv-1",
        directory: "/workspace",
        sessionID: "ses-1",
        windowID: "win-test",
      },
    },
  ]);

  const running_ = makeHarness({ routed: workspace });
  running_.publish({ ...running });
  running_.command("attach").run();
  assert.deepEqual(plain(running_.requests), [
    {
      kind: "attach",
      payload: {
        sessionID: "ses-1",
        serverID: "srv-1",
        directory: "/workspace",
        windowID: "win-test",
      },
    },
  ]);
});

test("attach refuses a session on another server", () => {
  const h = makeHarness({ routed: workspace });
  h.publish({ ...running, serverID: "srv-2" });
  h.command("attach").run();
  assert.equal(h.requests.length, 0);
  assert.ok(
    h.toasts.some(
      (toast) => toast.kind === "error" && toast.description.includes("different server"),
    ),
  );
});

test("open focuses the supervisor session tab", () => {
  const supervisor = { id: "sup-1", serverId: "srv-1", directory: "/workspace" };
  const h = makeHarness({ routed: workspace, sessions: [supervisor] });
  h.publish({ ...running });
  h.command("open").run();
  assert.deepEqual(plain(h.openedTabs[0]), {
    sessionId: "sup-1",
    focus: true,
    server: "srv-1",
  });
});

test("starting voice opens the floating window, and it closes when voice ends", () => {
  const h = makeHarness({ routed: workspace });
  h.command("start").run();
  assert.equal(h.windowCalls.length, 0, "nothing opens before voice is running");
  h.publish({ ...running });
  assert.deepEqual(plain(h.windowCalls), [["open", "voice", { alwaysOnTop: true }]]);
  h.publish({ ...running, transcript: [{ role: "user", text: "hi" }] });
  assert.equal(h.windowCalls.length, 1, "later updates never reopen or steal focus");
  h.publish({ ...running, status: "off" });
  assert.deepEqual(plain(h.windowCalls.at(-1)), ["close", "voice"]);
});

test("a window that did not start voice never opens or closes the floating window", () => {
  const h = makeHarness({ routed: workspace });
  h.publish({ ...running });
  h.publish({ ...running, status: "off" });
  assert.equal(h.windowCalls.length, 0);
});

test("the palette command and pill show the window without starting or stopping voice", () => {
  const h = makeHarness({ routed: workspace });
  h.command("window").run();
  assert.deepEqual(plain(h.windowCalls), [["open", "voice", { alwaysOnTop: true }]]);
  h.titlebars[0].run();
  assert.equal(h.windowCalls.length, 2);
  assert.equal(h.requests.length, 0);
});

test("a hot reload keeps ownership of the floating window", () => {
  const first = makeHarness({ routed: workspace });
  first.command("start").run();
  first.publish({ ...running });
  const saved = first.hot.save();
  const second = makeHarness({ routed: workspace });
  second.hot.load(saved);
  second.publish({ ...running });
  second.publish({ ...running, status: "off" });
  assert.deepEqual(plain(second.windowCalls.at(-1)), ["close", "voice"]);
});

test("result errors are reported once", () => {
  const h = makeHarness({ routed: workspace });
  h.command("start").run();
  const errors = () => h.toasts.filter((toast) => toast.kind === "error").length;
  const before = errors();
  h.publish(null, { 1: { error: "Microphone permission denied" } });
  assert.equal(errors(), before + 1);
  assert.ok(h.toasts.some((toast) => toast.description === "Microphone permission denied"));
  h.publish(null, { 1: { error: "Microphone permission denied" } });
  assert.equal(errors(), before + 1);
});

const memo = (versions) => ({
  Memo(key, version, build) {
    assert.equal(key, "converse-voice");
    versions?.push(version);
    return build();
  },
});
const windowProps = { id: "voice", title: "Converse", focused: true, width: 360, height: 440 };

test("the voice window renders status, controls and transcript", () => {
  const h = makeHarness({ routed: workspace });
  h.publish({
    ...running,
    transcript: [
      { role: "user", text: "Hello there", speaker: "You" },
      { role: "assistant", text: "Working on it", speaker: "Supervisor" },
    ],
    participants: [{ id: "p1", name: "Ava", voice: "ava" }],
  });
  const versions = [];
  const node = h.windowSpecs[0].render(memo(versions), windowProps);
  assert.equal(versions.length, 1);
  assert.ok(hasText(node, "Listening"));
  assert.ok(hasText(node, "Hello there"));
  assert.ok(hasText(node, "Working on it"));
  for (const label of ["Mute", "Pause", "Stop", "Session"]) assert.ok(hasText(node, label), label);
  assert.ok(!hasText(node, "Start conversation"));
});

test("an idle voice window offers to start from the routed session", () => {
  const h = makeHarness({ routed: workspace });
  const node = h.windowSpecs[0].render(memo(), windowProps);
  assert.ok(hasText(node, "Start conversation"));
  assert.ok(!hasText(node, "Stop"));
});

test("a snapshot accessor and a paused conversation are understood", () => {
  const h = makeHarness({ routed: workspace });
  h.publish(() => ({ ...running, paused: true, status: "muted" }));
  assert.equal(h.titlebars[0].show().label, "Converse: Paused");
  const node = h.windowSpecs[0].render(memo(), windowProps);
  assert.ok(hasText(node, "Microphone muted"));
});

test("close is sent on window close only after the app accepted a request", () => {
  const unused = makeHarness({ routed: workspace });
  unused.dispose("window-close");
  assert.equal(unused.requests.length, 0);

  const closed = makeHarness({ routed: workspace });
  closed.publish({ ...running });
  closed.command("stop").run();
  const before = closed.requests.length;
  closed.dispose("window-close");
  assert.equal(closed.requests.length, before + 1);
  assert.deepEqual(plain(closed.requests.at(-1)), {
    kind: "close",
    payload: { windowID: "win-test", reason: "window-close" },
  });
});

test("close is not sent on a hot reload", () => {
  const h = makeHarness({ routed: workspace });
  h.publish({ ...running });
  h.command("stop").run();
  const before = h.requests.length;
  h.dispose("reload");
  assert.equal(h.requests.length, before);
});

test("the window token survives a hot reload", () => {
  const first = makeHarness({ windowID: "first-window" });
  const saved = first.hot.save();

  const second = makeHarness({ windowID: "new-window", routed: workspace });
  second.hot.load(saved);
  second.command("start").run();
  assert.equal(second.requests[0].payload.windowID, "first-window");
});

test("commands report an unavailable contract instead of starting anything", () => {
  const h = makeHarness({ routed: workspace, liveState: "pending" });
  h.command("start").run();
  assert.equal(h.requests.length, 0);
  assert.ok(
    h.toasts.some((toast) => toast.kind === "error" && toast.description.includes("not connected")),
  );
});

test("only the owning window subscribes to the session stream", () => {
  const h = makeHarness({ routed: workspace });
  h.publish({ ...running }, {}, { serverID: "srv-1", windowID: "other" });
  assert.equal(h.eventSignals.length, 0);
  assert.equal(h.streamCalls.length, 0);

  h.publish({ ...running }, {}, { serverID: "srv-1", windowID: "win-test" });
  assert.equal(h.eventSignals.length, 1);
  assert.equal(h.eventSignals[0].prefix, "session.");
  assert.deepEqual(plain(h.eventSignals[0].options), { server: "srv-1" });
  assert.deepEqual(plain(h.streamCalls), [
    { kind: "stream-connected", payload: { windowID: "win-test", serverID: "srv-1" } },
  ]);
});

test("relays only bridge-selected events from the stream server", () => {
  const h = makeHarness({ routed: workspace });
  h.publish({ ...running }, {}, { serverID: "srv-1", windowID: "win-test" });

  h.fireServerEvent({
    type: "session.text.delta",
    serverId: "srv-1",
    data: { delta: "hi" },
    directory: "/workspace",
  });
  h.fireServerEvent({ type: "session.updated", serverId: "srv-1", data: {} });
  h.fireServerEvent({ type: "session.text.delta", serverId: "srv-2", data: {} });
  h.fireServerEvent({ type: "session.text.delta", serverId: "srv-1", data: {} });

  const events = h.streamCalls.filter((call) => call.kind === "stream-event");
  assert.equal(events.length, 2);
  assert.deepEqual(plain(events[0].payload), {
    windowID: "win-test",
    serverID: "srv-1",
    eventType: "session.text.delta",
    data: { delta: "hi" },
    directory: "/workspace",
  });
  assert.deepEqual(plain(events[1].payload), {
    windowID: "win-test",
    serverID: "srv-1",
    eventType: "session.text.delta",
    data: {},
  });
});

test("stops relaying when the app clears the stream", () => {
  const h = makeHarness({ routed: workspace });
  h.publish({ ...running }, {}, { serverID: "srv-1", windowID: "win-test" });
  const events = h.eventSignals[0].signal;
  assert.equal(events.Size(), 1);

  h.publish({ ...running }, {}, null);
  assert.equal(events.Size(), 0);
  assert.equal(h.streamCalls.filter((call) => call.kind === "stream-disconnected").length, 0);
});

test("disconnects when the stream server endpoint changes", () => {
  const h = makeHarness({ routed: workspace });
  h.publish({ ...running }, {}, { serverID: "srv-1", windowID: "win-test" });
  h.setEndpoint({ key: "srv-1", url: "http://elsewhere", sameMachine: true });
  h.fireServersChanged();
  assert.ok(
    h.streamCalls.some(
      (call) => call.kind === "stream-disconnected" && call.payload.serverID === "srv-1",
    ),
  );
  assert.equal(h.eventSignals[0].signal.Size(), 0);
});

test("disconnects when the stream server is unhealthy or not ready", () => {
  const unhealthy = makeHarness({ routed: workspace });
  unhealthy.publish({ ...running }, {}, { serverID: "srv-1", windowID: "win-test" });
  unhealthy.setHealth({ healthy: false });
  unhealthy.fireServersChanged();
  assert.ok(unhealthy.streamCalls.some((call) => call.kind === "stream-disconnected"));

  const notReady = makeHarness({ routed: workspace });
  notReady.publish({ ...running }, {}, { serverID: "srv-1", windowID: "win-test" });
  notReady.setServerList([{ key: "srv-1", state: "starting" }]);
  notReady.fireServersChanged();
  assert.ok(notReady.streamCalls.some((call) => call.kind === "stream-disconnected"));
});

test("disconnects when the stream server's active connection drops", () => {
  const h = makeHarness({ routed: workspace });
  h.publish({ ...running }, {}, { serverID: "srv-1", windowID: "win-test" });
  h.setCurrentServer("srv-2");
  h.fireServerConnected(false);
  assert.equal(h.streamCalls.filter((call) => call.kind === "stream-disconnected").length, 0);

  h.setCurrentServer("srv-1");
  h.fireServerConnected(false);
  assert.ok(h.streamCalls.some((call) => call.kind === "stream-disconnected"));
  assert.equal(h.eventSignals[0].signal.Size(), 0);
});

test("unbinds when the app declines the stream handshake", () => {
  const h = makeHarness({ routed: workspace, streamConnected: false });
  h.publish({ ...running }, {}, { serverID: "srv-1", windowID: "win-test" });
  assert.equal(h.eventSignals[0].signal.Size(), 0);
  assert.ok(h.streamCalls.some((call) => call.kind === "stream-disconnected"));
});

test("unbinds the stream without disconnecting the app on reload", () => {
  const h = makeHarness({ routed: workspace });
  h.publish({ ...running }, {}, { serverID: "srv-1", windowID: "win-test" });
  h.dispose("reload");
  assert.equal(h.eventSignals[0].signal.Size(), 0);
  assert.equal(h.streamCalls.filter((call) => call.kind === "stream-disconnected").length, 0);
});
