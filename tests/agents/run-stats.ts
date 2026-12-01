/**
 * Runs the real-agent scenarios several times, on one or more models, and says how often each one
 * passes: `bun run test:agents:stats -- --models sonnet,opus --repeat 3`.
 *
 *   --models a,b      models to try (default: $KODEL_AGENT_MODELS, else "sonnet")
 *   --repeat N        how many times each model runs the whole set (default 3)
 *   --files a,b       the test files (default: the real-agent files; with --engines, the sdk scenarios)
 *   --min-rate R      exit with 1 if any scenario passes less often than this, 0..1 (default 1)
 *   --allow-skipped   do not fail when a scenario was never run, only skipped
 *   --out DIR         where the JSON of the results goes (default tests/agents/.stats)
 *   --engines a,b     run the sdk scenarios on each engine named (claude, codex, opencode): the eval of
 *                     TASK-FHXB, `--engines claude,codex,opencode --repeat 3 --min-rate 0.66` (TC-63)
 *   --bin e=PATH      the program of an engine (repeatable): each engine and program is a column of its own,
 *                     labelled with the version `PATH --version` prints. Without it, $KODEL_AGENT_<E>_BIN,
 *                     else the engine's name on PATH
 *
 * It uses whatever the local engines are logged in with, and a full set takes a few minutes a run.
 * A run in which the test command itself crashes or times out counts as a failure, and so does a
 * scenario that was skipped every time: a nightly job must not come out green because nothing ran.
 * With --engines a skipped engine (not there, not signed in) fails its scenarios, and a run that hit
 * the engine's usage limit is incomplete: the whole set then exits 3, never green.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { engineBinOf, engineBinVariable, engineVersionOf, resolveProgram } from "./harness";
import {
  aggregate,
  crashed,
  engineModelOf,
  formatTable,
  incompleteOf,
  incompleteRuns,
  neverRun,
  parseBunOutput,
  type RunRecord,
  testCommandEnv,
  unreliable,
} from "./stats";

const SDK_FILES = ["tests/agents/sdk-engines.test.ts"];
const ENGINE_NAMES = ["claude", "codex", "opencode"];

const DEFAULT_FILES = [
  "tests/agents/claude-code.test.ts",
  "tests/agents/claude-code-scenarios.test.ts",
  "tests/agents/claude-code-tasks.test.ts",
  "tests/agents/dev-pipeline.test.ts",
];

function option(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value ?? fallback;
}

/** Every value of a flag that may be given more than once. */
function options(name: string): string[] {
  const found: string[] = [];
  process.argv.forEach((arg, index) => {
    const value = process.argv[index + 1];
    if (arg === `--${name}` && value !== undefined) found.push(value);
  });
  return found;
}

function usage(message: string): never {
  console.error(`run-stats: ${message}`);
  process.exit(2);
}

const models = option("models", process.env.KODEL_AGENT_MODELS ?? "sonnet")
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);
if (models.length === 0) usage("no models given");
for (const model of models) {
  // a model is a name, never something a shell or a flag could read as more
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,80}$/.test(model)) usage(`"${model}" is not a model name`);
}
const repeat = Number(option("repeat", "3"));
if (!Number.isInteger(repeat) || repeat < 1 || repeat > 50) {
  usage("--repeat is a whole number from 1 to 50");
}
const minRate = Number(option("min-rate", "1"));
if (!Number.isFinite(minRate) || minRate < 0 || minRate > 1)
  usage("--min-rate is a number from 0 to 1");
const allowSkipped = process.argv.includes("--allow-skipped");
const engineList = option("engines", "")
  .split(",")
  .map((e) => e.trim())
  .filter(Boolean);
for (const engine of engineList) {
  if (!ENGINE_NAMES.includes(engine))
    usage(`"${engine}" is not an engine (${ENGINE_NAMES.join(", ")})`);
}
const files = option("files", (engineList.length > 0 ? SDK_FILES : DEFAULT_FILES).join(",")).split(
  ",",
);
const outDir = resolve(option("out", join(import.meta.dir, ".stats")));

