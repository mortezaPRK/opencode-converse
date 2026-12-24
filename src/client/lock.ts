import { randomUUID } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { stateDir, type EngineOptions } from "./engine.js";

/** A holder that has not touched its lock this long is gone (a sleeping laptop, a killed host). */
const STALE_MS = 20_000;
const BEAT_MS = 5_000;
const LOCK_FILE = "conversation.lock";
const IDENTITY_FILE = "client-id";
const IDENTITY = /^[A-Za-z0-9-]{8,64}$/;

export const ALREADY_RUNNING =
  "Converse is already running in another window or client. Stop it there before starting a new conversation.";

export interface LockOptions extends Pick<EngineOptions, "env" | "platform" | "home"> {
  /** Called once if another process takes the lock over, for example after this one slept. */
  onLost?: () => void;
  /** Internal test seams. The runtime never sets them. */
  staleMs?: number;
  beatMs?: number;
  pid?: number;
  alive?: (pid: number) => boolean;
}

export interface ConversationLock {
  release(): void;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function read(path: string): { pid: number; token: string } | undefined {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown; token?: unknown };
    if (typeof value.pid === "number" && typeof value.token === "string")
      return { pid: value.pid, token: value.token };
  } catch {
    // Missing or half-written: treated as a lock whose holder is judged by its age alone.
  }
  return undefined;
}

/**
 * One live conversation per user and machine, across every client (Desktop, terminal).
 * The holder keeps the lock file fresh; a crashed or sleeping holder is replaced once its file
 * goes stale or its process is gone. The audio engine's own OS lock stays the hard backstop.
 */
export function acquireConversationLock(options: LockOptions = {}): ConversationLock {
  const staleMs = options.staleMs ?? STALE_MS;
  const alive = options.alive ?? processAlive;
  const path = join(stateDir(options), LOCK_FILE);
  const token = randomUUID();
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(path, JSON.stringify({ pid: options.pid ?? process.pid, token }), {
        flag: "wx",
      });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const holder = read(path);
    let age = Infinity;
    try {
      age = Date.now() - statSync(path).mtimeMs;
    } catch {
      continue; // Released between the two reads: try to take it.
    }
    const gone = holder ? !alive(holder.pid) : false;
    if (!gone && age <= staleMs) throw new Error(ALREADY_RUNNING);
    if (attempt > 3) throw new Error(ALREADY_RUNNING);
    // Two takers can both judge it stale, so the file may by now be the other one's live lock.
    // Only one can move a file away; a moved lock that is not the stale one is put back.
    const moved = `${path}.${token}`;
    try {
      renameSync(path, moved);
    } catch {
      continue;
    }
    const stale = read(moved)?.token === holder?.token;
    if (!stale)
      try {
        linkSync(moved, path);
      } catch {
        // Someone took the lock meanwhile; its previous holder notices on its next beat.
      }
    rmSync(moved, { force: true });
    if (!stale) throw new Error(ALREADY_RUNNING);
  }
  if (read(path)?.token !== token) throw new Error(ALREADY_RUNNING);
  let released = false;
  const beat = setInterval(() => {
    if (read(path)?.token !== token) {
      clearInterval(beat);
      if (!released) options.onLost?.();
      return;
    }
    try {
      const now = new Date();
      utimesSync(path, now, now);
    } catch {
      // A failed touch is retried on the next beat; staleness is judged by the next taker.
    }
  }, options.beatMs ?? BEAT_MS);
  beat.unref?.();
  return {
    release() {
      if (released) return;
      released = true;
      clearInterval(beat);
      // Never remove a lock another process has since taken over.
      if (read(path)?.token === token) rmSync(path, { force: true });
    },
  };
}

/** A stable, anonymous per-user identity for server-side lease reclaim. Never leaves the machine's state. */
export function clientIdentity(options: Pick<EngineOptions, "env" | "platform" | "home"> = {}) {
  const path = join(stateDir(options), IDENTITY_FILE);
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const existing = readFileSync(path, "utf8").trim();
      if (IDENTITY.test(existing)) return existing;
      rmSync(path, { force: true });
    } catch {
      // Not created yet.
    }
    try {
      writeFileSync(path, randomUUID(), { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("Cannot read or create the Converse client identity");
}
