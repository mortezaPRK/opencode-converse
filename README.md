# OpenCode Converse

Local, offline voice mode for OpenCode — talk to your coding agent, hear it
reply, no cloud, no API keys. Talk to a dedicated supervisor, delegate work to
sessions, and hear progress while keeping speech processing on your machine.

> **Unofficial project.** This is an independent, community-built plugin and is
> not affiliated with, endorsed by, or maintained by the OpenCode team
> (anomalyco) or opencode.ai.

Tested with the OpenCode terminal and Desktop on macOS with Apple silicon.
Engines for Linux x64 and Windows x64 are built and published with each release
but have not been tested on real devices.

The current SDK target is OpenCode **2.6.7**. OpenCode Desktop loads the plugin's
`./gui-experimental` folder straight from the configured package; see
[Desktop](docs/desktop.md).

## Install

Add the package to your global `opencode.jsonc` (supervisor and worker models are
required; see [configuration](docs/configuration.md)):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "@mortz.prk/opencode-converse",
      "options": {
        "supervisorModel": "provider/supervisor-model",
        "workerModel": "provider/worker-model",
      },
    },
  ],
}
```

On first start the plugin downloads this version's engine from its GitHub release
and verifies it against the pinned size and SHA-256, then downloads and verifies the
pinned speech models (about 210 MB) the same way, with progress shown while the
conversation is starting. Later starts use what is installed. If the automatic
download fails (offline machine, blocked host), the error names the asset and the
reason and prints the manual command; see [Develop](#develop).
A prerelease built from a pull request can be installed as
`@mortz.prk/opencode-converse@<version>`; see [CONTRIBUTING](CONTRIBUTING.md).

Engines are published for macOS on Apple silicon, Linux x64 and Windows x64.
Linux needs glibc 2.39 or newer (Ubuntu 24.04, Debian 13, Fedora 40 or later) and
ALSA (`libasound2`). Windows needs the Microsoft Visual C++ x64 Redistributable.

### OpenCode Desktop

The same package carries Desktop's UI; there is no separate install. Add the package to
`opencode.jsonc` as above, restart OpenCode Desktop, and **Enable** the Converse plugin
when Desktop asks (again after each upgrade). Then run **Converse: start conversation**
from the command palette inside a session. It needs a current OpenCode Desktop (plugin
contract 1.22) and Node.js 22 or newer on your `PATH`. See [Desktop](docs/desktop.md).

## Design

- Rust owns capture, transcription, synthesis, turn-taking, speech shaping, and
  conversation state.
- A small TypeScript plugin connects the Rust process to OpenCode's authenticated
  client and adds terminal/Desktop controls.
- The supervisor and worker sessions run on the selected OpenCode server. Audio
  and speech models stay local, including when that server is remote.
- The voice agent always has its own session (a hidden `converse` supervisor)
  and never owns other sessions. Sessions it creates default to a hidden
  `converse-worker` agent, which is only their creation-time agent; no session
  is ever branded, hidden, retitled, or switched to another agent.
- A conversation can have up to four named voice agents (`agents` option). Each has
  its own voice and its own OpenCode session; you address one by name, and with no
  name the first agent answers. Rust owns addressing, the speaking floor, and the
  per-speaker voice; the plugin only routes each prompt to the addressee's session.
- With two or more agents they can talk to each other (`agentChat`, on by default),
  bounded by the engine: at most 4 agent turns, 90 seconds and 2 round trips per
  thing you say; speaking ends it. Only one agent prompts a followed session, and
  only you can reassign it ("Grace, take over the build session").
- English speech is the initial scope. Permission requests are never announced
  (the supervisor can read pending ones on request), and approvals happen in
  OpenCode's normal interface. Questions from followed sessions are announced; you
  answer them on screen.
- Worker updates never interrupt the assistant. While you are speaking, a turn is
  running, or anything is being spoken, queued or muted/paused, updates from followed
  sessions wait; when the conversation is idle they reach the agent together in one
  message (latest state per session, questions kept, a short "N more" note beyond
  the bound), and the agent reports them. If you speak first, your turn goes first
  and the updates wait for the next quiet moment.
- The microphone starts only on an explicit command. Stopping a conversation
  releases its local runtime. Echo cancellation (`echoCancellation`, on by default)
  lets you talk over the assistant on speakers, but it is verified only offline
  (simulated echo) so far, not on real devices; if the assistant interrupts itself
  or you cannot interrupt it, use headphones or set `echoCancellation: "off"`.

## Develop

Use Node.js 26 and Rust. Native inference builds additionally require CMake, meson,
ninja, a C/C++ compiler, and libclang. Linux builds need ALSA development headers and
`pkg-config`. Windows native builds require MSVC and the Windows SDK.

```sh
npm ci
npm run build
npm run engine:build
```

The engine is built under `native/target/release/` (`.exe` on Windows). Install
your local build into the fixed app state folder (it then replaces the download
for this version):

```sh
npm run engine:build
npm run engine:stage
```

Normal installs download this version's engine on first use from the matching
GitHub release into the fixed app state folder. The download is checked against
the size and SHA-256 pinned in `assets/engines.json` and shows progress while the
conversation starts. There is no engine path or URL option and no environment
override. Speech models are installed automatically after the engine on first
start. The same steps remain available as local commands for troubleshooting or
offline preparation:

```sh
<state>/bin/<version>/opencode-converse models status
<state>/bin/<version>/opencode-converse models install
<state>/bin/<version>/opencode-converse doctor
```

`models status --json` and `models install --json` print bounded JSON lines (the
plugin uses them for progress). Installation removes each downloaded archive from
`<state>/downloads/` once its model is verified and installed, and clears stale
files left there by older versions.

Model URLs, sizes, and SHA-256 digests are recorded in
[`assets/models.json`](assets/models.json). The same file defines the VAD, turn,
ASR, and TTS roles and their runtime paths. ASR is Moonshine v2 Small Streaming
(123M, English, MIT; run on ONNX Runtime). TTS is Gradium Phonon 31M (Apache-2.0
weights; see `THIRD_PARTY.md`). No weights are shipped in the npm package. Review the asset terms before downloading or redistributing them.
Models stay in `<state>/models`, so they are reused when the engine version
changes.

Add the **package root** to your global `opencode.jsonc`. Converse requires
explicit supervisor and worker models:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-converse",
      "options": {
        "supervisorModel": "provider/supervisor-model",
        "workerModel": "provider/worker-model",
      },
    },
  ],
}
```

