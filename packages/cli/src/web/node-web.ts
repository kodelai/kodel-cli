/**
 * The web server of the node (`kodel daemon`, TASK-JEGN): one address that serves every registered
 * project to the paired devices, and with `--mcp` the manager's tools of each project to the tokens.
 * The node owns the projects (their runtimes, their redaction, what waits in each); this file only
 * serves what `NodeWebSource` hands it, under `/v1` (`scope.ts`).
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ProcessProbe } from "@kodel-ai/local";
import { bindNodeSocket } from "@kodel-ai/local";
import type {
  AutostartView,
  NodeReadiness,
  NodeView,
  ProjectAddStatus,
  ProjectRemoveStatus,
} from "@kodel-ai/node-client";
import {
  type InboxItem,
  type Repository as RepositoryView,
  redactText,
} from "@kodel-ai/pipeline-core";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ManagerNodeToken } from "../manager-node-server";
import type { ManagerService } from "../manager-service";
import { auditAppender } from "../audit-log";
import { plain } from "../plain";
import type { AdminFailure, NodeAdmin } from "./admin";
import { loadAssets } from "./assets";
import {
  addressesOf,
  isLoopback,
  printPairing,
  rememberAddress,
  type WebIo,
  webDir,
} from "./command";
import type { NodeConnectors } from "./connectors";
import { DeviceStore } from "./devices";
import { createForwardProxy } from "./forwards";
import { type Assets, createHandler, type HandlerOptions, sameSite, type WebApi } from "./handler";
import { McpSwitch, nodeMcpAccess } from "./mcp-access";
import { NODE_MCP_PATH } from "./mcp-http";
import type { NodePlugins } from "./plugins";
import { startWebServer } from "./server";
import { type McpToken, TokenStore } from "./tokens";

/** One thing that waits for a person in a project, as `manager_inbox` lists it (already redacted by the node). */
export type NodeInboxEntry = InboxItem;

export interface NodeWebProject {
  id: string;
  /** The project's page API (decisions, comments, tasks, starts and stops, the chat, the questions). */
  api: WebApi;
  /** The project's redaction, its own rules included. */
  redact: (text: string) => string;
  /** What waits for a person in this project. */
  inbox(): Promise<NodeInboxEntry[]>;
}

export interface NodeProjectView {
  id: string;
  /** The project's global id; absent only in a source that does not know it (a demo, a test). */
  uuid?: string;
  repositories?: RepositoryView[];
  path: string;
  state: "active" | "idle" | "off" | "error" | "missing";
  /** Why a project is `error` or `missing`, in the node's own fixed words. */
  reason?: string;
  /** Whether and why the node starts the project's tasks on its own. */
  autostart?: AutostartView;
  serving_since?: number;
  counts?: { runs?: number; waiting?: number; agents?: number };
}

/** What `GET /v1/node` answers: the contract's shape, so the node and its clients cannot drift apart. */
export type NodeInfo = NodeView;

export interface NodeWebSource {
  /** The registered projects, in the registry's order. */
  projects(): NodeProjectView[];
  /** The runtime of a project; none for an id not registered, or one with no runtime (error, missing). */
  project(id: string): NodeWebProject | undefined;
  node(): NodeInfo;
  /** The conversations with a manager of the node; absent where the node has none (a fixed source, a platform without sessions). */
  managers?(): ManagerService | undefined;
  /** The voice of manager conversations (`docs/voice.md`): its providers and settings; absent for `--demo`. */
  voice?(): import("../voice/node-voice").NodeVoice | undefined;
  /** What was said with the voice of each conversation (`voice/talks.ts`). */
  talks?(): import("../voice/talks").VoiceTalks | undefined;
  /** The plugins developed on the node and their sessions (TASK-YX58); absent where the node has none. */
  pluginDev?(): import("./plugin-dev").NodePluginDev | undefined;
  /**
   * Has the node look at its registry now and waits, a bounded time, until the project is open or cannot be opened
   * (`open`), or is no longer served (`gone`): what an add and a remove answer after. Absent in a fixed source.
   */
  settle?(id: string, want: "open" | "gone"): Promise<SettleStatus>;
}

