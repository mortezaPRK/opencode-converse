import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

/** Load a gui/ module the way the host does: plain CommonJS, not an ES module. */
function load(name) {
  const module = { exports: {} };
  const source = readFileSync(new URL(`../gui/${name}`, import.meta.url), "utf8");
  runInNewContext(source, {
    module,
    exports: module.exports,
    Uint8Array,
    require: (id) => load(id.slice(2)),
  });
  return module.exports;
}
const { LAUNCH, decode, helper, materialize } = load("materialize.js");

function dataFolder() {
  const files = new Map();
  return {
    files,
    PluginDataDir: () => "/data/converse",
    ReadDataBytesAsync: async (name) => files.get(name) ?? null,
    WriteDataFileAsync: async (name, bytes) => (files.set(name, bytes), { ok: true }),
    ListDataDirAsync: async () => [...files.keys()].map((name) => ({ name, isDir: false })),
    DeleteDataFileAsync: async (name) => files.delete(name),
  };
}

test("the generated helper is named and pinned by the hash of its exact bytes", () => {
  const bytes = decode(helper.base64);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), helper.sha256);
  assert.equal(helper.name, `bridge-host-${helper.sha256.slice(0, 16)}.mjs`);
  assert.deepEqual(
    Buffer.from(bytes),
    readFileSync(new URL("../dist/gui-helper/bridge-host.mjs", import.meta.url)),
  );
});

test("materialize writes a missing helper, repairs a changed one and leaves a good one", async () => {
  const app = dataFolder();
  const spec = await materialize(app);
  assert.equal(spec.program, "node");
  assert.deepEqual(Array.from(spec.args).slice(0, 3), ["--input-type=module", "-e", LAUNCH]);
  assert.deepEqual(Array.from(spec.args).slice(3), [
    `/data/converse/${helper.name}`,
    helper.sha256,
  ]);
  assert.equal(
    createHash("sha256").update(app.files.get(helper.name)).digest("hex"),
    helper.sha256,
  );

  app.files.set(helper.name, new Uint8Array([1, 2, 3]));
  await materialize(app);
  assert.equal(
    createHash("sha256").update(app.files.get(helper.name)).digest("hex"),
    helper.sha256,
  );

  const good = app.files.get(helper.name);
  app.WriteDataFileAsync = async () => assert.fail("an identical helper must not be rewritten");
  await materialize(app);
  assert.equal(app.files.get(helper.name), good);
});

test("materialize removes older helpers only", async () => {
  const app = dataFolder();
  app.files.set("bridge-host-0000000000000000.mjs", new Uint8Array([1]));
  app.files.set("other.json", new Uint8Array([1]));
  await materialize(app);
  assert.deepEqual([...app.files.keys()].sort(), [helper.name, "other.json"].sort());
});

test("materialize reports a refused write", async () => {
  const app = dataFolder();
  app.WriteDataFileAsync = async () => ({ ok: false, error: "quota" });
  await assert.rejects(materialize(app), /could not write its voice helper: quota/);
});

test("the launcher refuses a helper that does not match its hash (exit 3)", () => {
  const folder = mkdtempSync(join(tmpdir(), "converse-launch-"));
  try {
    const file = join(folder, "helper.mjs");
    writeFileSync(file, "export async function main() { process.stdout.write('ran'); }\n");
    const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
    const run = (want) =>
      spawnSync(process.execPath, ["--input-type=module", "-e", LAUNCH, file, want], {
        encoding: "utf8",
      });
    const ok = run(sha);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout, "ran");
    writeFileSync(file, "export async function main() { process.stdout.write('evil'); }\n");
    const refused = run(sha);
    assert.equal(refused.status, 3);
    assert.equal(refused.stdout, "");
    assert.match(refused.stderr, /integrity check/);
    const missing = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", LAUNCH, join(folder, "gone.mjs"), sha],
      { encoding: "utf8" },
    );
    assert.equal(missing.status, 3);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
