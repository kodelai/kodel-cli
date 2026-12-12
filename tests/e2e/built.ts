/**
 * The built `packages/cli/dist/kodel.js` the tests of this folder run. Each builds it before its tests, so a plain
 * `bun test` needs no build first; with `KODEL_TEST_ARTIFACT_BUILT=1` (CI builds once, then runs the files in
 * parallel) it is taken as built, so no file rewrites it while another runs it.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

export function ensureBuilt(repo: string, artifact: string): void {
  if (process.env.KODEL_TEST_ARTIFACT_BUILT !== "1") {
    const built = spawnSync("bun", ["run", "build"], {
      cwd: repo,
      stdio: "pipe",
      encoding: "utf8",
    });
    if (built.status !== 0) throw new Error(`the build failed: ${built.stdout}${built.stderr}`);
  }
  if (!existsSync(artifact)) throw new Error(`the build left no ${artifact}`);
}
