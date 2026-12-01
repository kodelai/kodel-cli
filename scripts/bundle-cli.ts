// Bundles the CLI's main entry for `scripts/build-cli.mjs`, with the web UI's page read from a file.
//
//   bun scripts/bundle-cli.ts <entry> <outfile> <commit> <web-app.json>
//
// The page goes in as the value of `__KODEL_WEB_APP__`. Passed on the command line of `bun build --define`, it is one
// argument, and Linux refuses an argument over 128 KiB (MAX_ARG_STRLEN): the call fails with no word. Read here, it
// has no limit.
import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";

const [entry, outfile, commit, webFile] = process.argv.slice(2);
if (entry === undefined || outfile === undefined || commit === undefined || webFile === undefined) {
  console.error("usage: bun scripts/bundle-cli.ts <entry> <outfile> <commit> <web-app.json>");
  process.exit(2);
}
const built = await Bun.build({
  entrypoints: [entry],
  target: "node",
  outdir: dirname(outfile),
  naming: basename(outfile),
  // The PTY module is native and optional: it stays out of the bundle and is imported when asked for.
  external: ["@lydell/node-pty"],
  banner: "#!/usr/bin/env node",
  define: {
    __KODEL_COMMIT__: JSON.stringify(commit),
    __KODEL_WEB_APP__: readFileSync(webFile, "utf8"),
  },
});
if (!built.success) {
  for (const log of built.logs) console.error(log);
  process.exit(1);
}
for (const output of built.outputs) {
  console.log(`  ${basename(output.path)}  ${(output.size / 1024 / 1024).toFixed(2)} MB`);
}
