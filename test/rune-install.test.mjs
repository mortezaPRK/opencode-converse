import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { main } from "../dist/cli.js";
import {
  RUNE_PLUGIN_ID,
  installRune,
  isCurrent,
  runePayload,
  runeProfiles,
} from "../dist/rune/install.js";

const repo = fileURLToPath(new URL("../", import.meta.url));
/** `rune/*.js` is CommonJS for the Rune host, so load it the way the app tests do. */
const locate = (() => {
  const module = { exports: {} };
  runInNewContext(readFileSync(join(repo, "rune/locate.js"), "utf8"), {
    module,
    exports: module.exports,
  });
  const exported = module.exports;
  // Values cross a vm realm boundary, so hand back arrays of this realm.
  return { ...exported, candidates: (input) => [...exported.candidates(input)] };
})();

/** A package root with just what the installer reads, so a test controls its version and files. */
async function fakePackage(t, version = "1.2.3") {
  const root = await mkdtemp(join(tmpdir(), "converse-pkg-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const path of [
    "rune/plugin.toml",
    "rune/app.js",
    "rune/init.js",
    "rune/locate.js",
    "assets/engines.json",
    "LICENSE",
    "THIRD_PARTY.md",
    "native/THIRD_PARTY.md",
  ]) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    await cp(join(repo, path), join(root, path));
  }
  mkdirSync(join(root, "dist/rune-bridge"), { recursive: true });
  writeFileSync(join(root, "dist/rune-bridge/bridge-host.mjs"), `// helper ${version}\n`);
  writeFileSync(join(root, "dist/rune-bridge/bridge-licenses.md"), "licenses\n");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "x", version }));
  return root;
}