/** Where a project stands once an add or a remove has waited for the node (`ProjectAddStatus`, `ProjectRemoveStatus`). */
export type SettleStatus = ProjectAddStatus | ProjectRemoveStatus;

export interface NodeWeb {
  /** The main address. */
  url: string;
  /** The path of the unix socket the node listens on for local clients; none where the sign-in is off. */
  localSocket?: string;
  /**
   * Prints the addresses, the MCP line and the pairing code, once. With `announceLater` the caller does
   * it when the projects can be served: a client that follows a printed address finds its project.
   */
  announce(): Promise<void>;
  /**
   * The project was rebuilt or removed: its MCP sessions take no new call (a client initializes
   * again), the calls in flight finish (for at most `drainMs`), its agent event streams close.
   */
  retireProject(id: string, drainMs: number): Promise<void>;
  /** Tells the pages that a project's state changed (`event: node`). */
  projectChanged(id: string): void;
  /**
   * Stops: no new requests, the calls in flight get their answers (for at most `drainMs`, then they are
   * cut with an error), the event streams end, the MCP sessions close.
   */
  close(drainMs: number): Promise<void>;
}

export interface NodeWebOptions {
  /** How the proxy of the ports of workspaces reads the processes; the system's by default (tests give their own). */
  forwardProbe?: ProcessProbe;
  source: NodeWebSource;
  /** The state base: the devices, the tokens and the audit log are in `<base>/web`. */
  base: string;
  host: string;
  port: number;
  /** The address the server is opened at from outside, behind a proxy or Tailscale. */
  url?: string;
  /** `--mcp`: MCP access is on until the person switches it in the window (`web/mcp.json`). */
  mcp: boolean;
  /**
   * The node's manager over MCP (`/v1/node/mcp`) and what the window lists of it. Absent for `--demo`: the endpoint and
   * the MCP access routes are then not found.
   */
  managerMcp?: {
    serverFor(token: ManagerNodeToken): Promise<McpServer>;
    catalog(): Promise<{ tools: { name: string; right: string }[]; connectors: string[] }>;
  };
  /** Whether a person is at the terminal (a pairing code is shown only then); `io.interactive` when absent. */
  interactive?: boolean;
  /** The caller calls `announce` itself once the projects are open (`kodel daemon run`). */
  announceLater?: boolean;
  /** For tests: the event stream's reading interval and keep-alive, and the page's files. */
  pollMs?: number;
  keepAliveMs?: number;
  assets?: Assets;
  /**
   * The unix socket of local clients (`<base>/run/node.sock`, `docs/daemon.md`): given, the node tries to listen
   * there once the address is up. Absent for `--demo`, whose sample data must not take the place of a real node's.
   */
  localSignIn?: { platform?: NodeJS.Platform; uid?: number };
  /**
   * The person's commands about the projects of this machine (`GET /v1/engines`, `POST /v1/projects`, ...), answered
   * to the socket and to every paired device (TASK-PSBC). Absent for `--demo`: those routes are then not found.
   */
  admin?: NodeAdmin;
  /** The plugins of the projects (TASK-PC62). Absent for `--demo`: those routes are then not found. */
  plugins?: NodePlugins;
  /** The node's MCP connectors (TASK-YX58). Absent for `--demo`: those routes are then not found. */
  connectors?: NodeConnectors;
  /** The node's voice providers (`docs/voice.md`). Absent for `--demo`: those routes are then not found. */
  voice?: import("../voice/node-voice").NodeVoice;
  talks?: import("../voice/talks").VoiceTalks;
  /** Whether the node can work on its own (`GET /v1/node/readiness`). Absent for `--demo`: the route is then not found. */
  readiness?: { check(): Promise<NodeReadiness> };
  /** Pauses the queue of the node or of a project (`POST /v1/node/autostart`, `/v1/projects/{id}/autostart`). Absent for `--demo`. */
  autostart?: HandlerOptions["autostart"];
  /** The node's update of its own kodel (`kodel daemon run --self-update`). */
  selfUpdate?: HandlerOptions["selfUpdate"];
}

