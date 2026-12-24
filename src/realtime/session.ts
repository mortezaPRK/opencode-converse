import { randomUUID } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import { acquireConversationLock, type ConversationLock } from "../client/lock.js";
import type { EngineOptions } from "../client/engine.js";
import { createBridge, type BridgeClient, type BridgeOptions } from "../client/bridge.js";
import type { Runtime, RuntimeOptions } from "../client/runtime.js";
import { object, resolveRoster, type RuntimeConfig } from "../config.js";
import { RPC_PROTOCOL } from "../rpc.js";
import { MAX_FRAME_BYTES, type EngineMessage, type HostMessage } from "../protocol.js";
import type { Supervisor } from "../supervisor.js";
import {
  AUDIO_FRAME_HEADER_BYTES,
  createAudioPipeServer,
  type AudioPipeServer,
} from "./audio-pipe.js";

export const REALTIME_MODEL = "converse-realtime";
const MAX_PENDING_AUDIO_BYTES = MAX_FRAME_BYTES * 2;

type BridgeContext = Pick<Plugin.Context, "event" | "location" | "session">;
type BridgeSupervisor = Pick<
  Supervisor,
  "start" | "stop" | "renew" | "attachForUser" | "detachForUser" | "setTurnOrigin" | "setIdle"
>;

function inProcessClient(
  ctx: BridgeContext,
  supervisor: BridgeSupervisor,
  packageRoot: string,
): BridgeClient {
  // The in-process Plugin SDK does not currently expose session.inbox.cancel.
  const session: Plugin.Context["session"] & Pick<BridgeClient["session"], "inbox"> = ctx.session;
  return {
    rpc: () => ({
      hello: async () => ({ protocol: RPC_PROTOCOL, packageRoot }),
      start: (input) => supervisor.start(input?.participant, input?.client),
      renew: (input) => supervisor.renew(input.supervisorID),
      stop: (input) => supervisor.stop(input.sessionID),
      attach: (input) => supervisor.attachForUser(input.supervisorID, input.sessionID),
      detach: (input) => supervisor.detachForUser(input.supervisorID, input.sessionID),
      turn: (input) => supervisor.setTurnOrigin(input.supervisorID, input.origin),
      idle: (input) => supervisor.setIdle(input.supervisorID, input.idle),
    }),
    event: { subscribe: (options) => ctx.event.subscribe(options) },
    session: {
      prompt: (input, options) => session.prompt(input, options),
      interrupt: (input, options) => session.interrupt(input, options),
      ...(session.inbox ? { inbox: session.inbox } : {}),
    },
  };
}

export interface RealtimeSessionOptions {
  ctx: BridgeContext;
  supervisor: BridgeSupervisor;
  packageRoot: string;
  runtime?: RuntimeConfig;
  runtimeFactory?: (options: RuntimeOptions) => Runtime;
  bridgeFactory?: (options: BridgeOptions) => { start(): Promise<void>; stop(): Promise<void> };
  debug?: boolean;
  /** Internal test seam: names the state folder, which also makes the lock machine-wide. */
  state?: Pick<EngineOptions, "env" | "platform" | "home">;
}

export interface RealtimeSocket {
  send(text: string): void;
  close(code: number, reason: string): void;
}

interface Response {
  id: string;
  itemID: string;
  generation?: bigint;
  transcripts: Map<string, number>;
}

export class RealtimeSession {
  private readonly directory: string;
  private readonly session;
  private readonly participants;
  private readonly startup: Promise<void>;
  private bridge?: ReturnType<NonNullable<RealtimeSessionOptions["bridgeFactory"]>>;
  private lock?: ConversationLock;
  private failure?: { code: string; message: string };
  private audio?: AudioPipeServer;
  private audioConnected = false;
  private pendingAudio: Buffer[] = [];
  private pendingAudioBytes = 0;
  private runtime?: Runtime;
  private closing?: Promise<void>;
  private response?: Response;
  private activeGeneration = 0n;
  private awaitingFlush = false;
  private inputItem?: string;
  private hearing = false;
  /** Input position of speech heard over a reply, until the engine knows it is an interruption. */
  private heardAt?: number;
  private inputSamples = 0;

