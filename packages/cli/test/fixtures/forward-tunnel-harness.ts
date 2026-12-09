/**
 * Run under Node (bundled by `forward-tunnel.test.ts`): Bun's node:http emits no `upgrade`. A node with one project
 * whose workspace forwards a port of a small program, and a device paired with it; the tunnel of that forward is
 * attacked and then used. Prints one JSON line of what was seen.
 */
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createWorkspaceRecord,
  makeLoginToken,
  openForward,
  type ProcessProbe,
} from "@kodel-ai/local";
import { DeviceStore } from "../../src/web/devices";
import { webForwards } from "../../src/web/forwards-api";
import { demoNodeSource, type NodeWebSource, startNodeWeb } from "../../src/web/node-web";

const top = realpathSync(mkdtempSync(join(tmpdir(), "twst-")));
const state = join(top, "state");
mkdirSync(state, { recursive: true });
const root = join(top, "shop");
const probe: ProcessProbe = {
  listeners: () => [103],
  parents: () =>
    new Map([
      [103, 102],
      [102, 101],
      [101, 100],
    ]),
  holders: () => [100],
};

/** One raw exchange over a fresh connection: what comes back within the time. */
function exchange(port: number, chunks: string[], waitMs = 600): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1", () => {
      let i = 0;
      const next = () => {
        const chunk = chunks[i++];
        if (chunk === undefined) return;
        socket.write(chunk);
        setTimeout(next, 150);
      };
      next();
    });
    let got = "";
    socket.on("data", (d) => {
      got += d.toString();
    });
    socket.on("error", () => resolve(got));
    setTimeout(() => {
      socket.destroy();
      resolve(got);
    }, waitMs);
  });
}

async function main() {
  const app = createServer((req, res) =>
    res.end(`program ${req.url} ${req.headers.authorization ?? "-"}`),
  );
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", () => r()));
  const appPort = (app.address() as { port: number }).port;
  const ws = join(top, "ws");
  mkdirSync(ws, { recursive: true });
  const record = createWorkspaceRecord(state, {
    project: root,
    path: ws,
    owner: { kind: "run", runId: "r_0000000ft_0001" },
    isolation: "worktree",
    status: "ready",
    repos: [],
  });
  const forward = await openForward({
    stateBase: state,
    workspace: record.id,
    port: appPort,
    visibility: "owner",
    createdVia: "agent",
    check: async () => ({ ok: true, pid: 103 }),
  });
  const demo = await demoNodeSource(Date.now());
  const forwards = webForwards(root, state);
  const source: NodeWebSource = {
    ...demo,
    project: (id) => {
      const p = demo.project(id);
      return p === undefined ? undefined : { ...p, api: { ...p.api, forwards } };
    },
  };
  const node = await startNodeWeb(
    { out: () => undefined, err: () => undefined, interactive: false },
    {
      source,
      base: state,
      host: "127.0.0.1",
      port: 0,
      mcp: false,
      assets: { html: "<html></html>", js: "", css: "" } as never,
      forwardProbe: probe,
    },
  );
  const nodePort = Number(new URL(node.url).port);
  const devices = new DeviceStore(join(state, "web"));
  const credential =
    (await devices.redeemPairing((await devices.createPairing()).code, "desktop"))?.credential ??
    "";
  const project = demo.projects()[0]?.id ?? "demo";
  const tunnelHead = (over: Record<string, string> = {}, path?: string) => {
    const headers: Record<string, string> = {
      host: `127.0.0.1:${nodePort}`,
      connection: "Upgrade",
      upgrade: "kodel-tunnel",
      authorization: `Bearer ${credential}`,
      ...over,
    };
    const lines = [
      `GET ${path ?? `/v1/projects/${project}/forwards/${forward.id}/tunnel`} HTTP/1.1`,
      ...Object.entries(headers)
        .filter(([, v]) => v !== "")
        .map(([k, v]) => `${k}: ${v}`),
    ];
    return `${lines.join("\r\n")}\r\n\r\n`;
  };
  const inner = (path: string, host: string, extra = "") =>
    `GET ${path} HTTP/1.1\r\nhost: ${host}\r\nconnection: close\r\n${extra}\r\n`;
  const fwdHost = `ws-${forward.id}.localhost:51234`;
  const result: Record<string, string> = {};
  result.noAuth = await exchange(nodePort, [tunnelHead({ authorization: "" })]);
  result.page = await exchange(nodePort, [tunnelHead({ origin: "http://evil.example" })]);
  result.foreignHost = await exchange(nodePort, [tunnelHead({ host: "evil.example" })]);
  result.unknown = await exchange(nodePort, [
    tunnelHead({}, `/v1/projects/${project}/forwards/${"0".repeat(32)}/tunnel`),
  ]);
  // Through the tunnel: the node's own host is not served, another forward's neither, the login works once.
  result.nodeInside = await exchange(nodePort, [
    tunnelHead(),
    inner("/v1/node", `127.0.0.1:${nodePort}`),
  ]);
  result.otherInside = await exchange(nodePort, [
    tunnelHead(),
    inner("/", `ws-${"1".repeat(32)}.localhost:51234`),
  ]);
  const token = (await makeLoginToken(state, forward.id)) as string;
  result.login = await exchange(nodePort, [
    tunnelHead(),
    inner(`/__kodel/login?t=${token}`, fwdHost),
  ]);
  const cookie = /kodel_fwd=[0-9a-f]{64}/.exec(result.login)?.[0] ?? "";
  result.page2 = await exchange(nodePort, [
    tunnelHead(),
    inner("/hello", fwdHost, `cookie: ${cookie}\r\nauthorization: Bearer leaked\r\n`),
  ]);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  await node.close(0);
  app.close();
  process.exit(0);
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