const NOT_YET: AdminFailure = {
  ok: false,
  status: 503,
  code: "node_starting",
  message: "The node is starting; try again in a moment.",
};

/**
 * The admin as the node's web serves it: refused with `node_starting` until the node is made, since the address is
 * up a moment before the node that looks at the registry it writes.
 */
export function adminOnceReady(admin: NodeAdmin, ready: () => boolean): NodeAdmin {
  return {
    engines: () => (ready() ? admin.engines() : Promise.resolve(NOT_YET)),
    check: (path) => (ready() ? admin.check(path) : Promise.resolve(NOT_YET)),
    add: (input) => (ready() ? admin.add(input) : Promise.resolve(NOT_YET)),
    clone: (input) => (ready() ? admin.clone(input) : Promise.resolve(NOT_YET)),
    nodeSettings: () => (ready() ? admin.nodeSettings() : Promise.resolve(NOT_YET)),
    setNodeSettings: (patch) => (ready() ? admin.setNodeSettings(patch) : Promise.resolve(NOT_YET)),
    github: () => (ready() ? admin.github() : Promise.resolve(NOT_YET)),
    connectGitHub: (by) => (ready() ? admin.connectGitHub(by) : Promise.resolve(NOT_YET)),
    disconnectGitHub: () => (ready() ? admin.disconnectGitHub() : Promise.resolve(NOT_YET)),
    githubRepos: () => (ready() ? admin.githubRepos() : Promise.resolve(NOT_YET)),
    remove: (id) => (ready() ? admin.remove(id) : Promise.resolve(NOT_YET)),
    planDelete: (id) => (ready() ? admin.planDelete(id) : Promise.resolve(NOT_YET)),
    deleteFiles: (plan) => (ready() ? admin.deleteFiles(plan) : Promise.resolve(NOT_YET)),
    settings: (id) => (ready() ? admin.settings(id) : Promise.resolve(NOT_YET)),
    setSettings: (id, patch) => (ready() ? admin.setSettings(id, patch) : Promise.resolve(NOT_YET)),
    has: (id) => (ready() ? admin.has(id) : Promise.resolve(NOT_YET)),
  };
}

/** The port is taken by another program: the caller exits 78 with this message. */
export class PortTaken extends Error {
  readonly code = "PORT_TAKEN";
  constructor(
    readonly host: string,
    readonly port: number,
  ) {
    super(
      `port ${port} on ${host} is taken (another program, or another kodel node, listens there): stop it or pass --port <n>`,
    );
    this.name = "PortTaken";
  }
}

/** A failed listen as the caller reports it: a taken port is `PortTaken`, anything else as it came. */
export function listenError(error: unknown, host: string, port: number): Error {
  if ((error as NodeJS.ErrnoException | undefined)?.code === "EADDRINUSE") {
    return new PortTaken(host, port);
  }
  return error instanceof Error ? error : new Error(String(error));
}

/** A source of fixed projects, all `active`: `kodel web`'s one project, and the tests. */
export function fixedSource(
  projects: NodeWebProject[],
  node: Partial<NodeInfo> = {},
  views?: () => NodeProjectView[],
): NodeWebSource {
  const started = Date.now();
  return {
    projects: views ?? (() => projects.map((p) => ({ id: p.id, path: "", state: "active" }))),
    project: (id) => projects.find((p) => p.id === id),
    node: () => ({
      pid: process.pid,
      started,
      build: "",
      url: "",
      mcp: false,
      ask: false,
      ...node,
    }),
  };
}

