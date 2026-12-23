# OpenCode Desktop

OpenCode Desktop (2.6.x, plugin contract 1.22) loads Converse's UI directly from the
package: `./gui-experimental` points at `gui/plugin.toml`. There is no separate GUI
install step and no file is copied into any profile.

## Install

1. Add the package to `opencode.jsonc` as usual, with `supervisorModel` and
   `workerModel` configured (see [configuration](configuration.md)):

   ```jsonc
   { "plugins": ["@mortz.prk/opencode-converse"] }
   ```

2. Desktop asks you to **Enable** the plugin the first time, and again after each
   upgrade, because approval is tied to a hash of the plugin's files. It lists the
   capabilities requested: `process` (start the local voice helper), `server-write`
   (send prompts and use the plugin RPC on the selected server) and `windows` (the
   floating voice window).
3. Open a session (or a new session in a folder) and run **Converse: start
   conversation**. Voice starts in the folder you are viewing, so not from Home.

Requirement: **Node.js 22 or newer on your `PATH`**. If it is missing Converse says so.
Starting voice is always explicit; installing never opens the microphone.

## How it runs

Desktop gives a plugin no path to its own folder, so the plugin folder carries the voice
helper as text (`gui/helper.js`). On start, the app half writes it to the plugin's data
folder as `bridge-host-<hash>.mjs` when it is missing or different, removes older
helpers, and runs `node` on it. The launcher hashes the file again on every start and
refuses a mismatch (exit code 3). The helper bundles the pinned engine manifest, so the
hash covers it.

The helper, engine and speech models are always local, including when the selected
server is remote. The helper receives no server credentials: Desktop relays a narrow set
of authenticated requests and events for the server and folder selected at start. The
engine and models are downloaded once into Converse's fixed state folder and verified
against `assets/engines.json`.

```text
gui/
  plugin.toml     manifest; version is stamped from package.json by the build
  app.js init.js  the app half (process, relay) and the window half (commands, pill, window)
  materialize.js  writes and verifies the helper, builds the launch command
  helper.js       generated: the bundled helper, its SHA-256 and a hash-bearing name
```

## Use

- **Start.** `Converse: start conversation` works from a session or a new-session page,
  follows the session you started from, and opens the floating voice window.
- **The voice window.** Shows state, mute, pause, stop and the live transcript. Closing it
  only hides it; **Stop** ends the conversation. Reopen it from the titlebar pill or
  `Converse: show voice window`.
- **One conversation at a time** per machine, across Desktop and the terminal. A crashed
  conversation is recovered on the next start without touching sessions.
- **Permissions.** Following a session never approves anything; you answer in OpenCode.

## Develop

```sh
npm ci && npm run build
opencode-desktop --plugin-dir "$PWD/gui" --plugin-index
```

`--plugin-index` lists the contributed commands (`converse.start`, `converse.stop`,
`converse.pause`, `converse.mute`, `converse.attach`, `converse.detach`,
`converse.open`, `converse.window`). Real microphone and speaker behavior, remote
servers and non-macOS platforms need Desktop acceptance tests; see the
[release gates](release-gates.md).
