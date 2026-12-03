// TASK-283X: drive a step of the throwaway pipeline through `kodel mcp --role worker --no-decisions` over stdio,
// the way an agent does, with no model. The server command can be wrapped (sandbox-exec ...).
//   node mcp-probe.mjs <P> [--wrap "<prefix words>"] [--storage project|home] [--steps n] [--state <dir>]
import fs from "node:fs";

const args = process.argv.slice(2);
const P = fs.realpathSync(args[0]);
if (!/^\/private\/tmp\/sandbox-m0\.[A-Za-z0-9]{8}$/.test(P)) throw new Error("not a spike folder");
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const wrap = opt("--wrap", "").split(" ").filter(Boolean);
const state = opt("--state", `${P}/state`);
const root = `${P}/project`;
const art = `${P}/src/packages/cli/dist/kodel.js`;
const sdk = fs
  .readdirSync(`${P}/src/node_modules/.bun`)
  .find((d) => d.startsWith("@modelcontextprotocol+sdk@"));
const base = `${P}/src/node_modules/.bun/${sdk}/node_modules/@modelcontextprotocol/sdk`;
const { Client } = await import(`${base}/dist/esm/client/index.js`);
const { StdioClientTransport } = await import(`${base}/dist/esm/client/stdio.js`);

const relay = opt("--relay", "");
const cmd = relay
  ? [...wrap, process.execPath, new URL("./relay.mjs", import.meta.url).pathname, relay]
  : [...wrap, process.execPath, art, "--root", root, "mcp", "--role", "worker", "--no-decisions"];
const transport = new StdioClientTransport({
  command: cmd[0],
  args: cmd.slice(1),
  env: {
    PATH: process.env.PATH ?? "",
    HOME: process.env.SBX_HOME ?? `${P}/home`,
    TMPDIR: `${P}/tmp`,
    KODEL_STATE_DIR: state,
    KODEL_ENGINE: "1",
  },
  stderr: "pipe",
});
let err = "";
transport.stderr?.on("data", (d) => {
  err += d;
});
const client = new Client({ name: "sbx-probe", version: "0" });
const call = async (name, a) => {
  const r = await client.callTool({ name, arguments: a });
  const t = r.content?.[0]?.text ?? "";
  try {
    return JSON.parse(t);
  } catch {
    return { raw: t };
  }
};
try {
  await client.connect(transport);
  const tools = (await client.listTools()).tools.map((t) => t.name);
  console.log(
    "tools:",
    tools.length,
    tools.includes("pipeline_start") ? "(pipeline_start offered)" : "(NO pipeline_start)",
  );
  if (!tools.includes("pipeline_start")) throw new Error("no tools");
  if (opt("--only-next", "")) {
    const n = await call("pipeline_next_step", { run_id: opt("--only-next", "") });
    console.log("next(outside):", JSON.stringify(n).slice(0, 260));
    process.exit(0);
  }
  const s = await call("pipeline_start", {
    task: `sandbox probe ${Date.now()}`,
    pipeline: "spike",
    title: `sbx-${Date.now().toString(36)}`,
    cwd: root,
  });
  if (!s.ok) console.log("list:", JSON.stringify(await call("pipeline_list", {})).slice(0, 600));
  console.log("start:", s.ok ? "ok" : JSON.stringify(s).slice(0, 200), "run", s.run_id);
  let n = s;
  for (let i = 0; i < Number(opt("--steps", "12")); i++) {
    n = await call("pipeline_next_step", { run_id: s.run_id });
    const k = n.node?.slug ?? n.status ?? Object.keys(n)[0];
    console.log("next:", k, n.node?.kind ?? "");
    if (n.status === "waiting" || n.status === "done" || n.waiting) break;
    if (n.node?.kind === "agent") {
      const r = await call("pipeline_complete_step", {
        run_id: s.run_id,
        node_slug: n.node.slug,
        attempt: n.node.attempt,
        summary: "nothing to do",
      });
      console.log("complete:", JSON.stringify(r).slice(0, 160));
    }
  }
  console.log("RUN", s.run_id);
} catch (e) {
  console.log("FAILED:", String(e.message ?? e).slice(0, 300));
} finally {
  if (err.trim())
    console.log("server stderr:", err.trim().split("\n").slice(0, 4).join(" | ").slice(0, 400));
  await client.close().catch(() => {});
}
