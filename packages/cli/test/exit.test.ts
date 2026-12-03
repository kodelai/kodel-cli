// The CLI's exit on plain Node, where the artifact runs: what a command wrote to a pipe arrives whole. Bun writes
// its stdout otherwise, so the child is `node`, which runs this TypeScript module by stripping its types.

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const exitModule = pathToFileURL(join(import.meta.dir, "../src/exit.ts")).href;
/** Well past the 64 KiB a pipe takes before Node has to queue the rest. */
const SIZE = 1024 * 1024;

function child(exit: string): { length: number; status: number | null } {
  const script = `
    import { exitWhenFlushed } from ${JSON.stringify(exitModule)};
    process.stdout.write("x".repeat(${SIZE}));
    ${exit}
  `;
  const run = spawnSync("node", ["--input-type=module", "--no-warnings", "-e", script], {
    encoding: "utf8",
    maxBuffer: 4 * SIZE,
  });
  return { length: run.stdout.length, status: run.status };
}

test("output past 64 KiB on a pipe arrives whole when the CLI exits", () => {
  expect(child("await exitWhenFlushed(3);")).toEqual({ length: SIZE, status: 3 });
});

test("a bare process.exit drops what is still queued: why the CLI waits", () => {
  // The reader starts only after a second, so the pipe is full when the child exits: a reader that drains it
  // as fast as it fills (spawnSync on a fast machine) can let the whole write through before the exit.
  const script = `process.stdout.write("x".repeat(${SIZE})); process.exit(0);`;
  const run = spawnSync("sh", ["-c", `node -e '${script}' | { sleep 1; wc -c; }`], {
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(run.error).toBeUndefined();
  expect(Number(run.stdout.trim())).toBeLessThan(SIZE);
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
