# OpenCode (Rune)

Rune uses a native plugin folder, not the Electron `./gui-experimental` bundle.
Keep the usual Converse entry in `opencode.json(c)` on the OpenCode server you
want to talk to, with `supervisorModel` and `workerModel` configured. The Rune
folder adds the local UI; it does not replace the server plugin.

## Requirements

- **Node.js 22 or newer on your `PATH`.** The voice helper is one bundled file that
  Rune starts with `node`. If Node is missing, Converse says so instead of failing
  silently.
- Rune's plugin contract 1.15 or newer.

## Install

Installing is automatic. The first time the Converse server plugin loads on a machine
that already has an OpenCode (Rune) profile, it copies the matching Rune plugin into
that profile. After an upgrade it replaces the folder with the new version's files.
Rune never loads a plugin it was not given permission for, so:

1. Restart Rune.
2. Choose **Enable** on its _Enable plugin "Converse"?_ prompt. Rune asks again after
   every upgrade, because it remembers the exact files you approved.
3. Open a session, or a new session in a folder, and run **Converse: start conversation** from
   the command palette. Voice starts in the folder you are viewing, so it cannot start from
   Home, which has none.

Starting voice is always explicit; installing never opens the microphone.

### Install or repair by hand

If the automatic copy did not happen (the server runs on another machine, or Rune was
installed after the plugin first loaded), or something looks wrong, run:

```sh
npx @mortz.prk/opencode-converse rune install
```

This always replaces the folder with a clean copy of the version you ran it from, so a
damaged or half-edited folder cannot linger. It installs into every Rune profile on the
machine (`rune-opencode`, `rune-opencode.stable`, `rune-opencode.beta`). To target one
folder, pass it explicitly:

```sh
npx @mortz.prk/opencode-converse rune install --profile "$HOME/Library/Application Support/rune-opencode"
```

Restart Rune afterwards. To uninstall, quit Rune and remove only
`<profile>/plugins/converse`. Leave the server plugin configured if you also use Converse
in Electron Desktop or the terminal.

Where Rune keeps its profile:

| Platform | Folder                                           |
| -------- | ------------------------------------------------ |
| macOS    | `~/Library/Application Support/rune-opencode`    |
| Windows  | `%APPDATA%\rune-opencode`                        |
| Linux    | `${XDG_DATA_HOME:-~/.local/share}/rune-opencode` |

## What the plugin folder contains

```text
plugins/converse/
  plugin.toml           manifest, stamped with the package version
  app.js  init.js       the Rune app and window halves
  locate.js             finds the folder at run time and checks it before launching
  bridge-host.mjs       the voice helper, bundled (no node_modules needed)
  install.json          the version and a SHA-256 of every file above
  assets/engines.json   the pinned engine manifest the helper verifies downloads against
  LICENSE  THIRD_PARTY.md  bridge-licenses.md  native/THIRD_PARTY.md
```

Nothing in the folder is specific to your machine: no absolute paths are written at
install time. At start-up the plugin derives its own folder from Rune's per-plugin data
folder and runs `node` on the helper there. Before it runs anything it checks every file
against `install.json`; a changed or incomplete folder is refused with a message telling
you to run `opencode-converse rune install`.

The speech engine and models are still downloaded once into Converse's fixed state
folder, as in the other clients, and verified against `assets/engines.json`.

## Use

- **Start.** `Converse: start conversation` works from a session or from a new-session
  page. It follows the session you started it from automatically (a new-session page has
  none yet), and opens the floating voice window. Asking Converse to talk to
  another session starts voice first if it is not running, with no separate step.
- **The voice window.** A small always-on-top window shows the state, mute, pause,
  stop and the live transcript, so you can keep it beside whatever you are working
  on. Closing it only hides it; **Stop** ends the conversation. Reopen it from the
  titlebar pill or `Converse: show voice window`.
- **One conversation at a time.** Only one voice conversation can run per machine,
  across Rune, Desktop and the terminal. A second start says so up front instead of
  creating an agent that cannot attach. A conversation that crashed is recovered the
  next time you start, and its follows are released without touching the sessions.
- **Permissions.** Following a session never approves anything. Permission requests
  are still answered by you in OpenCode.

## Develop

To load an isolated development copy rather than installing into your profile, build,
install into a scratch profile, and point Rune's `--plugin-dir` at it:

```sh
npm ci && npm run build
scratch="$(mktemp -d)"
node dist/cli.js rune install --profile "$scratch/profile"
RUNE_DIRS_ROOT="$scratch/root" \
  '/Applications/OpenCode (Rune).app/Contents/MacOS/opencode-desktop' \
  --plugin-dir "$scratch/profile/plugins" --plugin-index
```

`--plugin-index` lists what the plugin contributed: the commands `converse.start`,
`converse.stop`, `converse.pause`, `converse.mute`, `converse.attach`,
`converse.detach`, `converse.open` and `converse.window`.

The adapter targets Rune plugin contract 1.15. Real microphone and speaker behavior,
remote servers, and platforms other than macOS still need Rune-specific acceptance
tests; see the [release gates](release-gates.md).
