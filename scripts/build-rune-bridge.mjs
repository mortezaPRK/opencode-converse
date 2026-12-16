// Bundle the Rune helper into one self-contained file so it can live in Rune's plugin folder
// and run with only a system Node.js: no node_modules, no checkout. Run after `tsc`.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const outDir = join(root, "dist", "rune-bridge");

const result = await build({
  root,
  configFile: false,
  logLevel: "warn",
  ssr: { noExternal: true, target: "node" },
  build: {
    ssr: join(root, "dist", "rune", "bridge-host.js"),
    outDir,
    emptyOutDir: true,
    target: "node22",
    minify: false,
    sourcemap: false,
    rollupOptions: {
      output: { format: "es", entryFileNames: "bridge-host.mjs", codeSplitting: false },
    },
  },
});

/** Package roots of everything that ended up inside the bundle. */
const packages = new Map();
for (const output of [result].flat()) {
  for (const chunk of output.output ?? []) {
    for (const id of Object.keys(chunk.modules ?? {})) {
      const match = /^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/.exec(id);
      if (match) packages.set(match[1], true);
    }
  }
}

const sections = [];
for (const directory of [...packages.keys()].sort()) {
  const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
  const names = ["LICENSE", "LICENSE.md", "LICENSE.txt", "license", "LICENCE"];
  let text;
  for (const name of names) {
    try {
      text = await readFile(join(directory, name), "utf8");
      break;
    } catch {
      // Try the next spelling.
    }
  }
  if (!text) {
    // The SDK packages publish no license file. Use the exact text of the repository they name,
    // vendored in the project; a package with neither fails the build rather than ship unattributed.
    const repository = String(manifest.repository?.url ?? manifest.repository ?? "");
    if (!repository.includes("anomalyco/opencode"))
      throw new Error(`${manifest.name} is bundled but has no license text to preserve`);
    text = await readFile(join(root, "assets", "notices", "opencode-LICENSE"), "utf8");
  }
  sections.push(`## ${manifest.name} ${manifest.version}\n\n${text.trim()}\n`);
}
if (!sections.length)
  throw new Error("The Rune helper bundle contains no dependencies to attribute");

await mkdir(outDir, { recursive: true });
await writeFile(
  join(outDir, "bridge-licenses.md"),
  [
    "# Third-party code bundled into the Converse Rune helper",
    "",
    "`bridge-host.mjs` contains the packages below. Their license texts are preserved here.",
    "",
    ...sections,
  ].join("\n"),
);
console.log(`Bundled the Rune helper with ${sections.length} packages`);
