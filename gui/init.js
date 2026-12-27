// OpenCode Desktop window half: palette commands, a titlebar status pill and a small floating
// voice window for the Rust voice runtime. The app half owns the conversation and publishes `converse.audio`;
// this half only sends requests and reads its snapshot. The host exposes no window id, so each
// window setup keeps a random token (persisted across hot reloads) and sends it with every
// request. `close` is sent on window close or plugin disable only after the app accepted a
// request from this window, so a window that never spoke to the app cannot stop someone else's
// conversation.
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const CONTRACT = "converse.audio";
const VOICE_WINDOW = "voice";
const TRANSCRIPT_LIMIT = 50;
const REQUEST_TIMEOUT_SECONDS = 60;
// Keep this list in sync with gui/app.js's PREFIXES. The app half cannot receive
// `Server.OnEvent`, so the owning window subscribes to `session.` and forwards only these exact
// event types over the contract.
const STREAM_PREFIX = "session.";
const STREAM_TYPES = new Set([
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
]);

const STATUS = {
  off: {
    label: "Idle",
    detail: "Not running. Start a conversation from the Command Palette.",
    icon: "waveform",
    tone: "muted",
  },
  loading: {
    label: "Starting",
    detail: "Waking the local voice engine.",
    icon: "waveform",
    tone: "info",
  },
  listening: {
    label: "Listening",
    detail: "Mic open. Say what you need.",
    icon: "outline-wave-audio",
    tone: "success",
  },
  hearing: {
    label: "Hearing you",
    detail: "Capturing your request. Pause to send it.",
    icon: "outline-audio",
    tone: "success",
  },
  thinking: {
    label: "Thinking",
    detail: "Working on your request.",
    icon: "outline-brain",
    tone: "info",
  },
  speaking: {
    label: "Speaking",
    detail: "Reading the reply aloud.",
    icon: "speech-bubble",
    tone: "info",
  },
  standby: {
    label: "Standby",
    detail: "Say the wake word to start.",
    icon: "outline-wave-audio",
    tone: "muted",
  },
  muted: {
    label: "Muted",
    detail: "Mic off. The conversation keeps running.",
    icon: "outline-eye-slash",
    tone: "warning",
  },
};

const TONE_COLOR = {
  muted: "text-weak",
  neutral: "text-weak",
  info: "status-info",
  success: "status-success",
  warning: "status-warning",
  danger: "status-danger",
};

