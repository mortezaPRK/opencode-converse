import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { OpenCode } from "@opencode/client";
import { createBridge, isStoppedError, type Snapshot, type Target } from "../client/bridge.js";
import { localSettings } from "../client/runtime.js";
import { createDesktopTransport } from "./transport.js";

/** Set only when the build bundles the helper: the pinned engine manifest and engine notices. */
declare const __CONVERSE_ASSETS__: { engines: string; notices: string } | undefined;

let bundledRoot: string | undefined;

/**
 * Where the pinned engine manifest and notices are. The bundled helper carries its own copies,
 * so the hash its launcher verifies covers them; they are written to a private temporary folder
 * for this run. Otherwise they sit two levels above the compiled file in a checkout or package.
 */
function packageRoot(): string {
  if (typeof __CONVERSE_ASSETS__ === "undefined")
    return join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  if (!bundledRoot) {
    const root = mkdtempSync(join(tmpdir(), "converse-helper-"));
    mkdirSync(join(root, "assets"));
    mkdirSync(join(root, "native"));
    writeFileSync(join(root, "assets", "engines.json"), __CONVERSE_ASSETS__.engines);
    writeFileSync(join(root, "native", "THIRD_PARTY.md"), __CONVERSE_ASSETS__.notices);
    process.once("exit", () => rmSync(root, { recursive: true, force: true }));
    bundledRoot = root;
  }
  return bundledRoot;
}

/** One local bridge per helper. Desktop owns the authenticated transport; this helper has no server endpoint or credentials. */
export function runDesktopBridge(input: NodeJS.ReadableStream, output: NodeJS.WritableStream) {
  const send = (message: object) => output.write(`${JSON.stringify(message)}\n`);
  const transport = createDesktopTransport(send);
  let bridge: ReturnType<typeof createBridge> | undefined;
  let done = false;
  let starting: Promise<void> | undefined;
  let finishing: Promise<string | undefined> | undefined;
  let resolve!: () => void;
  const stopped = new Promise<void>((done) => (resolve = done));
  const finish = () => {
    if (finishing) return finishing;
    done = true;
    finishing = (async () => {
      try {
        await bridge?.stop();
        // A supervisor allocation may already be in flight. Keep the transport
        // available until its late response has been cleaned up by the bridge.
        await starting?.catch(() => {});
      } catch (error) {
        return (error instanceof Error ? error.message : String(error)).slice(0, 2000);
      } finally {
        transport.close();
        input.pause();
        resolve();
      }
    })();
    return finishing;
  };
  const failure = (error: unknown) => {
    if (!isStoppedError(error))
      send({
        type: "error",
        message: (error instanceof Error ? error.message : String(error)).slice(0, 2000),
      });
  };
  const snapshot = (value: Snapshot) => {
    send({ type: "snapshot", value });
    if (value.status === "off" && !done) queueMicrotask(() => void finish().catch(failure));
  };
  const dispatch = async (message: Record<string, unknown>) => {
    if (transport.receive(message)) return;
    if (done) return;
    if (message.type === "start" && !bridge) {
      if (
        typeof message.serverID !== "string" ||
        !message.serverID ||
        typeof message.directory !== "string" ||
        !message.directory.trim()
      )
        throw new Error("Desktop did not supply a server and location");
      const target: Target = {
        serverID: message.serverID,
        directory: message.directory,
        ...(typeof message.sessionID === "string" && message.sessionID
          ? { sessionID: message.sessionID }
          : {}),
      };
      bridge = createBridge({
        client: OpenCode.make({ baseUrl: "http://desktop.invalid", fetch: transport.fetch }),
        packageRoot: packageRoot(),
        target,
        settings: localSettings(message.settings),
        onChange: snapshot,
        onError: failure,
      });
      starting = bridge.start();
      try {
        await starting;
        send({
          type: "result",
          id: message.id,
          ...(done ? { error: "Converse start cancelled" } : {}),
        });
      } catch (error) {
        send({
          type: "result",
          id: message.id,
          error: isStoppedError(error) ? "Converse start cancelled" : String(error).slice(0, 2000),
        });
        await finish();
      }
      return;
    }
    if (message.type === "stop") {
      const outcome = await finish();
      send({ type: "result", id: message.id, ...(outcome ? { error: outcome } : {}) });
      return;
    }
    if (!bridge) throw new Error("Converse is not running");
    if (message.type === "mute") bridge.mute();
    else if (message.type === "pause") bridge.pause(message.paused === true);
    else if (message.type === "attach" && typeof message.sessionID === "string")
      await bridge.attach(message.sessionID);
    else if (message.type === "detach" && typeof message.sessionID === "string")
      await bridge.detach(message.sessionID);
    else throw new Error("Unknown Converse Desktop command");
    send({ type: "result", id: message.id });
  };
  // Bound the partial input, including when the peer never terminates a line.
  let pending = "";
  input.setEncoding("utf8");
  input.on("data", (chunk: string) => {
    const lines = chunk.split("\n");
    for (const [index, line] of lines.entries()) {
      pending += line;
      if (pending.length > 2_097_152) {
        pending = "";
        transport.close();
        void finish().catch(failure);
        return;
      }
      if (index === lines.length - 1) break;
      try {
        const message: unknown = JSON.parse(pending);
        if (!message || typeof message !== "object" || Array.isArray(message))
          throw new Error("Invalid Desktop host frame");
        const frame = message as Record<string, unknown>;
        void dispatch(frame).catch((error: unknown) => {
          send({ type: "result", id: frame.id, error: String(error).slice(0, 2000) });
        });
      } catch {
        transport.close();
        void finish().catch(failure);
        return;
      } finally {
        pending = "";
      }
    }
  });
  const lost = () => {
    transport.close();
    void finish().catch(failure);
  };
  input.once("end", lost);
  input.once("error", lost);
  send({ type: "ready" });
  return stopped;
}

/** Run the helper on this process's stdio until it stops. */
export async function main() {
  const stopped = runDesktopBridge(process.stdin, process.stdout);
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => process.stdin.emit("end"));
  }
  await stopped;
  if (process.stdout.writableNeedDrain) await once(process.stdout, "drain");
}

// The launcher verifies the helper and then imports it, calling `main` itself.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
