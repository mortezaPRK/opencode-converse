const plugin = require("@opencode/plugin");
const { NODE_MAJOR, materialize } = require("./materialize.js");

const PREFIXES = [
  "session.moved",
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.step.started",
  "session.text.delta",
  "session.text.ended",
];
const MAX_FRAME = 2_097_152;
const errorMessage = (error) => String(error?.message ?? error).slice(0, 2000);

/** Turn a spawn failure into something a person can act on. */
function launchProblem(error) {
  const text = errorMessage(error);
  if (/\bnode\b.*(not found|No such file|cannot find|os error 2|program not found)/i.test(text))
    return `Converse needs Node.js ${NODE_MAJOR} or newer on your PATH. Install it, then start Converse again.`;
  return text;
}

// Treat the local bridge as a narrow transport adapter, not a general Desktop HTTP proxy.
function allowed(method, path) {
  const route = String(path).split("?", 1)[0];
  if (method === "GET") return route === "/api/plugin";
  if (method === "POST") {
    return (
      /^\/api\/rpc\/converse\/(hello|start|stop|idle|turn|attach|detach|renew)$/.test(route) ||
      /^\/api\/session\/[a-zA-Z0-9_-]+\/(prompt|interrupt)$/.test(route)
    );
  }
  return (
    method === "DELETE" && /^\/api\/session\/[a-zA-Z0-9_-]+\/inbox\/[a-zA-Z0-9_-]+$/.test(route)
  );
}