  constructor(
    private readonly socket: RealtimeSocket,
    private readonly options: RealtimeSessionOptions,
    model: string,
  ) {
    this.directory = options.ctx.location.directory;
    this.session = {
      id: `sess_${randomUUID()}`,
      object: "realtime.session",
      model,
      modalities: ["audio", "text"],
      input_audio_format: "pcm16",
      output_audio_format: "pcm16",
      turn_detection: { type: "server_vad" },
    };
    this.participants = resolveRoster(options.runtime?.agents);
    this.startup = Promise.resolve().then(() => this.start());
    void this.startup.catch(() => this.fail());
    this.emit("session.created", { session: this.session });
  }

  private async start() {
    if (this.closing) return;
    // One conversation per machine, shared with desktop clients: taken before any audio
    // endpoint or server session exists, so the loser fails without side effects.
    if (!this.options.runtimeFactory || this.options.state) {
      try {
        this.lock = acquireConversationLock({
          ...this.options.state,
          onLost: () => this.fail(),
        });
      } catch (error) {
        this.failure = {
          code: "conversation_already_running",
          message: error instanceof Error ? error.message : String(error),
        };
        throw error;
      }
    }
    this.audio = await createAudioPipeServer({
      onPcm: (generation, pcm) => this.onPcm(generation, pcm),
      onFlush: (generation) => this.onFlush(generation),
      onEnd: (generation) => this.onEnd(generation),
      onError: () => this.fail(),
    });
    if (this.closing) {
      await this.audio.close();
      return;
    }
    const audio = this.audio;
    void audio.connected.then(
      () => {
        if (this.closing) return;
        this.audioConnected = true;
        for (const pcm of this.pendingAudio) audio.sendPcm(pcm);
        this.clearPendingAudio();
      },
      () => {},
    );
    const {
      ctx,
      supervisor,
      packageRoot,
      runtime,
      runtimeFactory,
      bridgeFactory = createBridge,
    } = this.options;
    const { port, token } = this.audio;
    this.bridge = bridgeFactory({
      client: inProcessClient(ctx, supervisor, packageRoot),
      target: { serverID: "in-process", directory: this.directory },
      packageRoot,
      runtimeConfig: runtime,
      settings: { headlessAudio: { port, token } },
      onChange: (snapshot) => {
        if (snapshot.status === "off" && !this.closing) this.fail();
      },
      onError: () => this.error("server_error", "Converse reported a conversation error"),
      runtime: runtimeFactory,
      ...(this.lock ? { lock: this.lock } : {}),
      ...(this.options.state ? { state: this.options.state } : {}),
      wrapRuntime: (start, options) => {
        const native = start({
          ...options,
          args: ["run", "--headless"],
          onMessage: (message) => {
            this.onEngineMessage(message);
            options.onMessage(message);
          },
        });
        this.runtime = native;
        return {
          ready: native.ready,
          stop: () => native.stop(),
          send: (message) => {
            native.send(message);
            this.onHostMessage(message);
          },
        };
      },
    });
    await this.bridge.start();
  }

  private emit(type: string, fields: Record<string, unknown> = {}) {
    if (!this.closing)
      this.socket.send(JSON.stringify({ type, event_id: `event_${randomUUID()}`, ...fields }));
  }

  private error(code: string, message: string) {
    this.emit("error", {
      error: {
        type: code === "server_error" ? "server_error" : "invalid_request_error",
        code,
        message,
      },
    });
  }

  private fail() {
    if (this.closing) return;
    if (this.failure) this.error(this.failure.code, this.failure.message);
    else this.error("server_error", "Converse Realtime stopped unexpectedly");
    this.socket.close(1011, "Converse Realtime stopped");
    void this.close().catch(() => {});
  }

