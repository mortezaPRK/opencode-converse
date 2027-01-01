# OpenCode Converse

Local, offline voice mode for OpenCode — talk to your coding agent, hear it
reply, no cloud, no API keys. Talk to a dedicated supervisor, delegate work to
sessions, and hear progress while keeping speech processing on your machine.

> **Unofficial project.** This is an independent, community-built plugin and is
> not affiliated with, endorsed by, or maintained by the OpenCode team
> (anomalyco) or opencode.ai.

Tested with OpenCode terminal and Desktop on macOS (Apple silicon). Engines for
Linux x64 and Windows x64 are published with each release but untested on real
devices. Targets OpenCode **2.6.7**.

## Install

Add the package to your global `opencode.jsonc` (`supervisorModel` and
`workerModel` are required; see [configuration](docs/configuration.md)):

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

On first start, the plugin downloads and SHA-256-verifies this version's Rust
engine from GitHub Releases (`darwin-arm64`, `linux-x64`, `win32-x64`) and the
pinned English speech models (~210 MB: Moonshine v2 Small Streaming ASR,
Gradium Phonon 31M TTS, Silero VAD, Smart Turn) into its fixed app state folder.
Models are reused across engine upgrades.

- **Linux:** glibc 2.39+ (Ubuntu 24.04, Debian 13, Fedora 40+) and ALSA (`libasound2`).
- **Windows:** Microsoft Visual C++ x64 Redistributable.
- **OpenCode Desktop:** same package (no separate install; loads `./gui-experimental`).
  Restart Desktop, **Enable** the plugin when prompted (and after upgrades), and
  ensure Node.js 22+ is on your `PATH`. See [Desktop](docs/desktop.md).
- **PR prereleases:** install `@mortz.prk/opencode-converse@<version>`; see
  [CONTRIBUTING](CONTRIBUTING.md).

## Use

Open a workspace or session, then run `/converse-start` (terminal) or
**Converse: start conversation** (command palette).

| Terminal slash     | Desktop command palette                  | Action                                             |
| ------------------ | ---------------------------------------- | -------------------------------------------------- |
| `/converse-start`  | `Converse: start conversation`           | Start on the selected server and workspace         |
| `/converse-stop`   | `Converse: stop conversation`            | Stop and release the local runtime                 |
| `/converse-mute`   | `Converse: mute/unmute microphone`       | Toggle microphone capture                          |
| —                  | `Converse: pause/resume spoken output`   | Hold or resume spoken output without stopping work |
| `/converse-attach` | `Converse: talk to this session`         | Follow the active session (starts if idle)         |
| `/converse-detach` | `Converse: stop talking to this session` | Stop following the active session                  |
| `/converse-open`   | `Converse: open supervisor session`      | Open the supervisor session                        |
| `/converse-status` | —                                        | Show current status toast                          |
| —                  | `Converse: show voice window`            | Reopen the floating voice window                   |

- **UI:** Desktop shows a titlebar pill and a floating voice window with live
  transcript (latest 50 entries) and mute/pause/stop controls; closing the
  window only hides it. The terminal shows an inline footer status and a sidebar
  status card while active.
- **Interrupting & voice commands:** Speak over a reply to cut it off (Desktop
  marks it "Interrupted" with an estimate of what was heard). Listening sounds
  like "mhm" do not interrupt. Say **"stop"** to silence a reply or **"hang up"**
  to end the conversation.
