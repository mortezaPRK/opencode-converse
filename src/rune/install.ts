import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { isAbsolutePath } from "../config.js";

/** The folder name Rune loads this plugin from: `<data>/plugins/converse`. */
export const RUNE_PLUGIN_ID = "converse";
/** Rune keeps one profile per channel; stable and beta builds have their own, as does dev. */
const PROFILES = ["rune-opencode", "rune-opencode.stable", "rune-opencode.beta"];
/**
 * Generated, never in git. Rune hashes `.json` files for its trust prompt but not the `.mjs`
 * helper, so the helper's pinned hash lives here, under the user's OK. The launcher in `app.js`
 * refuses to run a helper or engine manifest that does not match it.
 */
const MANIFEST = "install.json";

export interface RuneOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
}

export interface InstallOptions extends RuneOptions {
  /** Package root that holds `rune/`, `dist/rune-bridge/`, `assets/` and the notices. */
  packageRoot: string;
  /** Explicit Rune data folders. Without it, every existing Rune profile on this machine. */
  profiles?: readonly string[];
  /** Replace the installed folder even when it already matches this version exactly. */
  force?: boolean;
}

export interface InstallResult {
  profile: string;
  folder: string;
  /** `current`: already exactly this version and untouched, so nothing was written. */
  action: "installed" | "replaced" | "current";
}

const platformPath = (platform: string) => (platform === "win32" ? win32 : posix);

/** Rune's data folders that exist, which means Rune has run on this machine. */
export function runeProfiles(options: RuneOptions = {}): string[] {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const { join } = platformPath(platform);
  if (!isAbsolutePath(home, platform)) throw new Error("The home directory must be absolute");
  const base =
    platform === "win32"
      ? env.APPDATA && isAbsolutePath(env.APPDATA, "win32")
        ? env.APPDATA
        : join(home, "AppData", "Roaming")
      : platform === "darwin"
        ? join(home, "Library", "Application Support")
        : env.XDG_DATA_HOME && isAbsolutePath(env.XDG_DATA_HOME, "linux")
          ? env.XDG_DATA_HOME
          : join(home, ".local", "share");
  return PROFILES.map((name) => join(base, name)).filter((profile) => existsSync(profile));
}

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

/** Every file the installed folder holds, by `/`-separated path. */
interface Payload {
  version: string;
  files: Map<string, Buffer>;
}

function read(root: string, path: string, required = true): Buffer | undefined {
  try {
    return readFileSync(join(root, path));
  } catch (error) {
    if (!required && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(
      `Cannot read ${path} in the Converse package (${(error as Error).message}). Reinstall the package, or run "npm run build" in a checkout.`,
      { cause: error },
    );
  }
}

/** What the folder must contain for this package version. Built only from the package itself. */
export function runePayload(packageRoot: string): Payload {
  const manifest = JSON.parse(read(packageRoot, "package.json")!.toString("utf8")) as {
    version?: unknown;
  };
  const version = manifest.version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(version))
    throw new Error("The Converse package has no valid version");
  const toml = read(packageRoot, "rune/plugin.toml")!.toString("utf8");
  if (!/^version = "[^"]+"$/m.test(toml)) throw new Error("rune/plugin.toml has no version line");
  const files = new Map<string, Buffer>([
    ["plugin.toml", Buffer.from(toml.replace(/^version = "[^"]+"$/m, `version = "${version}"`))],
    ["app.js", read(packageRoot, "rune/app.js")!],
    ["init.js", read(packageRoot, "rune/init.js")!],
    ["locate.js", read(packageRoot, "rune/locate.js")!],
    ["bridge-host.mjs", read(packageRoot, "dist/rune-bridge/bridge-host.mjs")!],
    ["bridge-licenses.md", read(packageRoot, "dist/rune-bridge/bridge-licenses.md")!],
    ["assets/engines.json", read(packageRoot, "assets/engines.json")!],
    ["LICENSE", read(packageRoot, "LICENSE")!],
    ["THIRD_PARTY.md", read(packageRoot, "THIRD_PARTY.md")!],
  ]);
  const native = read(packageRoot, "native/THIRD_PARTY.md", false);
  if (native) files.set("native/THIRD_PARTY.md", native);
  return { version, files };
}

function manifestOf(payload: Payload): Buffer {
  const files: Record<string, string> = {};
  for (const [path, bytes] of [...payload.files].sort(([a], [b]) => (a < b ? -1 : 1)))
    files[path] = sha256(bytes);
  return Buffer.from(
    `${JSON.stringify({ schema: 1, version: payload.version, files }, null, 2)}\n`,
  );
}

function listed(directory: string, base = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(directory, base), { withFileTypes: true })) {
    const path = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listed(directory, path));
    else out.push(path);
  }
  return out;
}

/** True only when the folder is exactly this version's files: nothing missing, changed or extra. */
export function isCurrent(folder: string, payload: Payload): boolean {
  try {
    const expected = new Map(payload.files);
    expected.set(MANIFEST, manifestOf(payload));
    const actual = listed(folder);
    if (actual.length !== expected.size) return false;
    for (const [path, bytes] of expected) {
      if (!actual.includes(path)) return false;
      if (sha256(readFileSync(join(folder, path))) !== sha256(bytes)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function write(directory: string, payload: Payload): void {
  const files = new Map(payload.files);
  files.set(MANIFEST, manifestOf(payload));
  for (const [path, bytes] of files) {
    const target = join(directory, ...path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
}

/**
 * Replace `<profile>/plugins/converse` with a complete copy of this version. The new folder is
 * built beside the old one (outside `plugins/`, so Rune never sees a half-built plugin), then
 * swapped in; the old folder is restored if the swap fails. Nothing is merged, so files from an
 * older version can never linger.
 */
function replace(profile: string, payload: Payload): "installed" | "replaced" {
  const plugins = join(profile, "plugins");
  const folder = join(plugins, RUNE_PLUGIN_ID);
  const token = `${process.pid}-${randomUUID()}`;
  const staging = join(profile, `.converse-new-${token}`);
  const aside = join(profile, `.converse-old-${token}`);
  mkdirSync(plugins, { recursive: true });
  try {
    mkdirSync(staging);
    write(staging, payload);
    if (!isCurrent(staging, payload)) throw new Error("The staged Converse folder is incomplete");
    const existed = existsSync(folder);
    if (existed) renameSync(folder, aside);
    try {
      renameSync(staging, folder);
    } catch (error) {
      if (existed) renameSync(aside, folder);
      throw error;
    }
    return existed ? "replaced" : "installed";
  } finally {
    rmSync(staging, { recursive: true, force: true });
    rmSync(aside, { recursive: true, force: true });
  }
}

/**
 * Install the Rune adapter into each Rune profile. Unless `force` is set, a folder that already
 * matches this exact version is left alone, so this is safe to call at every startup.
 */
export function installRune(options: InstallOptions): InstallResult[] {
  const profiles = options.profiles ?? runeProfiles(options);
  const payload = runePayload(options.packageRoot);
  const results: InstallResult[] = [];
  for (const profile of profiles) {
    if (!isAbsolutePath(profile, options.platform ?? process.platform))
      throw new Error(`Rune profile folder must be absolute: ${profile}`);
    const folder = join(profile, "plugins", RUNE_PLUGIN_ID);
    if (!options.force && isCurrent(folder, payload)) {
      results.push({ profile, folder, action: "current" });
      continue;
    }
    results.push({ profile, folder, action: replace(profile, payload) });
  }
  return results;
}