The full option list, model reference forms, speech-model overrides, and path
rules are documented in [configuration](docs/configuration.md) and
[`options.schema.json`](docs/options.schema.json).

The server, terminal, and Desktop entries are one plugin package. For a remote
connection, configure the plugin on the remote server too. The Rust engine and
speech models always stay in the local app state folder of the machine running
the UI. Desktop loads its UI folder from the configured package; its voice commands
target the server selected when the conversation starts. Rebuild, then use
`/reload` to reload development changes.

## Use

Open the desired workspace/server, then choose **Converse: start conversation**
from the command palette or run `/converse-start`.

| Command             | Action                                                |
| ------------------- | ----------------------------------------------------- |
| `/converse-start`   | Start a conversation on the selected server/workspace |
| `/converse-stop`    | Stop and release the local runtime                    |
| `/converse-mute`    | Mute or unmute microphone capture                     |
| `/converse-pause`   | Pause or resume spoken output                         |
| `/converse-attach`  | Talk to the session you are viewing (starts if idle)  |
| `/converse-detach`  | Stop talking to the session you are viewing           |
| `/converse-open`    | Open the dedicated supervisor session                 |
| `/converse-details` | Show the live transcript, activity, and controls      |

Click the Converse status control, or run `/converse-details`, to open the
host's sidebar panel with the live transcript and pause/resume, mute,
open-session, and stop controls. Narrow screens use the host's drawer. Click
the composer status chip for a compact pop-up with the current activity and
quick pause/resume, mute, transcript, and stop controls. Pausing spoken output
keeps the local runtime, the supervisor, and any in-flight work running; the held
speech continues on resume. Speaking while paused counts as an interruption and
discards the held speech. A listening sound such as "mhm" does not interrupt a reply;
say "stop" to silence it or "hang up" to end the conversation. If you cut a reply
off, the transcript marks it "Interrupted" and shows the part you heard (an estimate; the agent's context is
unchanged). `endpointing` (`responsive` or `patient`) tunes how long the engine
waits in silence before ending your turn; `acknowledgement` (`auto` or `off`)
controls a short neutral spoken cue ("Okay.", "On it.") when the reply is slow to
start; `echoCancellation` (`on` or `off`) removes the assistant's own voice from
the microphone; see [configuration](docs/configuration.md).

The transcript (latest 50 entries) is kept by the voice bridge, not read from the
host's session cache, so it shows your spoken prompts and the supervisor's
completed replies even while you are viewing another session.

