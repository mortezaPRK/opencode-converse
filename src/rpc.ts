import { Rpc } from "@opencode/plugin/rpc";
import {
  keys,
  nonempty,
  object,
  parseModelRef,
  parseRuntimeConfig,
  type ModelRef,
  type RuntimeConfig,
} from "./config.js";

export { keys, nonempty, object, parseModelRef };
export type { ModelRef, RuntimeConfig };

export const WORKER_UPDATE_MARKER = "converse.worker-update";
/**
 * A supervisor session is live while its client keeps renewing its lease. Clients renew every
 * `RENEW_MS`, so a crashed one stops blocking the sessions it followed within `LEASE_MS`.
 */
export const LEASE_MS = 60_000;
export const RENEW_MS = 15_000;
/** Version of the plugin RPC contract; a client and server plugin must agree on it. */
export const RPC_PROTOCOL = 5 as const;

/**
 * `participant` picks a roster entry. `client` is the caller's stable per-user identity, which
 * lets a restart reclaim the leases of its own crashed predecessor at once.
 */
export interface StartInput {
  participant?: string;
  client?: string;
}

export function clientID(value: unknown): string {
  const id = nonempty(value);
  if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) throw new Error("Invalid client identity");
  return id;
}

/** Small Standard Schema validators keep the public RPC typed without runtime SDK imports. */
function schema<T>(parse: (value: unknown) => T): {
  "~standard": {
    version: 1;
    vendor: string;
    types?: { input: T; output: T };
    validate(value: unknown): { value: T } | { issues: { message: string }[] };
  };
} {
  return {
    "~standard": {
      version: 1,
      vendor: "converse",
      validate(value: unknown) {
        try {
          return { value: parse(value) };
        } catch (error) {
          return {
            issues: [{ message: error instanceof Error ? error.message : "Invalid input" }],
          };
        }
      },
    },
  };
}

export const Converse = Rpc.define({
  id: "converse",
  events: {},
  methods: {
    hello: {
      input: schema<void>((value) => {
        if (value !== undefined && value !== null) throw new Error("hello takes no input");
      }),
      output: schema<{ protocol: 5; packageRoot?: string }>((value) => {
        const input = object(value);
        keys(input, ["protocol", "packageRoot"]);
        if (input.protocol !== 5) throw new Error("Unsupported Converse protocol");
        return {
          protocol: 5,
          ...(input.packageRoot === undefined ? {} : { packageRoot: nonempty(input.packageRoot) }),
        };
      }),
    },
    start: {
      input: schema<StartInput | undefined>((value) => {
        if (value === undefined || value === null) return undefined;
        const input = object(value);
        keys(input, ["participant", "client"]);
        const out: StartInput = {};
        if (input.participant !== undefined) out.participant = nonempty(input.participant);
        if (input.client !== undefined) out.client = clientID(input.client);
        return Object.keys(out).length ? out : undefined;
      }),
      output: schema<{ sessionID: string; runtime?: RuntimeConfig }>((value) => {
        const input = object(value);
        keys(input, ["sessionID", "runtime"]);
        return {
          sessionID: nonempty(input.sessionID),
          ...(input.runtime === undefined ? {} : { runtime: parseRuntimeConfig(input.runtime) }),
        };
      }),
    },
    stop: {
      output: schema<void>((value) => {
        if (value !== undefined && value !== null) throw new Error("stop returns no value");
      }),
      input: schema<{ sessionID: string }>((value) => {
        const input = object(value);
        keys(input, ["sessionID"]);
        return { sessionID: nonempty(input.sessionID) };
      }),
    },
    attach: {
      output: schema<void>((value) => {
        if (value !== undefined && value !== null) throw new Error("attach returns no value");
      }),
      input: schema<{ supervisorID: string; sessionID: string; silent?: boolean }>((value) => {
        const input = object(value);
        keys(input, ["supervisorID", "sessionID", "silent"]);
        if (input.silent !== undefined && typeof input.silent !== "boolean")
          throw new Error("silent must be boolean");
        return {
          supervisorID: nonempty(input.supervisorID),
          sessionID: nonempty(input.sessionID),
          ...(input.silent === undefined ? {} : { silent: input.silent }),
        };
      }),
    },
    renew: {
      output: schema<void>((value) => {
        if (value !== undefined && value !== null) throw new Error("renew returns no value");
      }),
      input: schema<{ supervisorID: string }>((value) => {
        const input = object(value);
        keys(input, ["supervisorID"]);
        return { supervisorID: nonempty(input.supervisorID) };
      }),
    },
    turn: {
      output: schema<void>((value) => {
        if (value !== undefined && value !== null) throw new Error("turn returns no value");
      }),
      input: schema<{ supervisorID: string; origin: "user" | "agent" | "none" }>((value) => {
        const input = object(value);
        keys(input, ["supervisorID", "origin"]);
        if (input.origin !== "user" && input.origin !== "agent" && input.origin !== "none")
          throw new Error('origin must be "user", "agent" or "none"');
        return { supervisorID: nonempty(input.supervisorID), origin: input.origin };
      }),
    },
    idle: {
      output: schema<void>((value) => {
        if (value !== undefined && value !== null) throw new Error("idle returns no value");
      }),
      input: schema<{ supervisorID: string; idle: boolean }>((value) => {
        const input = object(value);
        keys(input, ["supervisorID", "idle"]);
        if (typeof input.idle !== "boolean") throw new Error("idle must be boolean");
        return { supervisorID: nonempty(input.supervisorID), idle: input.idle };
      }),
    },
    detach: {
      output: schema<void>((value) => {
        if (value !== undefined && value !== null) throw new Error("detach returns no value");
      }),
      input: schema<{ supervisorID: string; sessionID: string }>((value) => {
        const input = object(value);
        keys(input, ["supervisorID", "sessionID"]);
        return {
          supervisorID: nonempty(input.supervisorID),
          sessionID: nonempty(input.sessionID),
        };
      }),
    },
  },
});
