// Finds this plugin's own folder at run time and starts its helper from there.
//
// The host gives a plugin no API for its folder, and Rune Bots measured that the official app
// provides neither `__dirname` nor `module.filename`. So the folder is derived from the host's
// per-plugin data folder (`<profile>/plugin-data/<id>`), whose profile also holds
// `plugins/<id>`; a development run through `--plugin-dir` names its folder on the command line.
// Nothing here is generated per machine: the same files work wherever Rune put them.

const HELPER = "bridge-host.mjs";
const PLUGIN_ID = "converse";
/** The oldest Node.js the bundled helper is built for. */
const NODE_MAJOR = 22;

function parentOf(path) {
  const text = String(path);
  const cut = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
  return cut > 0 ? text.slice(0, cut) : null;
}

function join(base, ...names) {
  const separator = String(base).includes("\\") ? "\\" : "/";
  return [String(base).replace(/[\\/]+$/, ""), ...names].join(separator);
}

/** Candidate plugin folders, most specific first. Pure, so it can be tested without a host. */
function candidates(input) {
  const out = [];
  const add = (value) => {
    if (typeof value === "string" && value !== "" && !out.includes(value)) out.push(value);
  };
  add(input.dirname);
  if (typeof input.filename === "string" && input.filename !== "") add(parentOf(input.filename));
  if (typeof input.pluginDataDir === "string" && input.pluginDataDir !== "") {
    // <profile>/plugin-data/converse -> <profile>/plugins/converse
    const dataFolder = parentOf(input.pluginDataDir);
    const profile = dataFolder ? parentOf(dataFolder) : null;
    if (profile) add(join(profile, "plugins", PLUGIN_ID));
  }
  if (typeof input.pluginDirArg === "string" && input.pluginDirArg !== "") {
    // `--plugin-dir` names either the plugin folder or a folder of plugins.
    add(join(input.pluginDirArg, PLUGIN_ID));
    add(input.pluginDirArg);
  }
  return out;
}

/**
 * A program for `node --input-type=module -e`. It takes the candidate folders as its first
 * argument, picks the first that is a complete, untouched install of one version (every file
 * matches the hash pinned in `install.json`, which Rune's trust prompt also covers), and runs the
 * helper from there. It never runs a folder that fails the check.
 */
const LAUNCH_SCRIPT = `
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const fail = (message) => {
  process.stderr.write(message + "\\n");
  process.exit(3);
};
if (Number(process.versions.node.split(".")[0]) < ${NODE_MAJOR})
  fail("Converse needs Node.js ${NODE_MAJOR} or newer; this is " + process.versions.node);
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
let found;
let why = "no Converse plugin folder was found";
for (const folder of JSON.parse(process.argv[1])) {
  try {
    if (!existsSync(join(folder, "${HELPER}"))) continue;
    const install = JSON.parse(readFileSync(join(folder, "install.json"), "utf8"));
    const version = /^version = "([^"]+)"$/m.exec(readFileSync(join(folder, "plugin.toml"), "utf8"))?.[1];
    if (!version || install.version !== version) throw new Error("its version does not match its install record");
    for (const [name, hash] of Object.entries(install.files))
      if (sha(join(folder, ...name.split("/"))) !== hash) throw new Error(name + " was changed after it was installed");
    found = folder;
    break;
  } catch (error) {
    why = folder + ": " + (error instanceof Error ? error.message : String(error));
  }
}
if (!found) fail("The Converse plugin is not installed correctly (" + why + "). Run: opencode-converse rune install");
const { main } = await import(pathToFileURL(join(found, "${HELPER}")).href);
await main();
`;

module.exports = { HELPER, LAUNCH_SCRIPT, NODE_MAJOR, PLUGIN_ID, candidates, join, parentOf };