Ask the supervisor to delegate a task, inspect a session it follows, steer it, or
interrupt it. Say "start a plan session about X" and it creates a new session with
that visible OpenCode agent (`converse_list_agents`); without one, the hidden
`converse-worker` agent is used. An existing session's agent is never changed.
Starting a conversation follows the session you start it from automatically, with
no second step and without the supervisor saying anything about it. To talk to
another existing session, run `/converse-attach` while viewing it (it starts
the conversation first if none is running), or ask the supervisor to follow one
from `converse_list_sessions`: it attaches as soon as the session is clearly
identified, without asking you to confirm. Following a session never approves a
permission request or any tool; those stay yours, on screen. Sessions in any known
project or worktree on the same server can be attached (announcements name the
project, since questions and permissions are answered in OpenCode there), never
supervisor sessions, archived sessions, or sessions another active conversation,
in any location, already follows. A followed session that moves to another
location must be attached again. The voice agent never
owns a session: attaching only reads it and records it in the plugin's own
storage, sending nothing and changing no metadata, title, or agent. Followed
sessions (attached or created) can be prompted, interrupted, and announced, and
up to 16 can be followed at once. `/converse-detach` (or asking the supervisor)
stops following a session; this leaves the session and any running work
untouched, and stopping the conversation detaches everything. Sessions that
earlier versions marked with `converse:worker` metadata are not treated as
followed. The supervisor reports updates for followed sessions while you are
listening. Questions are announced and, like permission requests (not announced), are answered on screen. If a server connection drops, start a new
conversation explicitly; user prompts are not automatically replayed.
Only one voice conversation can run at a time on a machine, across the terminal,
and Desktop. Starting a second one fails immediately with "Converse is already
running" rather than creating an agent that cannot attach. Each conversation keeps
a short renewable lease on the server; if a client crashes, its follows are
released within about a minute (or at once when the same machine starts again),
and no running session is interrupted.
Long replies are shortened for speech; the full response remains available in
the supervisor session.

## OpenCode iOS app

Converse can also serve as OpenCode's Realtime Voice Provider, so the official
OpenCode iOS app can start a voice session that runs on your Mac. This is opt-in
through the `realtimeBridge` option, exposed over Tailscale (`tailscale serve`) or
OpenTunnel. It shares the one-conversation-per-machine rule: a phone voice session
and a desktop conversation cannot run at the same time. See [remote voice and the iOS app](docs/configuration.md#remote-voice--opencode-ios-app-realtimebridge).

## Configuration

Converse is configured through plugin options. `supervisorModel` and
`workerModel` are required; there is no implicit fallback to the composer
selection or to an OpenCode-provided agent. Each accepts `"provider/model"`,
`"provider/model#variant"`, or the object form
`{ "providerID": "…", "id": "…", "variant": "…" }`.

The engine and speech-model locations are fixed under the app state folder.
There is no engine, data, or model path option and no `CONVERSE_BIN` override.
The plugin downloads this version's pinned engine into `<state>/bin/<version>/` on first use,
and speech models stay in `<state>/models` so they are reused across engine
versions. `asrThreads`, `ttsThreads`, `endpointing`, `acknowledgement`, `echoCancellation`, `agentChat`, `wakeWord`, and `wakeTimeoutSeconds` are the only runtime tuning
options, plus `agents` (see [`docs/configuration.md`](docs/configuration.md#agents)),
for example `"agents": [{ "name": "Ada", "voice": "zoey" }, { "name": "Grace", "voice": "easton" }]`.
Say "Ada, …" or "…, Grace" to address one; unnamed speech goes to the first agent.
`agentChat` (`on` default, or `off`) lets agents hand the floor to each other.

Try it: with the two agents above, say "Ada, ask Grace what she thinks of the plan."
Ada answers "Grace, what do you think of the plan?" in her voice, then Grace replies
in hers; say anything to cut in and the chat stops. To move a followed session, say
"Grace, take over the build session". Set `"agentChat": "off"` if you want every
agent to answer only you.
OpenCode owns provider credentials; they are never passed to the Rust
process. Device preferences stay in host storage.

Each conversation keeps its original server and workspace target. Changing tabs
does not redirect a running conversation. Stop and start to select another target.
Use a consistent workspace path: OpenCode treats symlink and other path spellings
as separate locations. Delegation can reach known saved projects and worktrees
across the selected server, not only the active project. Workers use the hidden
`converse-worker` agent unless you name another visible agent, and keep normal
OpenCode permission rules.

## Verify

```sh
npm run check
npm test
npm run test:integration
npm run engine:test
npm run engine:fmt
```

The dependency-light Rust controller and protocol tests run without models or
audio devices. Those tests do not establish native audio or remote Desktop
support. See [release gates](docs/release-gates.md) for the remaining acceptance
matrix.

## License

Project source is MIT licensed; retained notices are in [LICENSE](LICENSE).
Native libraries and model assets have separate terms. See
[THIRD_PARTY.md](THIRD_PARTY.md). Engine releases ship the notices in
`native/THIRD_PARTY.md`. Speech model files are not redistributed: you download
them from their upstream sources under their own licenses. No exact-artifact
license review of the native binaries or models has been completed.