/** What waits for a person in a project's runs, as the inbox lists it: its gates and its pauses. */
export async function runsInbox(api: WebApi): Promise<NodeInboxEntry[]> {
  const { sessions } = await api.sessions();
  return sessions
    .filter((s) => s.status === "waiting")
    .map((s) => ({
      kind:
        s.need === "paused"
          ? "paused"
          : s.need === "approve"
            ? "gate"
            : s.need === "answer"
              ? "question"
              : (s.need ?? "gate"),
      run_id: s.id,
      title: s.title,
      ...(s.decisions?.[0]?.node === undefined ? {} : { node_slug: s.decisions[0].node }),
      ...(s.decisions?.[0]?.command === undefined ? {} : { command: s.decisions[0].command }),
    }));
}

/** `kodel daemon run --demo`: the sample runs as one project, nothing read or written. */
export async function demoNodeSource(start: number): Promise<NodeWebSource> {
  const { demoApi } = await import("./command");
  const api = await demoApi(start);
  return fixedSource(
    [{ id: "demo", api, redact: (text) => redactText(text), inbox: () => runsInbox(api) }],
    { demo: true, ask: api.ask !== undefined },
  );
}

export async function startNodeWeb(io: WebIo, options: NodeWebOptions): Promise<NodeWeb> {
  const dir = webDir(options.base);
  const devices = new DeviceStore(dir);
  const publicUrl = options.url === undefined ? undefined : new URL(options.url);
  if (publicUrl && publicUrl.protocol !== "https:" && publicUrl.protocol !== "http:") {
    throw new Error(`--url must be an http(s) address (got ${options.url})`);
  }
  const appendAudit = auditAppender(join(dir, "audit.log"), io.err);
  const audit = (line: string, project?: string) => {
    const stamped = `${new Date().toISOString()} ${project === undefined ? "" : `[${plain(project)}] `}${plain(line)}`;
    io.out(`${stamped}\n`);
    void appendAudit(stamped);
  };
  const { source } = options;
  const tokens = new TokenStore(dir);
  const mcpSwitch = new McpSwitch(dir, options.mcp);
  /** The address clients reach the node at, once it listens. */
  let mainAddress: string | undefined;
  const handler = createHandler({
    source,
    devices,
    assets: options.assets ?? (await loadAssets()),
    ...(publicUrl ? { publicUrl } : {}),
    secureCookie: publicUrl?.protocol === "https:",
    audit,
    ...(options.admin === undefined ? {} : { admin: options.admin }),
    ...(options.plugins === undefined ? {} : { plugins: options.plugins }),
    ...(options.connectors === undefined ? {} : { connectors: options.connectors }),
    ...(options.voice === undefined ? {} : { voice: options.voice }),
    ...(options.talks === undefined ? {} : { talks: options.talks }),
    ...(options.readiness === undefined ? {} : { readiness: options.readiness }),
    ...(options.autostart === undefined ? {} : { autostart: options.autostart }),
    ...(options.selfUpdate === undefined ? {} : { selfUpdate: options.selfUpdate }),
    ...(options.managerMcp === undefined
      ? {}
      : {
          mcpAccess: nodeMcpAccess({
            dir,
            flag: options.mcp,
            url: () => mainAddress,
            catalog: options.managerMcp.catalog,
            tokens,
            mcpSwitch,
          }),
        }),
    remoteUrl: options.url !== undefined,
  });
  const loopbackHost = (host: string | undefined) =>
    host !== undefined && /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i.test(host);
  const hostAllowed =
    publicUrl !== undefined
      ? (host: string | undefined) => host === publicUrl.host || loopbackHost(host)
      : isLoopback(options.host)
        ? loopbackHost
        : undefined;
  const web = startWebServer({
    handler,
    source,
    forwards: createForwardProxy({
      stateBase: options.base,
      secureCookie: publicUrl?.protocol === "https:",
      ...(options.forwardProbe === undefined ? {} : { probe: options.forwardProbe }),
    }),
    ...(hostAllowed === undefined ? {} : { hostAllowed }),
    ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
    ...(options.keepAliveMs === undefined ? {} : { keepAliveMs: options.keepAliveMs }),
    ...(options.managerMcp === undefined
      ? {}
      : (() => {
          const managerMcp = options.managerMcp;
          return {
            mcp: {
              tokens,
              enabled: () => mcpSwitch.enabled(),
              // What the token allows is read again at every call: a change in the window applies at the next one.
              serverFor: (token: McpToken) =>
                managerMcp.serverFor({
                  snapshot: { rights: token.rights, projects: token.projects },
                  current: async () => {
                    const now = await tokens.get(token.id).catch(() => undefined);
                    return now === undefined
                      ? undefined
                      : { rights: now.rights, projects: now.projects };
                  },
                }),
              originAllowed: (origin: string, host: string | undefined) =>
                sameSite(origin, host, publicUrl),
              audit: (line: string) => audit(line),
            },
          };
        })()),
  });
  try {
    await new Promise<void>((resolve, reject) => {
      web.server.once("error", reject);
      web.server.listen(options.port, options.host, () => {
        web.server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    await web.close(0).catch(() => undefined);
    throw listenError(error, options.host, options.port);
  }
  const port = (() => {
    const a = web.server.address();
    return typeof a === "object" && a !== null ? a.port : options.port;
  })();
  const addresses = publicUrl ? [publicUrl.origin] : addressesOf(options.host, port);
  const main = addresses[0] ?? `http://127.0.0.1:${port}`;
  mainAddress = main;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await rememberAddress(dir, main);

  // After the address is up and the node's record is held (the caller took it before it started this): a second node
  // never gets here, so the socket of a running node is never judged by a node that is not the one.
  let local: Awaited<ReturnType<typeof bindNodeSocket>> | undefined;
  if (options.localSignIn !== undefined) {
    local = await bindNodeSocket(web.localServer, {
      base: options.base,
      ...(options.localSignIn.platform === undefined
        ? {}
        : { platform: options.localSignIn.platform }),
      ...(options.localSignIn.uid === undefined ? {} : { uid: options.localSignIn.uid }),
    });
  }

  const print = async () => {
    const ids = source.projects().map((p) => plain(p.id));
    io.out(
      `Kodel web UI for ${ids.length === 0 ? "no project yet" : ids.join(", ")}${source.node().demo ? " (sample data)" : ""}\n`,
    );
    for (const a of addresses) io.out(`  ${a}\n`);
    if (!isLoopback(options.host) && publicUrl?.protocol !== "https:") {
      io.err(
        "kodel: this address is not encrypted. Over Tailscale that is fine; on the open internet put a TLS proxy in front and pass --url https://... (docs/web.md)\n",
      );
    }
    if (options.managerMcp !== undefined && (await mcpSwitch.enabled())) {
      const count = (await tokens.list().catch(() => [])).length;
      io.out(
        `MCP (the node's manager): ${main}${NODE_MCP_PATH} · ${count === 0 ? "no token yet: make one in the window (MCP access) or with kodel web token add --name <client>" : `${count} token(s)`}\n`,
      );
    }
    if (local?.ok) io.out(`local sign-in: ${plain(local.path)}\n`);
    else if (local !== undefined) io.err(`kodel: local sign-in is off: ${plain(local.reason)}\n`);
    const paired = await devices.list();
    if (options.interactive ?? io.interactive) {
      // A new code each start, paired devices or not: a person at the terminal needs no second one for `kodel web pair`.
      if (paired.length > 0) io.out(`${paired.length} device(s) paired.\n`);
      await printPairing(io, devices, main);
    } else if (paired.length === 0) {
      io.out("No device is paired yet: run `kodel web pair` at a terminal.\n");
    }
  };
  let announced: Promise<void> | undefined;
  const announce = () => {
    announced ??= print();
    return announced;
  };
  if (options.announceLater !== true) await announce();

  return {
    url: main,
    ...(local?.ok ? { localSocket: local.path } : {}),
    announce,
    retireProject: (id, drainMs) => web.retireProject(id, drainMs),
    projectChanged: (id) => web.projectChanged(id),
    close: async (drainMs) => {
      await web.close(drainMs);
      if (local?.ok) local.close();
    },
  };
}
