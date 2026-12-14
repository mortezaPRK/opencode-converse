import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { MAX_FRAME_BYTES } from "../protocol.js";

export const AUDIO_FRAME_HEADER_BYTES = 13;
const PCM_IN = 0x01;
const CLEAR_IN = 0x02;
const PCM_OUT = 0x11;
const FLUSH_OUT = 0x12;
const END_OUT = 0x13;

export interface AudioPipeCallbacks {
  onPcm(generation: bigint, pcm: Buffer): void;
  onFlush(generation: bigint): void;
  onEnd(generation: bigint): void;
  onError?(error: Error): void;
}

export interface AudioPipeServer {
  port: number;
  token: string;
  connected: Promise<void>;
  sendPcm(pcm: Buffer): void;
  clearInput(): void;
  close(): Promise<void>;
}

export async function createAudioPipeServer(
  callbacks: AudioPipeCallbacks,
): Promise<AudioPipeServer> {
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(token);
  const candidates = new Set<Socket>();
  let audio: Socket | undefined;
  let closing = false;
  let resolveConnected!: () => void;
  let rejectConnected!: (error: Error) => void;
  const connected = new Promise<void>((resolve, reject) => {
    resolveConnected = resolve;
    rejectConnected = reject;
  });
  void connected.catch(() => {});

  const server = createServer((socket) => {
    if (closing || audio || candidates.size >= 4) {
      socket.destroy();
      return;
    }
    candidates.add(socket);
    socket.setNoDelay(true);
    socket.setTimeout(5000, () => socket.destroy());
    let error: Error | undefined;
    socket.on("error", (failure) => {
      error = failure;
    });
    socket.on("close", () => {
      candidates.delete(socket);
      if (audio === socket && !closing)
        callbacks.onError?.(error ?? new Error("Converse audio pipe closed"));
    });

    const hello = Buffer.alloc(expected.length);
    let helloBytes = 0;
    const header = Buffer.alloc(AUDIO_FRAME_HEADER_BYTES);
    let headerBytes = 0;
    let payload = Buffer.alloc(0);
    let payloadBytes = 0;
    socket.on("data", (chunk: Buffer) => {
      if (socket.destroyed) return;
      let offset = 0;
      if (audio !== socket) {
        offset = chunk.copy(hello, helloBytes);
        helloBytes += offset;
        if (helloBytes < hello.length) return;
        if (!timingSafeEqual(hello, expected)) return void socket.destroy();
        audio = socket;
        socket.setTimeout(0);
        candidates.delete(socket);
        for (const candidate of candidates) candidate.destroy();
        server.close();
        resolveConnected();
      }
      while (offset < chunk.length && !socket.destroyed) {
        if (headerBytes < AUDIO_FRAME_HEADER_BYTES) {
          const copied = chunk.copy(header, headerBytes, offset);
          headerBytes += copied;
          offset += copied;
          if (headerBytes < AUDIO_FRAME_HEADER_BYTES) return;
          const size = header.readUInt32LE(9);
          const type = header[0];
          const valid =
            type === PCM_OUT
              ? size <= MAX_FRAME_BYTES && size % 2 === 0
              : (type === FLUSH_OUT || type === END_OUT) && size === 0;
          if (!valid) return void socket.destroy(new Error("Invalid Converse audio pipe frame"));
          payload = Buffer.allocUnsafe(size);
          payloadBytes = 0;
        }
        const copied = payload.length ? chunk.copy(payload, payloadBytes, offset) : 0;
        payloadBytes += copied;
        offset += copied;
        if (payloadBytes < payload.length) return;
        headerBytes = 0;
        const generation = header.readBigUInt64LE(1);
        if (header[0] === PCM_OUT) callbacks.onPcm(generation, payload);
        else if (header[0] === FLUSH_OUT) callbacks.onFlush(generation);
        else callbacks.onEnd(generation);
      }
    });
  });
  const closed = new Promise<void>((resolve) => server.once("close", resolve));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      server.on("error", (error) => callbacks.onError?.(error));
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Converse audio pipe did not bind");

  function write(type: number, pcm?: Buffer) {
    if (!audio?.writable || closing) return;
    const length = pcm?.length ?? 0;
    if (length > MAX_FRAME_BYTES || length % 2 !== 0) throw new Error("Invalid PCM16 frame size");
    // Keep at most a bounded write queue if the local engine falls behind.
    if (audio.writableLength + AUDIO_FRAME_HEADER_BYTES + length > MAX_FRAME_BYTES * 2) {
      audio.destroy(new Error("Converse audio input queue exceeds limit"));
      return;
    }
    const frame = Buffer.alloc(AUDIO_FRAME_HEADER_BYTES + length);
    frame[0] = type;
    frame.writeUInt32LE(length, 9);
    pcm?.copy(frame, AUDIO_FRAME_HEADER_BYTES);
    audio.write(frame);
  }
  return {
    port: address.port,
    token,
    connected,
    sendPcm: (pcm) => write(PCM_IN, pcm),
    clearInput: () => write(CLEAR_IN),
    close() {
      if (!closing) {
        closing = true;
        rejectConnected(new Error("Converse audio pipe closed before handshake"));
        for (const candidate of candidates) candidate.destroy();
        audio?.destroy();
        if (server.listening) server.close();
      }
      return closed;
    },
  };
}