async function profile(t) {
  const dir = await mkdtemp(join(tmpdir(), "converse-rune-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const folderOf = (dir) => join(dir, "plugins", RUNE_PLUGIN_ID);
const filesIn = (dir, base = "") =>
  readdirSync(join(dir, base), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? filesIn(dir, base ? `${base}/${entry.name}` : entry.name)
      : [base ? `${base}/${entry.name}` : entry.name],
  );

test("installs the complete plugin with the package's version", async (t) => {
  const pkg = await fakePackage(t, "4.5.6");
  const dir = await profile(t);
  const [result] = installRune({ packageRoot: pkg, profiles: [dir] });
  assert.equal(result.action, "installed");
  assert.deepEqual(filesIn(folderOf(dir)).sort(), [
    "LICENSE",
    "THIRD_PARTY.md",
    "app.js",
    "assets/engines.json",
    "bridge-host.mjs",
    "bridge-licenses.md",
    "init.js",
    "install.json",
    "locate.js",
    "native/THIRD_PARTY.md",
    "plugin.toml",
  ]);
  const manifest = readFileSync(join(folderOf(dir), "plugin.toml"), "utf8");
  assert.match(manifest, /^version = "4.5.6"$/m);
  const capabilities = /^capabilities = \[.*\]$/m;
  const installedCapabilities = capabilities.exec(manifest.split("[[stores]]", 1)[0])?.[0];
  assert.match(installedCapabilities ?? "", /"windows"/);
  assert.equal(
    installedCapabilities,
    capabilities.exec(readFileSync(join(pkg, "rune/plugin.toml"), "utf8"))?.[0],
  );
  assert.equal(
    JSON.parse(readFileSync(join(folderOf(dir), "install.json"), "utf8")).version,
    "4.5.6",
  );
});

test("an up-to-date install is left alone, so running it at every startup is free", async (t) => {
  const pkg = await fakePackage(t);
  const dir = await profile(t);
  installRune({ packageRoot: pkg, profiles: [dir] });
  const marker = join(folderOf(dir), "app.js");
  const before = readFileSync(marker);
  assert.equal(installRune({ packageRoot: pkg, profiles: [dir] })[0].action, "current");
  assert.deepEqual(readFileSync(marker), before);
});

test("an upgrade replaces the folder: nothing from the old version remains", async (t) => {
  const dir = await profile(t);
  installRune({ packageRoot: await fakePackage(t, "1.0.0"), profiles: [dir] });
  writeFileSync(join(folderOf(dir), "old-module.js"), "stale");
  mkdirSync(join(folderOf(dir), "locales"));
  writeFileSync(join(folderOf(dir), "locales", "en.json"), "{}");
  const [result] = installRune({ packageRoot: await fakePackage(t, "2.0.0"), profiles: [dir] });
  assert.equal(result.action, "replaced");
  assert.equal(existsSync(join(folderOf(dir), "old-module.js")), false);
  assert.equal(existsSync(join(folderOf(dir), "locales")), false);
  assert.match(readFileSync(join(folderOf(dir), "plugin.toml"), "utf8"), /version = "2.0.0"/);
  assert.match(readFileSync(join(folderOf(dir), "bridge-host.mjs"), "utf8"), /helper 2.0.0/);
});

test("a damaged or drifted folder is repaired, and --force repairs even a matching one", async (t) => {
  const pkg = await fakePackage(t);
  const dir = await profile(t);
  installRune({ packageRoot: pkg, profiles: [dir] });
  const payload = runePayload(pkg);
  assert.equal(isCurrent(folderOf(dir), payload), true);
  writeFileSync(join(folderOf(dir), "app.js"), "tampered");
  assert.equal(isCurrent(folderOf(dir), payload), false);
  assert.equal(installRune({ packageRoot: pkg, profiles: [dir] })[0].action, "replaced");
  assert.equal(isCurrent(folderOf(dir), payload), true);
  writeFileSync(join(folderOf(dir), "extra.js"), "added");
  assert.equal(isCurrent(folderOf(dir), payload), false, "an extra file is drift too");
  installRune({ packageRoot: pkg, profiles: [dir], force: true });
  assert.equal(existsSync(join(folderOf(dir), "extra.js")), false);
  assert.equal(
    installRune({ packageRoot: pkg, profiles: [dir], force: true })[0].action,
    "replaced",
  );
});

test("the swap leaves no staging folders behind and never touches other plugins or data", async (t) => {
  const pkg = await fakePackage(t);
  const dir = await profile(t);
  mkdirSync(join(dir, "plugins", "other"), { recursive: true });
  writeFileSync(join(dir, "plugins", "other", "plugin.toml"), "id = 'other'");
  writeFileSync(join(dir, "opencode.sqlite"), "data");
  installRune({ packageRoot: pkg, profiles: [dir] });
  installRune({ packageRoot: pkg, profiles: [dir], force: true });
  assert.deepEqual(readdirSync(dir).sort(), ["opencode.sqlite", "plugins"]);
  assert.deepEqual(readdirSync(join(dir, "plugins")).sort(), ["converse", "other"]);
  assert.equal(readFileSync(join(dir, "opencode.sqlite"), "utf8"), "data");
});

test("a failed install keeps the previous folder working", async (t) => {
  const dir = await profile(t);
  installRune({ packageRoot: await fakePackage(t, "1.0.0"), profiles: [dir] });
  const broken = await fakePackage(t, "2.0.0");
  await rm(join(broken, "dist/rune-bridge/bridge-host.mjs"));
  assert.throws(() => installRune({ packageRoot: broken, profiles: [dir] }), /bridge-host\.mjs/);
  assert.match(readFileSync(join(folderOf(dir), "plugin.toml"), "utf8"), /version = "1.0.0"/);
  assert.deepEqual(readdirSync(dir).sort(), ["plugins"]);
});

test("every Rune profile on the machine is found, and only ones that exist", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "converse-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const options = { platform: "linux", home, env: {} };
  assert.deepEqual(runeProfiles(options), []);
  const base = join(home, ".local", "share");
  mkdirSync(join(base, "rune-opencode"), { recursive: true });
  mkdirSync(join(base, "rune-opencode.beta"), { recursive: true });
  mkdirSync(join(base, "rune-opencode.debug"), { recursive: true });
  assert.deepEqual(runeProfiles(options), [
    join(base, "rune-opencode"),
    join(base, "rune-opencode.beta"),
  ]);
  const mac = await mkdtemp(join(tmpdir(), "converse-mac-"));
  t.after(() => rm(mac, { recursive: true, force: true }));
  mkdirSync(join(mac, "Library", "Application Support", "rune-opencode"), { recursive: true });
  assert.deepEqual(runeProfiles({ platform: "darwin", home: mac, env: {} }), [
    join(mac, "Library", "Application Support", "rune-opencode"),
  ]);
  const win = await mkdtemp(join(tmpdir(), "converse-win-"));
  t.after(() => rm(win, { recursive: true, force: true }));
  assert.deepEqual(
    runeProfiles({ platform: "linux", home: win, env: { XDG_DATA_HOME: join(win, "x") } }),
    [],
  );
});

test("a machine without Rune is never touched", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "converse-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const pkg = await fakePackage(t);
  assert.deepEqual(installRune({ packageRoot: pkg, platform: "linux", home, env: {} }), []);
  assert.deepEqual(readdirSync(home), []);
});

test("the command line installs, repairs, reports a missing Rune, and rejects bad input", async (t) => {
  const dir = await profile(t);
  const lines = { log: [], error: [] };
  const out = {
    log: (text) => lines.log.push(text),
    error: (text) => lines.error.push(text),
  };
  assert.equal(main(["rune", "install", "--profile", dir], out), 0);
  assert.match(lines.log[0], /^Installed /);
  assert.match(readFileSync(join(folderOf(dir), "plugin.toml"), "utf8"), /id = "converse"/);
  assert.equal(main(["rune", "install", "--profile", dir], out), 0);
  assert.match(lines.log.at(-2), /^Replaced /, "the manual command always replaces");
  assert.equal(main(["rune"], out), 2);
  assert.equal(main(["rune", "install", "--nonsense"], out), 2);
  assert.equal(main(["rune", "install", "--profile", "relative/path"], out), 1);
});

test("this package's own plugin files form a valid, versioned payload", () => {
  const payload = runePayload(repo);
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  assert.equal(payload.version, pkg.version);
  const toml = payload.files.get("plugin.toml").toString("utf8");
  assert.match(toml, new RegExp(`^version = "${pkg.version.replaceAll(".", "\\.")}"$`, "m"));
  assert.match(toml, /^contract = "1\.15"$/m);
  for (const required of ["app.js", "init.js", "locate.js", "bridge-host.mjs", "LICENSE"])
    assert.ok(payload.files.has(required), required);
  assert.ok(!payload.files.has("launch.js"), "no per-machine generated launcher");
  const licenses = payload.files.get("bridge-licenses.md").toString("utf8");
  assert.match(licenses, /@opencode\/client/);
  assert.match(licenses, /Permission is hereby granted/);
});

test("the installed folder runs the helper from anywhere, with no checkout or node_modules", async (t) => {
  const dir = await profile(t);
  installRune({ packageRoot: repo, profiles: [dir] });
  const folder = folderOf(dir);
  const run = (folders) =>
    spawnSync(
      process.execPath,
      ["--input-type=module", "-e", locate.LAUNCH_SCRIPT, JSON.stringify(folders)],
      { cwd: tmpdir(), input: "", encoding: "utf8", timeout: 15_000 },
    );
  const ok = run([folder]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), '{"type":"ready"}');
  // The first candidate that is not a valid install is skipped, not trusted.
  assert.equal(run([join(dir, "missing"), folder]).status, 0);

  writeFileSync(join(folder, "bridge-host.mjs"), "process.stdout.write('pwned')\n");
  const tampered = run([folder]);
  assert.equal(tampered.status, 3);
  assert.equal(tampered.stdout, "", "a changed helper is never executed");
  assert.match(tampered.stderr, /bridge-host\.mjs was changed after it was installed/);
  assert.match(tampered.stderr, /opencode-converse rune install/);

  installRune({ packageRoot: repo, profiles: [dir], force: true });
  assert.equal(run([folder]).status, 0, "repair restores it");

  writeFileSync(join(folder, "plugin.toml"), 'id = "converse"\nversion = "9.9.9"\n');
  assert.equal(run([folder]).status, 3, "a version that disagrees with its record is refused");
  const none = run([join(dir, "nowhere")]);
  assert.equal(none.status, 3);
  assert.match(none.stderr, /not installed correctly/);
});

test("folder candidates come from the profile's data folder, then --plugin-dir", () => {
  assert.deepEqual(locate.candidates({ pluginDataDir: "/p/plugin-data/converse" }), [
    "/p/plugins/converse",
  ]);
  assert.deepEqual(
    locate.candidates({
      pluginDataDir: "C:\\Users\\me\\AppData\\Roaming\\rune-opencode\\plugin-data\\converse",
    }),
    ["C:\\Users\\me\\AppData\\Roaming\\rune-opencode\\plugins\\converse"],
  );
  assert.deepEqual(locate.candidates({ pluginDirArg: "/dev/plugins" }), [
    "/dev/plugins/converse",
    "/dev/plugins",
  ]);
  assert.deepEqual(locate.candidates({ dirname: "/here", filename: "/here/app.js" }), ["/here"]);
  assert.deepEqual(locate.candidates({}), []);
  assert.deepEqual(locate.candidates({ pluginDataDir: "", pluginDirArg: "" }), []);
});