module.exports = plugin.defineApp((ctx) => {
  const { App, Contracts, Process, Server, Servers, Store, Toast } = ctx.services;
  const devices = Store.Value("devices", {});
  let current = null;
  let launching = null;
  let preparing = null;
  let snapshot = null;
  let disposed = false;
  let callID = 0;
  const pending = {};
  const results = {};
  const recent = [];

  function publish() {
    if (!disposed) {
      const stream = current?.subscribed
        ? { serverID: current.serverID, windowID: current.owner }
        : null;
      Contracts.Provide("converse.audio", { snapshot, results, request, stream });
    }
  }

  function finish(id, error) {
    if (!Object.hasOwn(pending, id)) return;
    delete pending[id];
    results[id] = error ? { error: errorMessage(error) } : {};
    recent.push(id);
    if (recent.length > 32) delete results[recent.shift()];
    publish();
  }

  function report(error) {
    if (!disposed) Toast.Error("Converse", errorMessage(error));
  }

  function write(active, message) {
    if (current !== active) return false;
    const frame = JSON.stringify(message);
    if (frame.length > MAX_FRAME) {
      sendDisconnect(active);
      return false;
    }
    return active.process.Write(frame + "\n");
  }

  function subscribe(active, subscribed) {
    if (active.subscribed === subscribed) return;
    active.subscribed = subscribed;
    if (!subscribed) active.connected = false;
    publish();
  }

  function sendDisconnect(active) {
    subscribe(active, false);
    write(active, { type: "disconnected" });
  }

  function streamRequest(active, kind, payload) {
    if (
      !active?.subscribed ||
      payload?.windowID !== active.owner ||
      payload?.serverID !== active.serverID
    )
      return false;
    if (kind === "stream-disconnected" || Servers.Endpoint(active.serverID)?.url !== active.url) {
      sendDisconnect(active);
      return true;
    }
    if (kind === "stream-connected") {
      if (active.connected) return true;
      active.connected = write(active, { type: "connected" });
      return active.connected;
    }
    if (!active.connected || kind !== "stream-event" || !PREFIXES.includes(payload.eventType))
      return false;
    return write(active, {
      type: "event",
      eventType: payload.eventType,
      data: payload.data,
      directory: payload.directory,
    });
  }

  async function relay(active, message) {
    if (!allowed(message.method, message.path)) {
      write(active, { type: "response", id: message.id, status: 0 });
      return;
    }
    if (Servers.Endpoint(active.serverID)?.url !== active.url) {
      write(active, { type: "response", id: message.id, status: 0 });
      sendDisconnect(active);
      return;
    }
    try {
      const response = await Server.RequestAsync(message.method, message.path, message.body, {
        server: active.serverID,
        timeout: message.path.startsWith("/api/rpc/converse/stop") ? 15 : 10,
      });
      write(active, {
        type: "response",
        id: message.id,
        status: response.status,
        body: response.json,
      });
    } catch {
      write(active, { type: "response", id: message.id, status: 0 });
    }
  }

  // Check the helper in the data folder before every start, and write it if needed.
  function prepare() {
    preparing ??= materialize(App).then(
      (spec) => {
        preparing = null;
        return spec;
      },
      (error) => {
        preparing = null;
        throw error;
      },
    );
    return preparing;
  }

  function stop(active, id) {
    if (active.stopping) {
      if (id) active.stopIDs.push(id);
      return;
    }
    active.stopping = true;
    if (id) active.stopIDs.push(id);
    if (active.ready) write(active, { type: "stop", id });
    // Up to four supervisor sessions can need individual cleanup deadlines.
    active.stopTimer = setTimeout(() => active.process.Kill(), 80_000);
  }

  function start(id, payload) {
    const serverID = payload?.serverID;
    const directory = payload?.directory;
    if (current || launching)
      throw new Error("Stop the current Converse conversation before starting another");
    if (
      typeof serverID !== "string" ||
      !serverID ||
      typeof directory !== "string" ||
      !directory.trim() ||
      typeof payload.windowID !== "string" ||
      !payload.windowID
    )
      throw new Error("Open a session on the desired server and location before starting Converse");
    const url = Servers.Endpoint(serverID)?.url;
    if (!url) throw new Error("Selected server is unavailable; reconnect before starting Converse");
    // Desktop's Write returns false until the supervisor has installed the stdin
    // pipe. Pass the first frame as Spawn's initial stdin instead.
    const initial = JSON.stringify({
      type: "start",
      id,
      serverID,
      directory,
      ...(typeof payload.sessionID === "string" && payload.sessionID
        ? { sessionID: payload.sessionID }
        : {}),
      settings: devices.Get(),
    });
    const attempt = { owner: payload.windowID, cancelled: false };
    launching = attempt;
    prepare().then(
      (spec) => {
        if (launching === attempt) launching = null;
        if (attempt.cancelled || disposed) {
          finish(id, "Converse was stopped before it started");
          return;
        }
        try {
          launch(id, payload, initial, spec, url);
        } catch (error) {
          finish(id, error);
        }
      },
      (error) => {
        if (launching === attempt) launching = null;
        finish(id, error);
      },
    );
  }

  function launch(id, payload, initial, spec, url) {
    const serverID = payload.serverID;
    const endpoint = Servers.Endpoint(serverID);
    if (!endpoint)
      throw new Error("Selected server is unavailable; reconnect before starting Converse");
    if (endpoint.url !== url)
      throw new Error("The selected server changed while Converse was starting; start it again");
    const process = Process.Spawn({
      ...spec,
      encoding: "utf8",
      stdin: initial + "\n",
      keepStdin: true,
    });
    const active = {
      process,
      serverID,
      url: endpoint.url,
      owner: payload.windowID,
      subscribed: false,
      connected: false,
      partial: "",
      stderr: "",
      stopIDs: [],
      stopError: null,
    };
    current = active;
    snapshot = { status: "loading", serverID, sessionID: null, paused: false, transcript: [] };
    process.Output.Connect((stream, text) => {
      if (stream === "stderr") {
        // The launcher explains why it refused to run; keep the tail for the exit report.
        active.stderr = (active.stderr + text).slice(-2000);
        return;
      }
      if (stream !== "stdout" || current !== active) return;
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        active.partial += lines[i];
        if (active.partial.length > MAX_FRAME) {
          report("Converse voice helper emitted an oversized frame");
          stop(active);
          return;
        }
        if (i === lines.length - 1) break;
        const line = active.partial;
        active.partial = "";
        if (!line.trim()) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          report("Converse voice helper emitted an invalid frame");
          stop(active);
          return;
        }
        if (message.type === "ready") {
          active.ready = true;
          if (active.stopping) write(active, { type: "stop", id: active.stopIDs[0] });
        } else if (message.type === "request") void relay(active, message);
        else if (message.type === "subscribe") subscribe(active, true);
        else if (message.type === "unsubscribe") subscribe(active, false);
        else if (message.type === "snapshot") {
          snapshot = message.value;
          publish();
        } else if (message.type === "result") {
          if (active.stopIDs.includes(message.id)) active.stopError = message.error;
          else finish(message.id, message.error);
        } else if (message.type === "error") {
          report(message.message);
        }
      }
    });
    process.Exited.Connect((exit) => {
      if (current !== active) return;
      clearTimeout(active.stopTimer);
      current = null;
      snapshot = null;
      const error = exit.error
        ? launchProblem(exit.error)
        : exit.code !== 0
          ? active.stderr.trim() || "Converse voice helper exited unexpectedly"
          : null;
      for (const key of Object.keys(pending)) {
        const pendingID = Number(key);
        if (active.stopIDs.includes(pendingID)) finish(pendingID, active.stopError || error);
        else finish(pendingID, error || "Converse conversation ended");
      }
      if (error && !active.stopping) report(error);
      publish();
    });
    publish();
  }

  function request(kind, payload) {
    if (typeof kind === "string" && kind.startsWith("stream-"))
      return streamRequest(current, kind, payload);
    if (kind === "close") {
      const active = current;
      if (active && payload?.windowID === active.owner) stop(active);
      if (launching && payload?.windowID === launching.owner) launching.cancelled = true;
      return true;
    }
    if (disposed || Object.keys(pending).length >= 32) return null;
    const id = ++callID;
    pending[id] = true;
    // Run after the calling window receives its ID and can begin observing results.
    task.defer(() => {
      const active = current;
      try {
        if (kind === "start") start(id, payload);
        else if (launching && payload?.windowID !== launching.owner) {
          throw new Error("Converse is owned by another window");
        } else if (active && payload?.windowID !== active.owner) {
          throw new Error("Converse is owned by another window");
        } else if (kind === "stop") {
          if (launching) launching.cancelled = true;
          if (active) stop(active, id);
          else finish(id);
        } else {
          if (!active || active.stopping || !snapshot?.sessionID || snapshot.status === "off")
            throw new Error("Converse is not running");
          if (kind === "attach" || kind === "detach") {
            if (payload?.serverID !== active.serverID)
              throw new Error("This session is on a different server than the conversation");
            if (typeof payload.sessionID !== "string" || !payload.sessionID)
              throw new Error("Open a session first");
            if (!write(active, { type: kind, id, sessionID: payload.sessionID }))
              throw new Error("Converse bridge is unavailable");
          } else if (kind === "mute" || kind === "pause") {
            if (!write(active, { type: kind, id, paused: !snapshot.paused }))
              throw new Error("Converse bridge is unavailable");
          } else throw new Error("Unknown Converse command");
        }
      } catch (error) {
        finish(id, error);
      }
    });
    return id;
  }

  App.HostWindowClosed.Connect((remaining) => {
    if (remaining) return;
    if (launching) launching.cancelled = true;
    if (current) stop(current);
  });
  App.BeforeQuit.Connect(() => {
    if (launching) launching.cancelled = true;
    if (current) stop(current);
  });
  ctx.Disposing.Connect(() => {
    if (launching) launching.cancelled = true;
    if (current) stop(current);
    disposed = true;
  });
  prepare().catch(() => {});
  publish();
});