  private clearPendingAudio() {
    this.pendingAudio = [];
    this.pendingAudioBytes = 0;
  }

  receive(text: string) {
    if (this.closing) return;
    let event: Record<string, unknown>;
    try {
      event = object(JSON.parse(text));
    } catch {
      this.error("invalid_json", "Expected a JSON event object");
      return;
    }
    switch (event.type) {
      case "session.update":
        if (
          this.options.debug ||
          process.env.DEBUG ||
          process.env.OPENCODE_LOG_LEVEL?.toUpperCase() === "DEBUG"
        )
          console.debug("Converse Realtime session.update", event);
        this.emit("session.updated", { session: this.session });
        break;
      case "input_audio_buffer.append": {
        const value = event.audio;
        if (typeof value !== "string" || value.length > Math.ceil(MAX_FRAME_BYTES / 3) * 4) {
          this.error("invalid_audio", "Expected base64-encoded PCM16 audio");
          return;
        }
        const pcm = Buffer.from(value, "base64");
        const canonical = pcm.toString("base64");
        if (
          (value !== canonical && value !== canonical.replace(/=+$/u, "")) ||
          pcm.length % 2 ||
          pcm.length > MAX_FRAME_BYTES
        ) {
          this.error("invalid_audio", "Expected base64-encoded PCM16 audio");
          return;
        }
        if (!pcm.length) return;
        if (this.audioConnected) this.audio?.sendPcm(pcm);
        else {
          // Account for the frame header too, so tiny appends cannot grow an
          // unbounded queue while the models load and the pipe connects.
          const frameBytes = AUDIO_FRAME_HEADER_BYTES + pcm.length;
          if (this.pendingAudioBytes + frameBytes > MAX_PENDING_AUDIO_BYTES) {
            this.error("input_audio_buffer_full", "Converse audio is still starting");
            return;
          }
          this.pendingAudioBytes += frameBytes;
          this.pendingAudio.push(pcm);
        }
        this.inputSamples += pcm.length / 2;
        break;
      }
      case "input_audio_buffer.clear":
        this.clearPendingAudio();
        this.audio?.clearInput();
        this.emit("input_audio_buffer.cleared");
        break;
      case "response.cancel":
        if (!this.response) return;
        if (event.response_id !== undefined && event.response_id !== this.response.id) {
          this.error("response_cancel_not_active", "No active response has that ID");
          return;
        }
        this.awaitingFlush = true;
        this.activeGeneration++;
        this.endResponse("cancelled");
        // Muting immediately flushes native output and lets Rust emit its normal
        // interrupt for the bridge's active turn; resume capture afterwards.
        this.runtime?.send({ type: "mute", on: true });
        this.runtime?.send({ type: "mute", on: false });
        break;
    }
  }

  private startSpeech() {
    if (this.heardAt === undefined) return;
    const start = this.heardAt;
    this.heardAt = undefined;
    this.hearing = true;
    this.inputItem = `item_${randomUUID()}`;
    this.emit("input_audio_buffer.speech_started", {
      item_id: this.inputItem,
      audio_start_ms: Math.floor(start / 24),
    });
    if (this.response?.generation !== undefined)
      this.activeGeneration = this.response.generation + 1n;
    this.endResponse("cancelled");
  }

  private stopSpeech() {
    if (!this.hearing) return;
    this.hearing = false;
    this.emit("input_audio_buffer.speech_stopped", {
      item_id: this.inputItem,
      audio_end_ms: Math.floor(this.inputSamples / 24),
    });
  }

