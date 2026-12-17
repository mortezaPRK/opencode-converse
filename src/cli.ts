#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installRune, runeProfiles } from "./rune/install.js";

/** dist/cli.js -> package root. */
const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const USAGE = `Usage: opencode-converse rune install [--profile <folder>]...

Copy the Converse plugin into OpenCode (Rune)'s plugin folder, replacing any copy already
there with exactly this version. Without --profile, every Rune profile on this machine is used.
Restart Rune afterwards and choose Enable when it asks.`;

export function main(argv: string[], out = console): number {
  const [group, command, ...rest] = argv;
  if (group !== "rune" || command !== "install") {
    out.error(USAGE);
    return 2;
  }
  const profiles: string[] = [];
  for (let index = 0; index < rest.length; index++) {
    if (rest[index] === "--profile" && rest[index + 1]) profiles.push(rest[++index]!);
    else {
      out.error(USAGE);
      return 2;
    }
  }
  try {
    const targets = profiles.length ? profiles : runeProfiles();
    if (!targets.length) {
      out.error(
        "No OpenCode (Rune) profile was found on this machine. Start Rune once, then run this again, or pass --profile <folder>.",
      );
      return 1;
    }
    for (const result of installRune({ packageRoot: PACKAGE_ROOT, profiles: targets, force: true }))
      out.log(`${result.action === "replaced" ? "Replaced" : "Installed"} ${result.folder}`);
    out.log("Restart OpenCode (Rune) and choose Enable on its Converse prompt.");
    return 0;
  } catch (error) {
    out.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

// `npm` runs a bin through a symlink, so compare real paths.
const entry = process.argv[1] ? realpathSync(process.argv[1]) : undefined;
if (entry && import.meta.url === pathToFileURL(entry).href)
  process.exitCode = main(process.argv.slice(2));