/** One column: an engine and the program it runs, labelled with the version the program prints. */
interface Column {
  engine?: string;
  bin?: string;
  version?: string;
}

const given = new Map<string, string[]>();
for (const pair of options("bin")) {
  const at = pair.indexOf("=");
  const engine = pair.slice(0, at);
  const bin = pair.slice(at + 1);
  if (at <= 0 || bin === "") usage(`--bin takes engine=path, not "${pair}"`);
  if (!engineList.includes(engine)) usage(`--bin ${engine}=…: name ${engine} in --engines too`);
  given.set(engine, [...(given.get(engine) ?? []), bin]);
}
const columns: Column[] =
  engineList.length === 0
    ? [{}]
    : engineList.flatMap((engine) =>
        (given.get(engine) ?? [engineBinOf(engine)]).map((bin): Column => {
          const program = resolveProgram(bin, process.env.PATH);
          const version = program === undefined ? undefined : engineVersionOf(program);
          return {
            engine,
            bin,
            // The version is the column's label and is written to the results; one that cannot be read is
            // still run, and its scenarios say why they could not start.
            version: version?.ok === true ? version.version : "unknown",
          };
        }),
      );

const records: RunRecord[] = [];
for (const asked of models) {
  for (const column of columns) {
    const model = engineModelOf(column.engine, asked, process.env);
    const label = [column.engine, column.version, model].filter(Boolean).join(" ");
    const env = testCommandEnv(process.env, { KODEL_AGENT_TESTS: "1", KODEL_AGENT_MODEL: asked });
    const tag: Pick<RunRecord, "engine" | "version"> = {};
    if (column.engine !== undefined) {
      env.KODEL_AGENT_ENGINES = column.engine;
      if (column.bin !== undefined) env[engineBinVariable(column.engine)] = column.bin;
      // A skipped engine is a failure here, not a skip.
      env.KODEL_AGENT_EVAL = "1";
      tag.engine = column.engine;
      if (column.version !== undefined) tag.version = column.version;
    }
    for (let run = 1; run <= repeat; run++) {
      const started = Date.now();
      const child = spawnSync("bun", ["test", ...files, "--timeout", "900000"], {
        env,
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
      });
      // bun test writes the per-test lines to stderr
      const output = `${child.stdout}\n${child.stderr}`;
      const results = parseBunOutput(output);
      const record: RunRecord =
        results.length === 0
          ? crashed(
              model,
              run,
              `produced no results (${child.error?.message ?? `exit ${child.status ?? child.signal}`})`,
              tag,
            )
          : { model, ...tag, run, results };
      const incomplete = incompleteOf(output);
      if (incomplete !== undefined) record.incomplete = incomplete;
      records.push(record);
      const failed = record.results.filter((r) => r.verdict === "fail").length;
      console.log(
        `${label} run ${run}/${repeat}: ${record.results.filter((r) => r.verdict === "pass").length} passed, ` +
          `${failed} failed, ${Math.round((Date.now() - started) / 1000)} s` +
          (incomplete === undefined ? "" : `, incomplete: ${incomplete}`),
      );
    }
  }
}

const rows = aggregate(records);
console.log(`\n${formatTable(rows)}`);
mkdirSync(outDir, { recursive: true });
const file = join(outDir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(
  file,
  `${JSON.stringify({ models, engines: engineList, columns, repeat, files, records, rows }, null, 2)}\n`,
);
console.log(`results: ${file}`);

let status = 0;
const below = unreliable(rows).filter((r) => (r.rate ?? 1) < minRate);
if (below.length > 0) {
  console.log(`${below.length} scenario(s) below the minimum rate of ${minRate}`);
  status = 1;
}
const idle = neverRun(rows);
if (idle.length > 0 && !allowSkipped) {
  console.log(
    `${idle.length} scenario(s) were never run, only skipped (use --allow-skipped if so)`,
  );
  status = 1;
}
const cut = incompleteRuns(records);
if (cut.length > 0) {
  // A used-up subscription says nothing of the engine: the set is not finished, and so not green.
  console.log(
    `${cut.length} run(s) incomplete (the engine's usage limit): the set is not finished, not green`,
  );
  status = 3;
}
process.exit(status);
