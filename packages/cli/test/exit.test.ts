// The CLI's exit on plain Node, where the artifact runs: what a command wrote to a pipe arrives whole. Bun writes
// its stdout otherwise, so the child is `node`, which runs this TypeScript module by stripping its types.

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const exitModule = pathToFileURL(join(import.meta.dir, "../src/exit.ts")).href;
/** Well past the 64 KiB a pipe takes before Node has to queue the rest. */
const SIZE = 1024 * 1024;

function child(exit: string, size = SIZE): { length: number; status: number | null } {
  const script = `
    import { exitWhenFlushed } from ${JSON.stringify(exitModule)};
    process.stdout.write("x".repeat(${size}));
    ${exit}
  `;
  const run = spawnSync("node", ["--input-type=module", "--no-warnings", "-e", script], {
    encoding: "utf8",
    maxBuffer: 4 * size,
  });
  return { length: run.stdout.length, status: run.status };
}

test("output past 64 KiB on a pipe arrives whole when the CLI exits", () => {
  expect(child("await exitWhenFlushed(3);")).toEqual({ length: SIZE, status: 3 });
});

test("a bare process.exit drops what is still queued: why the CLI waits", () => {
  // More than a reader can take in before the exit, even a quick one: a mebibyte sometimes all arrived on CI.
  const size = 16 * SIZE;
  expect(child("process.exit(0);", size).length).toBeLessThan(size);
});

test("a reader that went away does not keep the CLI from exiting", () => {
  const script = `
    import { exitWhenFlushed } from ${JSON.stringify(exitModule)};
    process.stdout.write("x".repeat(${SIZE}));
    await exitWhenFlushed(0);
  `;
  const run = spawnSync(
    "sh",
    [
      "-c",
      `node --input-type=module --no-warnings -e '${script.replace(/'/g, "'\\''")}' | head -c 10`,
    ],
    { encoding: "utf8", timeout: 20_000 },
  );
  expect(run.error).toBeUndefined();
  expect(run.stdout).toBe("x".repeat(10));
});
