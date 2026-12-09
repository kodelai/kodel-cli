// TASK-WS: a forwarded port inside a workspace's docker sandbox, on a real container: the rule of who may listen there
// (a program the agent started, never what `docker exec` started) and the proxy's relay into it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  containerName,
  createWorkspaceRecord,
  forwardTarget,
  makeLoginToken,
  openForward,
  type ProcessProbe,
  systemProbe,
} from "@kodel-ai/local";
import { createForwardProxy, forwardIdOfHost } from "../src/web/forwards";

const IMAGE = process.env.KODEL_TEST_DOCKER_IMAGE ?? "kodel/agent:m4ca";
const docker = (...args: string[]) =>
  spawnSync("docker", args, { encoding: "utf8", timeout: 120_000 });
const skip = (() => {
  if (docker("info", "--format", "{{.ServerVersion}}").status !== 0)
    return "docker does not run here";
  if (docker("image", "inspect", IMAGE).status !== 0) return `the image ${IMAGE} is not here`;
  return undefined;
})();
if (skip !== undefined) console.log(`forward docker tests skipped: ${skip}`);
const real = skip === undefined ? test : test.skip;

const top = realpathSync(mkdtempSync(join(tmpdir(), "twsd-")));
const state = join(top, "s");
const area = join(top, "ws");
let name = "";
let workspace = "";
let probe: ProcessProbe;
let front: Server;
let frontPort = 0;

const serve = (port: number) =>
  `require("http").createServer((q,r)=>r.end("inside ${port}")).listen(${port},"127.0.0.1")`;

beforeAll(async () => {
  if (skip !== undefined) return;
  mkdirSync(state, { recursive: true });
  mkdirSync(area, { recursive: true });
  workspace = createWorkspaceRecord(state, {
    project: join(top, "shop"),
    path: area,
    owner: { kind: "run", runId: "r_0000000fd_0001" },
    isolation: "worktree",
    status: "ready",
    repos: [],
  }).id;
  name = containerName(area);
  // As the sandbox makes it: `--init`, a loop that keeps it alive; 8099 is served by a child of a shell, as a program
  // an agent started from its shell is.
  const made = docker(
    "run",
    "-d",
    "--rm",
    "--init",
    "--name",
    name,
    "--entrypoint",
    "sh",
    IMAGE,
    "-c",
    `sh -c 'node -e "${serve(8099).replaceAll('"', '\\"')}" & wait' & while :; do sleep 3600 & wait $!; done`,
  );
  if (made.status !== 0) throw new Error(made.stderr);
  // 8098 is started by `docker exec` itself, as the engine is.
  docker("exec", "-d", name, "node", "-e", serve(8098));
  // The holders of host sessions do not matter inside: a live one is all the rule asks of them.
  probe = { ...systemProbe(state), holders: () => [process.pid] };
  for (let i = 0; i < 50; i++) {
    const both =
      docker(
        "exec",
        name,
        "node",
        "-e",
        `require("http").get("http://127.0.0.1:8099",()=>require("http").get("http://127.0.0.1:8098",()=>process.exit(0)).on("error",()=>process.exit(1))).on("error",()=>process.exit(1))`,
      ).status === 0;
    if (both) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  const proxy = createForwardProxy({ stateBase: state, probe });
  front = createServer((req, res) => {
    const id = forwardIdOfHost(req.headers.host);
    if (id === undefined) res.writeHead(404).end();
    else void proxy.handle(req, res, id);
  });
  await new Promise<void>((r) => front.listen(0, "127.0.0.1", () => r()));
  frontPort = (front.address() as { port: number }).port;
});

afterAll(() => {
  if (skip !== undefined) return;
  front?.close();
  docker("rm", "-f", name);
});

const get = (path: string, headers: Record<string, string>) =>
  new Promise<{ status: number; body: string; cookie: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: frontPort, path, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          body,
          cookie: String(res.headers["set-cookie"]?.[0] ?? "").split(";")[0] ?? "",
        }),
      );
    });
    req.once("error", reject);
    req.end();
  });

describe("TASK-WS forwarded ports in a docker sandbox", () => {
  real("tws_only_a_program_the_agent_started_in_the_container_is_forwarded", () => {
    expect(forwardTarget(state, workspace, 8099, probe)).toMatchObject({
      ok: true,
      container: name,
    });
    // What `docker exec` started (the engine, its own server) and a port nothing listens on.
    expect(forwardTarget(state, workspace, 8098, probe).ok).toBe(false);
    expect(forwardTarget(state, workspace, 8097, probe).ok).toBe(false);
  });

  real("tws_the_proxy_reaches_a_port_inside_the_container", async () => {
    const forward = await openForward({
      stateBase: state,
      workspace,
      port: 8099,
      visibility: "owner",
      createdVia: "agent",
      check: async () => forwardTarget(state, workspace, 8099, probe),
    });
    const host = `ws-${forward.id}.localhost:${frontPort}`;
    const token = (await makeLoginToken(state, forward.id)) as string;
    const login = await get(`/__kodel/login?t=${token}`, { host });
    expect(login.status).toBe(302);
    const answer = await get("/", { host, cookie: login.cookie });
    expect(answer.status).toBe(200);
    expect(answer.body).toBe("inside 8099");
  });
});
