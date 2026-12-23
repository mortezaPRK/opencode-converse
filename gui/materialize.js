// Puts the bundled voice helper into this plugin's own data folder and says how to start it.
//
// Desktop gives a plugin no API for the folder it was loaded from, so the helper travels as
// text inside helper.js and is written to the plugin data folder on first use. Its file name
// carries a hash of its content, so a new version never reuses an old file. The Node.js
// launcher hashes the file again on every start and refuses one that does not match.
const helper = require("./helper.js");

/** The oldest Node.js the bundled helper is built for. */
const NODE_MAJOR = 22;
const PREFIX = "bridge-host-";
const SUFFIX = ".mjs";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Decode base64 without assuming Buffer or atob in the plugin runtime. */
function decode(text) {
  const lookup = {};
  for (let index = 0; index < ALPHABET.length; index++) lookup[ALPHABET[index]] = index;
  const length = text.replace(/=+$/, "").length;
  const out = new Uint8Array(Math.floor((length * 3) / 4));
  let written = 0;
  let accumulator = 0;
  let bits = 0;
  for (let index = 0; index < length; index++) {
    const value = lookup[text[index]];
    if (value === undefined) throw new Error("The Converse voice helper is damaged");
    accumulator = ((accumulator << 6) | value) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[written++] = (accumulator >> bits) & 255;
    }
  }
  return out;
}

/** A program for `node --input-type=module -e`; it takes the helper path and its SHA-256. */
const LAUNCH = `
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const fail = (message) => {
  process.stderr.write(message + "\\n");
  process.exit(3);
};
if (Number(process.versions.node.split(".")[0]) < ${NODE_MAJOR})
  fail("Converse needs Node.js ${NODE_MAJOR} or newer; this is " + process.versions.node);
const [file, want] = process.argv.slice(1);
let have;
try {
  have = createHash("sha256").update(readFileSync(file)).digest("hex");
} catch (error) {
  fail("The Converse voice helper cannot be read: " + (error instanceof Error ? error.message : String(error)));
}
if (have !== want) fail("The Converse voice helper failed its integrity check and was not started");
await (await import(pathToFileURL(file).href)).main();
`;

const same = (left, right) =>
  left instanceof Uint8Array &&
  left.length === right.length &&
  right.every((byte, i) => left[i] === byte);

/**
 * Make sure the helper file in the data folder is exactly the bundled one, and return what to
 * spawn. `app` is the App service. Older helper files are removed afterwards.
 */
async function materialize(app) {
  const wanted = decode(helper.base64);
  const folder = String(app.PluginDataDir()).replace(/[\\/]+$/, "");
  const path = folder + (folder.includes("\\") ? "\\" : "/") + helper.name;
  let current = null;
  try {
    current = await app.ReadDataBytesAsync(helper.name);
  } catch {
    // Missing or unreadable: write a fresh copy.
  }
  if (!same(current, wanted)) {
    const result = await app.WriteDataFileAsync(helper.name, wanted);
    if (!result || !result.ok)
      throw new Error(
        `Converse could not write its voice helper: ${result?.error ?? "unknown error"}`,
      );
  }
  try {
    for (const entry of (await app.ListDataDirAsync()) ?? [])
      if (
        !entry.isDir &&
        entry.name !== helper.name &&
        entry.name.startsWith(PREFIX) &&
        entry.name.endsWith(SUFFIX)
      )
        await app.DeleteDataFileAsync(entry.name);
  } catch {
    // Old helpers are only clutter; never fail a start over them.
  }
  return {
    program: "node",
    args: ["--input-type=module", "-e", LAUNCH, path, helper.sha256],
  };
}

module.exports = { LAUNCH, NODE_MAJOR, decode, helper, materialize };