- **Wake word:** Set `wakeWord` to start in **Standby** — nothing is sent until
  an utterance starts with the wake word (or an agent's name). Saying "stop" or
  staying silent for `wakeTimeoutSeconds` (default 30) returns to standby.
- **Following sessions:** Starting a conversation automatically follows the
  session you are viewing. You can follow up to 16 sessions across any known
  project or worktree on the same server (via `/converse-attach` or by asking
  the supervisor). Attaching never modifies a session's agent, title, or
  metadata. Worker updates wait until the conversation is idle before being
  reported. Questions are announced; permission requests are never announced or
  approved by voice — approve both in OpenCode.
- **One conversation per machine:** Shared across terminal, Desktop, and iOS
  voice sessions. Conversations stay bound to the server and workspace chosen at
  start; stop and start to switch targets.

## OpenCode iOS app

Converse can act as OpenCode's Realtime Voice Provider (`realtimeBridge`
option), letting the official OpenCode iOS app run a voice session on your Mac.
Expose the local bridge over Tailscale (`tailscale serve`) or OpenTunnel, or set
`sharePort: true` to answer on OpenCode's own port. See
[remote voice and the iOS app](docs/configuration.md#remote-voice--opencode-ios-app-realtimebridge).

## Configuration

All options live in plugin config; see [configuration](docs/configuration.md)
and [`docs/options.schema.json`](docs/options.schema.json).

- **Required:** `supervisorModel` and `workerModel` (`"provider/model"`,
  `"provider/model#variant"`, or `{ "providerID", "id", "variant" }`).
- **Named agents (`agents`):** Up to 4 agents, each with its own voice
  (`zoey`, `maeve`, `easton`, `preston`), optional OpenCode agent/model/prompt,
  and its own session. Address by name (`"Ada, …"` or `"…, Grace"`); unnamed
  speech goes to the first agent. With 2+ agents, `agentChat` (`"on"` default)
  allows bounded agent-to-agent handoffs (up to 4 turns / 90s / 2 round trips;
  speaking ends it). Only one agent prompts a followed session at a time; say
  `"Grace, take over the build session"` to reassign it.
- **Runtime tuning:** `asrThreads`, `ttsThreads`, `endpointing`
  (`"responsive"` / `"patient"`), `acknowledgement` (`"auto"` / `"off"`),
  `echoCancellation` (`"on"` / `"off"` — offline-tested only; use headphones or
  `"off"` if speakers self-trigger), `wakeWord`, `wakeTimeoutSeconds`, and
  `debugLog` (`true` writes `<state>/logs/engine-debug.log`, capped at 4 MiB).
- **Fixed paths & security:** Engine and speech models live in the fixed app
  state folder (no path or env overrides). OpenCode credentials are never passed
  to Rust. Audio device preferences stay in host storage.

## Architecture

- **Rust** owns audio capture/playback, VAD, turn-taking, ASR, TTS, echo
  cancellation, speech shaping, addressing, and conversation state (one local
  subprocess per conversation over JSON lines on stdio).
- **TypeScript** connects the Rust engine to OpenCode's authenticated SDK and
  provides the terminal and Desktop adapters.
- Audio and speech models always stay local, even when connected to a remote
  OpenCode server.

## Develop

Requires Node.js 26, Rust, CMake, meson, ninja, a C/C++ compiler, and libclang
(plus ALSA dev headers and `pkg-config` on Linux, or MSVC + Windows SDK on
Windows).

```sh
npm ci
npm run build
npm run engine:build
npm run engine:stage   # installs local engine into <state>/bin/<version>/
```

Point `package` in `opencode.jsonc` at your local checkout path, rebuild, and
run `/reload` to pick up changes. For troubleshooting or offline model setup:

```sh
<state>/bin/<version>/opencode-converse models status
<state>/bin/<version>/opencode-converse models install
<state>/bin/<version>/opencode-converse doctor
```

### Verify

```sh
npm run check
npm test
npm run test:integration
npm run engine:test
npm run engine:fmt
```

See [release gates](docs/release-gates.md) for the hardware and platform
acceptance matrix.

## License

Source is MIT licensed ([LICENSE](LICENSE)). Native libraries and speech models
carry separate terms — see [THIRD_PARTY.md](THIRD_PARTY.md) and
`native/THIRD_PARTY.md`. Speech model weights are not redistributed in the npm
package; they are downloaded from upstream sources under their own licenses. No
exact-artifact license review of the native binaries or models has been
completed.
