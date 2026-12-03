// TASK-283X: the person's side of a THROWAWAY run, played by the spike through the calls `kodel gate` makes (as
// tests/agents/harness.ts `decideGate` does). It refuses any root that is not the spike's project folder.
//   bun decide.ts <root> <state dir> <run id> <node> approved|rejected
// It imports the same code the artifact was built from (the f67501c export under the spike folder).
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const [root, state, runId, node, decision] = process.argv.slice(2);
if (!root) throw new Error("usage");
const real = realpathSync(root);
if (
  !/^\/private\/tmp\/sandbox-m0\.[A-Za-z0-9]{8}$/.test(dirname(real)) ||
  basename(real) !== "project"
) {
  throw new Error(
    "this decides only in the project the spike made (/private/tmp/sandbox-m0.<8>/project)",
  );
}
const { LocalPipelineHost } = await import(join(dirname(real), "src/packages/local/src/index.ts"));
const run = await new LocalPipelineHost({ root: real, integrityDir: state, heartbeatMs: 0 }).open(
  runId,
);
if (run === undefined) throw new Error(`no run ${runId}`);
const result = await run.decideHuman(node ?? "approve", decision ?? "approved");
await run.waitForRest(60_000);
console.log(JSON.stringify({ ok: result.ok, status: (await run.state())?.status }));
