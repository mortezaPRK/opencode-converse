import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Model, Plugin, Provider } from "@opencode/plugin";
import {
  REALTIME_MODEL,
  registerRealtimeHandler,
  type RealtimeRegistration,
} from "./realtime/index.js";
import { Converse, RPC_PROTOCOL } from "./rpc.js";
import {
  AGENT,
  Supervisor,
  SUPERVISOR_PROMPT,
  TOOL_DESCRIPTIONS,
  TOOL_SCHEMAS,
  WORKER_AGENT,
  WORKER_PROMPT,
  parseOptions,
  watchWorkers,
  type ToolName,
} from "./supervisor.js";

/** dist/index.js -> package root. */
const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export default Plugin.define({
  id: "converse",
  async setup(ctx) {
    const options = parseOptions(ctx.options);
    const supervisor = new Supervisor(ctx, options);
    const toolIDs = new Set(Object.keys(TOOL_SCHEMAS).map((name) => `converse_${name}`));
    const registrations: { dispose(): Promise<void> }[] = [];
    const controller = new AbortController();
    let realtime: RealtimeRegistration | undefined;
    try {
      registrations.push(
        await ctx.agent.transform((editor) => {
          editor.update(AGENT, (agent) => {
            agent.description = "Live spoken supervisor for OpenCode Converse";
            agent.mode = "primary";
            agent.hidden = true;
            agent.system = SUPERVISOR_PROMPT;
            agent.permissions = [
              { action: "*", resource: "*", effect: "deny" },
              { action: "converse", resource: "*", effect: "allow" },
            ];
          });
          editor.update(WORKER_AGENT, (agent) => {
            agent.description = "Coding worker for OpenCode Converse voice sessions";
            agent.mode = "primary";
            agent.hidden = true;
            agent.system = WORKER_PROMPT;
            agent.permissions = [
              { action: "*", resource: "*", effect: "allow" },
              { action: "converse", resource: "*", effect: "deny" },
              { action: "read", resource: "*.env", effect: "ask" },
              { action: "read", resource: "*.env.*", effect: "ask" },
              { action: "read", resource: "*.env.example", effect: "allow" },
            ];
          });
        }),
      );
      registrations.push(
        await ctx.tool.transform((editor) => {
          editor.namespace({
            name: "converse",
            description: "Converse supervisor's owned coding workers",
          });
          for (const name of Object.keys(TOOL_SCHEMAS) as ToolName[]) {
            editor.add({
              name,
              description: TOOL_DESCRIPTIONS[name],
              input: TOOL_SCHEMAS[name],
              options: { namespace: "converse", codemode: false, permission: "converse" },
              execute: async (input, context) => ({
                content: await supervisor.execute(name, input, context.sessionID, context.signal),
              }),
            });
          }
        }),
      );
      registrations.push(
        await ctx.session.hook("context", async (event) => {
          // A participant's session may run as any OpenCode primary agent, so ownership,
          // not the agent name, decides who gets the supervisor tools and prompt.
          const owned = await supervisor.isSupervisor(event.sessionID).catch(() => false);
          if (!owned) {
            for (const name of Object.keys(event.tools)) {
              if (event.agent === AGENT || name.startsWith("converse_")) delete event.tools[name];
            }
            return;
          }
          if (event.agent === AGENT)
            for (const name of Object.keys(event.tools)) {
              if (!toolIDs.has(name)) delete event.tools[name];
            }
          event.system.push({ type: "text", text: await supervisor.systemPrompt(event.sessionID) });
        }),
      );
      registrations.push(
        await ctx.rpc.register(Converse, {
          hello: async () => ({ protocol: RPC_PROTOCOL, packageRoot: PACKAGE_ROOT }),
          start: async (input) => supervisor.start(input?.participant, input?.client),
          stop: async (input) => supervisor.stop(input.sessionID),
          attach: async (input) =>
            supervisor.attachForUser(input.supervisorID, input.sessionID, input.silent === true),
          renew: async (input) => supervisor.renew(input.supervisorID),
          detach: async (input) => supervisor.detachForUser(input.supervisorID, input.sessionID),
          turn: async (input) => supervisor.setTurnOrigin(input.supervisorID, input.origin),
          idle: async (input) => supervisor.setIdle(input.supervisorID, input.idle),
        }),
      );
      const config = options.realtimeBridge;
      if (config?.enabled) {
        registrations.push(
          await ctx.provider.transform((editor) => {
            const providerID = Provider.ID.make("converse");
            const settings = {
              baseURL: config.publicBaseURL,
              // Upstream's voice picker requires a configured key for ephemeral
              // auth. Minting here is keyless; this marker is not a credential.
              ...(config.auth === "ephemeral" ? { apiKey: "converse-local" } : {}),
            };
            const model = {
              ...Model.Info.default(providerID, Model.ID.make(REALTIME_MODEL)),
              name: "Converse Local Voice",
              capabilities: { tools: false, input: ["audio"], output: ["audio", "text"] },
              type: "realtime",
              realtime: {
                protocol: "openai-realtime",
                transports: ["websocket"],
                auth: config.auth,
              },
              settings,
            } satisfies Model.Info & {
              // realtime metadata was added upstream after the 2.3.0 SDK types.
              realtime: {
                protocol: "openai-realtime";
                transports: ["websocket"];
                auth: typeof config.auth;
              };
            };
            editor.add({
              info: {
                id: providerID,
                name: "OpenCode Converse",
                activation: "enabled",
                package: "@ai-sdk/openai",
              },
              models: [model],
            });
          }),
        );
        realtime = await registerRealtimeHandler({
          ...config,
          ctx,
          supervisor,
          runtime: options.runtime,
          packageRoot: PACKAGE_ROOT,
        });
      }
    } catch (error) {
      await Promise.allSettled(
        registrations.reverse().map((registration) => registration.dispose()),
      );
      throw error;
    }
    const stream = watchWorkers(ctx.event, supervisor, controller.signal);
    return async () => {
      controller.abort();
      try {
        await realtime?.unregister();
      } finally {
        await Promise.allSettled(
          registrations.reverse().map((registration) => registration.dispose()),
        );
        await stream;
      }
    };
  },
});