function makeWindowID(System) {
  try {
    const id = System.RandomId();
    if (typeof id === "string" && id !== "") return id;
  } catch {}
  return `window-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function messageOf(error) {
  if (error && typeof error.message === "string" && error.message !== "") return error.message;
  if (typeof error === "string" && error !== "") return error;
  try {
    return String(error);
  } catch {
    return "Unknown error";
  }
}

function statusInfo(status) {
  if (status === "error")
    return {
      label: "Error",
      detail: "The voice engine reported an error.",
      icon: "circle-exclamation",
      tone: "danger",
    };
  const known = STATUS[status];
  if (known) return known;
  if (typeof status === "string" && status !== "")
    return {
      label: status.charAt(0).toUpperCase() + status.slice(1),
      detail: "Converse is running.",
      icon: "waveform",
      tone: "neutral",
    };
  return { label: "Running", detail: "Converse is running.", icon: "waveform", tone: "neutral" };
}

function presentation(snapshot, state) {
  if (!snapshot || snapshot.status === "off") {
    if (state === "pending")
      return {
        label: "Connecting",
        detail: "Waiting for the Converse app plugin.",
        icon: "waveform",
        tone: "neutral",
        active: false,
      };
    if (state === "failed")
      return {
        label: "Unavailable",
        detail: "The Converse app plugin is unavailable. Restart OpenCode Desktop.",
        icon: "circle-exclamation",
        tone: "danger",
        active: false,
      };
    return {
      label: STATUS.off.label,
      detail: STATUS.off.detail,
      icon: STATUS.off.icon,
      tone: STATUS.off.tone,
      active: false,
    };
  }
  const info = statusInfo(snapshot.status);
  if (snapshot.paused === true && info.label !== "Error")
    return {
      label: "Paused",
      detail:
        snapshot.status === "muted"
          ? "Spoken output paused. Microphone muted."
          : "Spoken output paused. The conversation keeps running.",
      icon: "outline-audio",
      tone: "warning",
      active: true,
    };
  if (
    snapshot.status === "loading" &&
    typeof snapshot.progress === "string" &&
    snapshot.progress !== ""
  )
    return {
      label: info.label,
      detail: snapshot.progress,
      icon: info.icon,
      tone: info.tone,
      active: true,
    };
  return { label: info.label, detail: info.detail, icon: info.icon, tone: info.tone, active: true };
}

function shortID(id) {
  if (typeof id !== "string" || id === "") return "";
  return id.length <= 12 ? id : `${id.slice(0, 8)}…${id.slice(-4)}`;
}

module.exports = plugin.defineWindow((ctx) => {
  const Contracts = ctx.GetService("Contracts");
  const Sessions = ctx.GetService("Sessions");
  const Tabs = ctx.GetService("Tabs");
  const Windows = ctx.GetService("Windows");
  const Toast = ctx.GetService("Toast");
  const System = ctx.GetService("System");
  const Server = ctx.GetService("Server");
  const Servers = ctx.GetService("Servers");
  const Store = ctx.GetService("Store");

  const audio = Contracts.Use(CONTRACT);
  const redraw = ctx.CreateSignal();
  // "always": the titlebar pill shows even while idle. "idle": it appears only while a
  // conversation is running. Persisted globally; Settings › Plugins has the row.
  const titlebarPill = Store.Value("titlebarPill", "always");
  const pending = new Map();
  let disposed = false;
  let verified = false;
  // This window asked for the running conversation, so it owns the floating window: it opens
  // it when voice starts and closes it when voice ends.
  let startedHere = false;
  let autoOpened = false;
  let stream = null;
  let windowID = makeWindowID(System);

  // A hot reload keeps the token the app already knows; a new window gets a new one.
  try {
    ctx.BindHotState(
      () => ({ windowID, verified, startedHere, autoOpened }),
      (saved) => {
        if (!saved || typeof saved !== "object") return;
        if (typeof saved.windowID === "string" && saved.windowID !== "") windowID = saved.windowID;
        if (saved.verified === true) verified = true;
        if (saved.startedHere === true) startedHere = true;
        if (saved.autoOpened === true) autoOpened = true;
        syncStream();
      },
    );
  } catch {}

  function contractValue() {
    try {
      const value = audio.Get();
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  function readSnapshot() {
    let state = null;
    try {
      state = audio.State();
    } catch {}
    if (state !== "active") return null;
    const value = contractValue();
    if (!value) return null;
    try {
      const raw = value.snapshot !== undefined ? value.snapshot : value.state;
      const snapshot = typeof raw === "function" ? raw() : raw;
      return snapshot && typeof snapshot === "object" ? snapshot : null;
    } catch {
      return null;
    }
  }

  function isRunning(snapshot) {
    return !!snapshot && snapshot.status !== "off";
  }

  function toastInfo(description) {
    if (disposed) return;
    try {
      Toast.Info("Converse", description);
    } catch {}
  }

  function toastError(description) {
    if (disposed) return;
    try {
      Toast.Error("Converse", description);
    } catch {}
  }

  function fireRedraw() {
    if (disposed) return;
    try {
      redraw.Fire();
    } catch {}
  }

  function cancelTimer(entry) {
    try {
      if (entry.timer) entry.timer.cancel();
    } catch {}
  }

  function resultFor(results, id) {
    if (!results || typeof results !== "object") return null;
    if (typeof results.get === "function") {
      const found = results.get(String(id));
      return found === undefined ? results.get(id) : found;
    }
    const found = results[String(id)];
    return found === undefined ? results[id] : found;
  }

  function drain() {
    if (pending.size === 0) return;
    const value = contractValue();
    if (!value) return;
    const rawResults = value.results;
    const results = typeof rawResults === "function" ? rawResults() : rawResults;
    if (!results) return;
    let changed = false;
    for (const [id, entry] of Array.from(pending.entries())) {
      const result = resultFor(results, id);
      if (!result) continue;
      pending.delete(id);
      cancelTimer(entry);
      changed = true;
      const error = result && typeof result === "object" ? result.error : result;
      if (error !== undefined && error !== null && error !== "" && error !== false)
        toastError(messageOf(error));
    }
    if (changed) fireRedraw();
  }

  function request(kind, payload) {
    if (disposed) return null;
    const value = contractValue();
    let state = null;
    try {
      state = audio.State();
    } catch {}
    if (state !== "active" || !value || typeof value.request !== "function") {
      toastError("Converse is not connected yet. Try again in a moment.");
      return null;
    }
    const body = Object.assign({}, payload || {}, { windowID });
    let id;
    try {
      id = value.request(kind, body);
    } catch (error) {
      toastError(messageOf(error));
      return null;
    }
    if (typeof id !== "number" || !Number.isFinite(id) || id < 0) {
      toastError("Converse is busy. Try again in a moment.");
      return null;
    }
    verified = true;
    const entry = { kind };
    pending.set(id, entry);
    try {
      entry.timer = task.delay(REQUEST_TIMEOUT_SECONDS, () => {
        // A capped result list may drop an old answer. Clear the entry; the snapshot remains
        // the source of truth for what the conversation is doing.
        if (!pending.has(id)) return;
        pending.delete(id);
        fireRedraw();
      });
    } catch {}
    if (kind === "start") toastInfo("Starting the voice engine…");
    if (kind === "stop") toastInfo("Stopping Converse…");
    drain();
    fireRedraw();
    return id;
  }

  function sendClose(reason) {
    if (!verified) return;
    const value = contractValue();
    if (!value || typeof value.request !== "function") return;
    try {
      value.request("close", { windowID, reason });
    } catch {}
  }

  // Stream calls are fire-and-check, not queued requests: they carry no result and return a
  // boolean. The app half only accepts them from the window that started the conversation.
  function requestDirect(kind, payload) {
    if (disposed) return false;
    const value = contractValue();
    if (!value || typeof value.request !== "function") return false;
    try {
      return value.request(kind, payload) === true;
    } catch {
      return false;
    }
  }

  function streamCall(kind, serverID, extra) {
    return requestDirect(kind, Object.assign({ windowID, serverID }, extra || {}));
  }

  function readStream(value) {
    if (!value || typeof value !== "object") return null;
    try {
      let raw = value.stream;
      if (typeof raw === "function") raw = raw();
      if (!raw || typeof raw !== "object") return null;
      if (typeof raw.serverID !== "string" || raw.serverID === "") return null;
      if (typeof raw.windowID !== "string" || raw.windowID === "") return null;
      return { serverID: raw.serverID, windowID: raw.windowID };
    } catch {
      return null;
    }
  }

  function relayStop(relay) {
    if (!relay || relay.closed) return;
    relay.closed = true;
    for (const handle of relay.handles) {
      try {
        handle.Disconnect();
      } catch {}
    }
    relay.handles = [];
    if (stream === relay) stream = null;
  }

  function relayDisconnect(relay) {
    if (!relay || relay.closed) return;
    const serverID = relay.serverID;
    relayStop(relay);
    streamCall("stream-disconnected", serverID);
  }

  function relayCheck(relay) {
    if (!relay || relay.closed || stream !== relay) return;
    let endpoint = null;
    let state = null;
    let health = null;
    try {
      endpoint = Servers.Endpoint(relay.serverID);
    } catch {}
    try {
      state = Servers.List().find((item) => item && item.key === relay.serverID) || null;
    } catch {}
    try {
      health = Servers.Health(relay.serverID);
    } catch {}
    if (
      !endpoint ||
      endpoint.url !== relay.url ||
      !state ||
      state.state !== "ready" ||
      (health && health.healthy === false)
    )
      relayDisconnect(relay);
  }

  function relayStart(wanted) {
    if (disposed || !wanted || wanted.windowID !== windowID || stream) return;
    let endpoint = null;
    try {
      endpoint = Servers.Endpoint(wanted.serverID);
    } catch {}
    if (!endpoint || typeof endpoint.url !== "string" || endpoint.url === "") {
      streamCall("stream-disconnected", wanted.serverID);
      return;
    }
    const relay = {
      serverID: wanted.serverID,
      windowID: wanted.windowID,
      url: endpoint.url,
      handles: [],
      closed: false,
      connected: false,
    };
    // Publish the relay before subscribing so a synchronous contract change cannot start twice.
    stream = relay;
    let events = null;
    try {
      events = Server.OnEvent(STREAM_PREFIX, { server: wanted.serverID });
    } catch {
      relayDisconnect(relay);
      return;
    }
    try {
      relay.handles.push(
        events.Connect((event) => {
          if (relay.closed || stream !== relay || !relay.connected) return;
          if (!event || event.serverId !== relay.serverID) return;
          if (!STREAM_TYPES.has(event.type)) return;
          const extra = {
            eventType: event.type,
            data: event.data,
          };
          if (typeof event.directory === "string") extra.directory = event.directory;
          streamCall("stream-event", relay.serverID, extra);
        }),
      );
    } catch {
      relayDisconnect(relay);
      return;
    }
    try {
      relay.handles.push(Servers.Changed.Connect(() => relayCheck(relay)));
    } catch {}
    try {
      relay.handles.push(
        Server.Connected.Connect((up) => {
          if (relay.closed || stream !== relay) return;
          let active = null;
          try {
            active = Servers.Current();
          } catch {}
          if (active !== relay.serverID) return;
          if (!up) relayDisconnect(relay);
          else relayCheck(relay);
        }),
      );
    } catch {}
    relay.connected = streamCall("stream-connected", wanted.serverID);
    if (!relay.connected) {
      relayDisconnect(relay);
      return;
    }
    relayCheck(relay);
  }

  function syncStream() {
    if (disposed) return;
    let state = null;
    try {
      state = audio.State();
    } catch {}
    const wanted = state === "active" ? readStream(contractValue()) : null;
    const mine = wanted && wanted.windowID === windowID ? wanted : null;
    if (stream && (!mine || stream.serverID !== mine.serverID)) relayStop(stream);
    if (!mine || stream) return;
    relayStart(mine);
  }

  function routedSession() {
    try {
      return Sessions.Routed() || null;
    } catch {
      return null;
    }
  }

  // Where voice would start from. A session on screen gives everything, including the session
  // to follow. A new-session page has a server and a folder but no session yet. Home has
  // neither, and Converse never guesses a location on the user's behalf.
  function startTarget() {
    const session = routedSession();
    if (session && typeof session.id === "string" && session.id !== "") return session;
    let tabs = null;
    try {
      tabs = Tabs.List();
    } catch {}
    const active = Array.isArray(tabs) ? tabs.find((tab) => tab && tab.active === true) : null;
    if (!active) return null;
    return {
      id: typeof active.sessionId === "string" ? active.sessionId : "",
      serverId: active.server,
      directory: active.directory,
    };
  }

  function targetPayload(snapshot) {
    const payload = {};
    if (snapshot && typeof snapshot.serverID === "string" && snapshot.serverID !== "")
      payload.serverID = snapshot.serverID;
    if (snapshot && typeof snapshot.sessionID === "string" && snapshot.sessionID !== "")
      payload.sessionID = snapshot.sessionID;
    return payload;
  }

  // `target` is a session on screen, or the server and folder of a new-session page (no `id`).
  function startConversation(target) {
    if (!target) {
      toastInfo(
        "Converse starts in the folder you are viewing. Open a project session, or a new session in a folder, then start it.",
      );
      return;
    }
    if (isRunning(readSnapshot())) {
      toastInfo("Converse is already running. Stop it before starting elsewhere.");
      return;
    }
    const serverID = typeof target.serverId === "string" ? target.serverId : "";
    const directory = typeof target.directory === "string" ? target.directory : "";
    if (serverID === "") {
      toastError("This page's server is unavailable. Reconnect it and try again.");
      return;
    }
    if (directory.trim() === "") {
      toastError("This page has no folder. Open a project session first.");
      return;
    }
    const payload = { serverID, directory };
    // A session the user starts from is followed automatically once voice is ready.
    if (typeof target.id === "string" && target.id !== "") payload.sessionID = target.id;
    if (request("start", payload) !== null) {
      startedHere = true;
      autoOpened = false;
      syncWindow();
    }
  }

  function stopConversation() {
    const snapshot = readSnapshot();
    if (!isRunning(snapshot)) {
      toastInfo("Converse is not running.");
      return;
    }
    request("stop", targetPayload(snapshot));
  }

  function togglePause() {
    const snapshot = readSnapshot();
    if (!isRunning(snapshot)) {
      toastInfo("Converse is not running.");
      return;
    }
    request("pause", Object.assign(targetPayload(snapshot), { paused: snapshot.paused !== true }));
  }

  function toggleMute() {
    const snapshot = readSnapshot();
    if (!isRunning(snapshot)) {
      toastInfo("Converse is not running.");
      return;
    }
    request("mute", targetPayload(snapshot));
  }

  function attachCurrent() {
    const session = routedSession();
    if (!session || typeof session.id !== "string" || session.id === "") {
      toastInfo("Open the session you want the supervisor to follow.");
      return;
    }
    const snapshot = readSnapshot();
    if (!isRunning(snapshot)) {
      // Starting is explicit, and it follows the session on screen without a second step.
      startConversation(session);
      return;
    }
    if (snapshot.sessionID === session.id) {
      toastInfo("That is the supervisor's own session.");
      return;
    }
    if (
      typeof snapshot.serverID === "string" &&
      snapshot.serverID !== "" &&
      typeof session.serverId === "string" &&
      session.serverId !== "" &&
      snapshot.serverID !== session.serverId
    ) {
      toastError(
        "That session is on a different server than the running conversation. Stop Converse and start it there.",
      );
      return;
    }
    request("attach", {
      sessionID: session.id,
      serverID: session.serverId,
      directory: session.directory,
    });
  }

  function detachCurrent() {
    const session = routedSession();
    if (!session || typeof session.id !== "string" || session.id === "") {
      toastInfo("Open the session you want the supervisor to stop following.");
      return;
    }
    const snapshot = readSnapshot();
    if (!isRunning(snapshot)) {
      toastInfo("Converse is not running.");
      return;
    }
    if (snapshot.sessionID === session.id) {
      toastInfo("That is the supervisor's own session.");
      return;
    }
    if (
      typeof snapshot.serverID === "string" &&
      snapshot.serverID !== "" &&
      typeof session.serverId === "string" &&
      session.serverId !== "" &&
      snapshot.serverID !== session.serverId
    ) {
      toastError("That session is on a different server than the running conversation.");
      return;
    }
    request("detach", {
      sessionID: session.id,
      serverID: session.serverId,
      directory: session.directory,
    });
  }

  function openSupervisor() {
    const snapshot = readSnapshot();
    if (!snapshot || typeof snapshot.sessionID !== "string" || snapshot.sessionID === "") {
      toastInfo("No supervisor session yet. Start Converse first.");
      return;
    }
    const spec = { sessionId: snapshot.sessionID, focus: true };
    if (typeof snapshot.serverID === "string" && snapshot.serverID !== "")
      spec.server = snapshot.serverID;
    try {
      if (!Tabs.Open(spec)) toastError("Could not open the supervisor session.");
    } catch (error) {
      toastError(messageOf(error));
    }
  }

  function windowOpen() {
    try {
      return Windows.IsOpen(VOICE_WINDOW) === true;
    } catch {
      return false;
    }
  }

  function openVoiceWindow() {
    try {
      Windows.Open(VOICE_WINDOW, { alwaysOnTop: true });
    } catch (error) {
      toastError(messageOf(error));
    }
  }

  function closeVoiceWindow() {
    try {
      Windows.Close(VOICE_WINDOW);
    } catch {}
  }

  // The window the user asked to see: from the titlebar pill or the palette. It never starts
  // voice, and closing it never stops a conversation.
  function showWindow() {
    openVoiceWindow();
  }

  // Keep the floating window in step with the conversation this window started: open it as
  // voice starts, close it once voice has ended.
  function syncWindow() {
    if (disposed || !startedHere) return;
    const running = isRunning(readSnapshot());
    if (running && !autoOpened) {
      autoOpened = true;
      openVoiceWindow();
    } else if (!running && autoOpened) {
      autoOpened = false;
      startedHere = false;
      closeVoiceWindow();
    }
  }

  function waitingLabel() {
    if (pending.size === 0) return "";
    const kinds = [];
    for (const entry of pending.values()) if (!kinds.includes(entry.kind)) kinds.push(entry.kind);
    return `Waiting for Converse: ${kinds.join(", ")}…`;
  }

  function interruptedText(cut) {
    let text = "Interrupted";
    if (typeof cut.playedPercent === "number")
      text += ` after ${Math.round(cut.playedPercent)}% of the spoken reply`;
    if (typeof cut.heard === "string" && cut.heard !== "") text += `. Heard: “${cut.heard}”`;
    return ui.text(text, { size: 11, color: "text-weak", wrap: true });
  }

  function transcriptNode(entries) {
    const rows =
      entries.length === 0
        ? [ui.text("No messages yet.", { size: 12, color: "text-faint", wrap: true })]
        : entries.map((entry, index) => {
            if (!entry || typeof entry !== "object") return null;
            const note = entry.role === "note";
            const role =
              entry.role === "user"
                ? "You"
                : entry.role === "assistant"
                  ? entry.speaker || "Supervisor"
                  : "Note";
            const to = typeof entry.to === "string" && entry.to !== "" ? ` → ${entry.to}` : "";
            return ui.col({ key: `entry-${index}`, gap: 2 }, [
              ui.text(`${role}${to}`, {
                size: 10,
                weight: "semibold",
                tracking: 0.4,
                color: note ? "text-faint" : "text-weak",
                noWrap: true,
                truncate: true,
              }),
              ui.text(String(entry.text === undefined ? "" : entry.text), {
                size: 13,
                color: note ? "text-weak" : "text-base",
                opacity: note ? 0.8 : 1,
                wrap: true,
                selectable: true,
              }),
            ]);
          });
    return ui.col({ grow: 1, minH: 0, gap: 10, scrollY: true, stickBottom: true }, rows);
  }

  function controlsNode(snapshot, running, paused, muted) {
    const buttons = [];
    if (!running) {
      buttons.push(
        ui.button({
          key: "start",
          text: "Start conversation",
          variant: "primary",
          size: "small",
          disabled: audio.State() !== "active",
          onPress: () => startConversation(startTarget()),
        }),
      );
    } else {
      buttons.push(
        ui.button({
          key: "mute",
          text: muted ? "Unmute" : "Mute",
          icon: muted ? "outline-eye-slash" : "outline-audio",
          size: "small",
          onPress: toggleMute,
        }),
        ui.button({
          key: "pause",
          text: paused ? "Resume" : "Pause",
          size: "small",
          onPress: togglePause,
        }),
      );
      if (snapshot && typeof snapshot.sessionID === "string" && snapshot.sessionID !== "")
        buttons.push(
          ui.button({ key: "open", text: "Session", size: "small", onPress: openSupervisor }),
        );
      buttons.push(
        ui.button({
          key: "stop",
          text: "Stop",
          variant: "danger",
          size: "small",
          onPress: stopConversation,
        }),
      );
    }
    return ui.row({ gap: 6, wrap: true, align: "center" }, buttons);
  }

  function voiceNode() {
    const snapshot = readSnapshot();
    const info = presentation(snapshot, audio.State());
    const running = isRunning(snapshot);
    const paused = !!snapshot && snapshot.paused === true;
    const muted = !!snapshot && snapshot.status === "muted";
    const entries =
      snapshot && Array.isArray(snapshot.transcript)
        ? snapshot.transcript.slice(-TRANSCRIPT_LIMIT)
        : [];
    const participants =
      snapshot && Array.isArray(snapshot.participants) ? snapshot.participants : [];
    const waiting = waitingLabel();
    const header = [ui.icon(info.icon, { size: 16, color: TONE_COLOR[info.tone] || "text-weak" })];
    header.push(
      ui.text(info.label, { size: 14, weight: "semibold", color: "text-strong", noWrap: true }),
    );
    if (snapshot && typeof snapshot.speaker === "string" && snapshot.speaker !== "")
      header.push(
        ui.text(`· ${snapshot.speaker}`, {
          size: 12,
          color: "text-weak",
          truncate: true,
          shrink: true,
        }),
      );

    const children = [
      ui.row({ gap: 8, align: "center" }, header),
      ui.text(info.detail, { size: 12, color: "text-weak", wrap: true }),
    ];
    if (snapshot && typeof snapshot.progress === "string" && snapshot.progress !== "")
      children.push(ui.text(snapshot.progress, { size: 11, color: "text-faint", wrap: true }));
    if (participants.length > 1)
      children.push(
        ui.text(
          participants
            .map((participant) =>
              participant && typeof participant.name === "string" ? participant.name : "Agent",
            )
            .join(" · "),
          { size: 11, color: "text-weak", wrap: true },
        ),
      );
    if (waiting) children.push(ui.text(waiting, { size: 11, color: "text-faint", wrap: true }));
    children.push(controlsNode(snapshot, running, paused, muted));
    children.push(ui.divider());
    children.push(transcriptNode(entries));
    if (snapshot && snapshot.interrupted && typeof snapshot.interrupted === "object")
      children.push(interruptedText(snapshot.interrupted));
    return ui.col({ key: "converse-voice", h: "full", minH: 0, gap: 10, pad: 12 }, children);
  }

  const changed = audio.Changed.Connect(() => {
    drain();
    syncStream();
    syncWindow();
    fireRedraw();
  });
  // Another window, or the Settings row, can flip the pill mode.
  const titlebarPillChanged = titlebarPill.Changed.Connect(() => fireRedraw());
  syncStream();
  // A hot reload restores the window token through BindHotState after setup returns.
  try {
    task.defer(syncStream);
  } catch {}

  ctx.Disposing.Connect((reason) => {
    disposed = true;
    try {
      changed.Disconnect();
    } catch {}
    try {
      titlebarPillChanged.Disconnect();
    } catch {}
    if (stream) relayStop(stream);
    for (const entry of pending.values()) cancelTimer(entry);
    pending.clear();
    // A hot reload keeps the conversation: the new setup restores the same window token.
    if (reason === "window-close" || reason === "disable") sendClose(reason);
  });

  const keywords =
    "converse voice audio supervisor speech microphone transcript listening pause mute";
  function command(spec) {
    ctx.AddCommand(
      Object.assign(
        {
          group: "Converse",
          keywords,
          enabled: true,
        },
        spec,
        { slash: { name: `converse-${spec.id}` } },
      ),
    );
  }

  command({
    id: "start",
    title: "Converse: start conversation",
    description: "Start the voice supervisor on the server and folder you are viewing.",
    section: "session",
    order: 10,
    run: () => {
      startConversation(startTarget());
      return null;
    },
  });
  command({
    id: "stop",
    title: "Converse: stop conversation",
    description: "End the conversation and close the microphone.",
    section: "session",
    order: 20,
    run: () => {
      stopConversation();
      return null;
    },
  });
  command({
    id: "pause",
    title: "Converse: pause/resume spoken output",
    description: "Hold spoken replies without stopping the conversation or its work.",
    section: "session",
    order: 30,
    run: () => {
      togglePause();
      return null;
    },
  });
  command({
    id: "mute",
    title: "Converse: mute/unmute microphone",
    description: "Toggle microphone input while the conversation keeps running.",
    section: "session",
    order: 40,
    run: () => {
      toggleMute();
      return null;
    },
  });
  command({
    id: "attach",
    title: "Converse: talk to this session",
    description: "Follow the session this window shows; starts voice first if it is not running.",
    section: "session",
    order: 50,
    run: () => {
      attachCurrent();
      return null;
    },
  });
  command({
    id: "detach",
    title: "Converse: stop talking to this session",
    description: "Stop following the session this window shows.",
    section: "session",
    order: 60,
    run: () => {
      detachCurrent();
      return null;
    },
  });
  command({
    id: "open",
    title: "Converse: open supervisor session",
    description: "Open the supervisor's own session in a tab.",
    section: "navigation",
    order: 70,
    run: () => {
      openSupervisor();
      return null;
    },
  });
  command({
    id: "window",
    title: "Converse: show voice window",
    description: "Show the floating voice window with live status, controls and transcript.",
    section: "navigation",
    order: 80,
    run: () => {
      showWindow();
      return null;
    },
  });

  // Settings › Plugins › Converse: one row that flips the titlebar pill's idle behavior.
  // The switch writes the global store, so the choice holds across windows and restarts.
  ctx.AddSetting({
    id: "titlebar-pill",
    title: "Titlebar pill",
    description: "Show the Converse pill while idle, or only during a conversation.",
    keywords: "titlebar pill idle status visibility",
    render: (view) =>
      view.Memo(
        "converse-titlebar-setting",
        `${titlebarPill.Version()}:${redraw.Version()}`,
        () => {
          const always = titlebarPill.Get() === "always";
          return ui.row({ key: "converse-titlebar-row", gap: 10, align: "center" }, [
            ui.switch({
              key: "converse-titlebar-switch",
              label: "Show the titlebar pill while idle",
              checked: always,
              onChange: (event) => {
                titlebarPill.Set(event.checked ? "always" : "idle");
                fireRedraw();
              },
            }),
            ui.text(always ? "Always visible" : "Hidden while idle", {
              size: 12,
              color: "text-weak",
            }),
          ]);
        },
      ),
  });

  // A small floating window that stays above the app, so the conversation is visible while the
  // user works in another window. Closing it only hides it; Stop is what ends voice.
  ctx.AddWindow({
    id: VOICE_WINDOW,
    title: "Converse",
    width: 360,
    height: 440,
    minWidth: 300,
    minHeight: 220,
    resizable: true,
    alwaysOnTop: true,
    render: (view, props) => {
      const version = [
        audio.Generation(),
        redraw.Version(),
        audio.State(),
        props.width,
        props.height,
      ].join(":");
      return view.Memo("converse-voice", version, () => voiceNode());
    },
  });

  ctx.AddTitlebarItem({
    id: "status",
    show: () => {
      const snapshot = readSnapshot();
      // "idle" mode keeps the titlebar quiet until a conversation runs; "always" shows the
      // pill in every state, including Idle, Connecting and Unavailable.
      if (!isRunning(snapshot) && titlebarPill.Get() !== "always") return null;
      const info = presentation(snapshot, audio.State());
      return {
        label: `Converse: ${info.label}`,
        title: `Converse: ${info.label}. ${info.detail}`,
        icon: info.icon,
        busy: !!snapshot && snapshot.status === "loading",
      };
    },
    run: showWindow,
  });
});
