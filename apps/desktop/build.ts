// Builds the frontend into dist/, which tauri.conf.json serves in the window. Bun.build, like the web UI.
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const here = import.meta.dir;
const out = join(here, "dist");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const result = await Bun.build({
  entrypoints: [join(here, "src/main.ts")],
  outdir: out,
  target: "browser",
  format: "esm",
  minify: true,
  sourcemap: "none",
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
cpSync(join(here, "index.html"), join(out, "index.html"));
cpSync(join(here, "src/main.css"), join(out, "main.css"));