  private onEngineMessage(message: EngineMessage) {
    if (this.closing) return;
    if (message.type === "status") {
      if (message.state === "hearing" && !this.hearing) {
        // Clients drop the reply on speech_started, but it may only be held for an "mhm".
        this.heardAt ??= this.inputSamples;
        if (!this.response) this.startSpeech();
      } else if (message.state !== "hearing") {
        this.heardAt = undefined;
        this.stopSpeech();
      }
    } else if (message.type === "interrupt") {
      this.startSpeech();
    } else if (message.type === "command") {
      this.startSpeech();
      this.stopSpeech();
      if (message.command === "hang_up") {
        this.socket.close(1000, "Conversation ended");
        void this.close().catch(() => {});
      }
    } else if (message.type === "prompt" && !message.from) {
      this.startSpeech();
      this.stopSpeech();
      const speaker =
        this.participants.find((participant) => participant.id === message.speaker)?.name ??
        message.speaker;
      this.emit("conversation.item.input_audio_transcription.completed", {
        item_id: this.inputItem ?? `item_${randomUUID()}`,
        content_index: 0,
        transcript: message.addressed ? `${speaker}, ${message.text}` : message.text,
      });
      this.inputItem = undefined;
    }
  }

  private responseFields(response: Response) {
    return {
      response_id: response.id,
      item_id: response.itemID,
      output_index: 0,
      content_index: 0,
    };
  }

  private openResponse() {
    if (this.response) return this.response;
    const response: Response = {
      id: `resp_${randomUUID()}`,
      itemID: `item_${randomUUID()}`,
      transcripts: new Map(),
    };
    this.response = response;
    this.emit("response.created", {
      response: { id: response.id, object: "realtime.response", status: "in_progress", output: [] },
    });
    return response;
  }

  private endResponse(status: "completed" | "cancelled") {
    const response = this.response;
    if (!response) return;
    this.response = undefined;
    this.emit("response.audio.done", this.responseFields(response));
    this.emit("response.done", {
      response: { id: response.id, object: "realtime.response", status, output: [] },
    });
  }

  private onHostMessage(message: HostMessage) {
    if (this.closing || this.awaitingFlush || this.hearing) return;
    if (
      message.type !== "reply_delta" &&
      message.type !== "reply_end" &&
      message.type !== "announcement"
    )
      return;
    if (!message.text) return;
    const response = this.openResponse();
    const sent = response.transcripts.get(message.reply) ?? 0;
    const delta = message.type === "reply_end" ? message.text.slice(sent) : message.text;
    if (message.type === "reply_delta") {
      response.transcripts.set(message.reply, sent + delta.length);
      if (response.transcripts.size > 256)
        response.transcripts.delete(response.transcripts.keys().next().value!);
    } else response.transcripts.delete(message.reply);
    if (delta)
      this.emit("response.audio_transcript.delta", { ...this.responseFields(response), delta });
  }

  private onPcm(generation: bigint, pcm: Buffer) {
    if (this.closing || this.awaitingFlush || this.hearing || generation < this.activeGeneration)
      return;
    if (this.response?.generation !== undefined && generation > this.response.generation)
      this.endResponse("cancelled");
    this.activeGeneration = generation;
    const response = this.openResponse();
    response.generation = generation;
    this.emit("response.audio.delta", {
      ...this.responseFields(response),
      delta: pcm.toString("base64"),
    });
  }

  private onFlush(generation: bigint) {
    if (generation < this.activeGeneration) return;
    this.awaitingFlush = false;
    this.activeGeneration = generation;
    // Rust also flushes before starting an idle announcement. Its text can
    // reach us before the TCP flush; only cancel a response that had audio
    // in the generation the flush retired.
    if (this.response?.generation !== undefined && this.response.generation < generation)
      this.endResponse("cancelled");
  }

  private onEnd(generation: bigint) {
    if (generation < this.activeGeneration || this.awaitingFlush) return;
    this.activeGeneration = generation;
    this.endResponse("completed");
  }

  close(): Promise<void> {
    this.closing ??= Promise.resolve().then(async () => {
      this.clearPendingAudio();
      const results = await Promise.allSettled([
        Promise.resolve().then(() => this.bridge?.stop()),
        Promise.resolve().then(() => this.audio?.close()),
      ]);
      await this.startup.catch(() => {});
      this.lock?.release();
      this.lock = undefined;
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    });
    return this.closing;
  }
}
