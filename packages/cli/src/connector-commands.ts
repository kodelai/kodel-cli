/**
 * `kodel connector …` (TASK-YX58, `docs/connectors.md`): the node's catalog of MCP connectors, the person's approval
 * of each, and this project's grants. `ls`, `tools` and `doctor` only read, and `doctor` starts only what the person
 * approved; everything that changes what may run or what an agent may call is the person's (`requireHuman`).
 */

import { resolve } from "node:path";
import {
  type ConnectorPlace,
  connectorConfigHash,
  connectorPlace,
  connectorStatuses,
  grantConnector,
  inspectToolsPlugin,
  pluginConfigHash,
  revokeConnector,
  servedTools,
  setManagerConnectorGrant,
} from "@kodel-ai/local";
import {
  type CatalogEntry,
  type ConnectorInfo,
  type ConnectorTool,
  diffTools,
  engineToolNameProblem,
  KodelError,
  secretRefsOf,
} from "@kodel-ai/pipeline-core";
import { PLUGIN_VERSION_REF } from "@kodel-ai/pipeline-core/plugins";
import type { Command } from "commander";

/** The person's commands of `kodel connector` (`human-only.ts`); `ls`, `tools` and `doctor` are the agent's. */
export const CONNECTOR_HUMAN_COMMANDS = [
  "connector add",
  "connector rm",
  "connector approve",
  "connector unapprove",
  "connector grant",
  "connector revoke",
] as const;

export interface ConnectorContext {
  out(text: string): void;
  environment: Record<string, string | undefined>;
  root(): Promise<string>;
  /** The folder the command runs in, which a relative `--cwd` is of; the project's root when absent. */
  cwd?: string;
  fail(message: string): never;
  requireHuman(): void;
  mustConfirm(question: string): Promise<void>;
  now?(): Date;
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

const timeout = () => ({ signal: AbortSignal.timeout(120_000) });

const STATE_WORDS: Record<ConnectorInfo["facts"]["state"], string> = {
  ready: "ready",
  untrusted: "not approved",
  needs_secret: "needs a secret",
  needs_auth: "needs a sign-in",
  unavailable: "does not answer",
};

function stateWord(c: ConnectorInfo): string {
  const f = c.facts;
  if (f.grant === undefined) {
    return f.state === "ready" ? "not granted here" : `${STATE_WORDS[f.state]}, not granted here`;
  }
  return STATE_WORDS[f.state];
}

function transportLines(entry: CatalogEntry): string[] {
  const t = entry.transport;
  if (t.kind === "http") {
    return [
      `  url        ${t.url}`,
      ...Object.entries(t.headers ?? {}).map(([k, v]) => `  header     ${k}: ${v}`),
    ];
  }
  if (t.kind === "plugin") {
    return [
      `  plugin     ${t.from}`,
      ...Object.entries(t.options ?? {}).map(([k, v]) => `  option     ${k}=${JSON.stringify(v)}`),
    ];
  }
  return [
    `  command    ${t.command.join(" ")}`,
    ...(t.cwd === undefined ? [] : [`  in         ${t.cwd}`]),
    ...Object.entries(t.env ?? {}).map(([k, v]) => `  env        ${k}=${v}`),
  ];
}

const firstLine = (text: string | undefined) => (text ?? "").split("\n")[0]?.slice(0, 100) ?? "";

function toolLine(t: ConnectorTool): string {
  return `  ${t.name}${t.read_only === true ? "  (read-only)" : ""}${t.description ? `  ${firstLine(t.description)}` : ""}`;
}

export function registerConnectorCommands(program: Command, ctx: ConnectorContext): void {
  const place = async (): Promise<ConnectorPlace> =>
    connectorPlace(await ctx.root(), ctx.environment);
  const entryOf = async (p: ConnectorPlace, id: string): Promise<CatalogEntry> => {
    const entry = (await p.store.readCatalog()).connectors[id];
    if (entry === undefined)
      ctx.fail(`no connector "${id}" in the node's catalog (kodel connector ls)`);
    return entry;
  };
  const guard = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (e) {
      if (e instanceof KodelError) ctx.fail(e.message);
      throw e;
    }
  };

  const connector = program
    .command("connector")
    .description(
      "The node's MCP connectors: its catalog, the person's approvals, this project's grants (docs/connectors.md)",
    );

  connector
    .command("ls")
    .description("The connectors of the node's catalog and their state for this project")
    .option("--json", "as JSON")
    .action(async (opts: { json?: boolean }) => {
      const list = await guard(async () => connectorStatuses(await place()));
      if (opts.json) {
        ctx.out(`${JSON.stringify(list, null, 2)}\n`);
        return;
      }
      if (list.length === 0) {
        ctx.out("no connector in the node's catalog (a person adds one: kodel connector add)\n");
        return;
      }
      for (const c of list) {
        const grant =
          c.facts.grant === undefined
            ? ""
            : c.facts.grant === "all"
              ? "  granted: all"
              : `  granted: ${c.facts.grant.join(", ")}`;
        ctx.out(`${c.id}  ${c.transport}  ${stateWord(c)}${grant}\n`);
        if (c.facts.detail !== undefined) ctx.out(`  ${c.facts.detail}\n`);
      }
    });

  connector
    .command("tools <id>")
    .description("The tools of a connector this project's agents may call (approved and granted)")
    .action(async (id: string) => {
      const p = await place();
      const tools = await guard(() => p.source.tools(id, p.scope, timeout()));
      if (tools.length === 0)
        ctx.out(`no tool of "${id}" is approved and granted here (kodel connector ls)\n`);
      for (const t of tools) ctx.out(`${toolLine(t)}\n`);
    });

  connector
    .command("doctor [id]")
    .description(
      "Connect to each approved connector and compare its tools with what the person approved",
    )
    .action(async (id: string | undefined) => {
      const p = await place();
      const catalog = await guard(() => p.store.readCatalog());
      const ids = id === undefined ? Object.keys(catalog.connectors) : [id];
      if (id !== undefined && catalog.connectors[id] === undefined)
        ctx.fail(`no connector "${id}" in the node's catalog`);
      let bad = false;
      for (const cid of ids) {
        const entry = catalog.connectors[cid] as CatalogEntry;
        const approval = await p.store.readApproval(cid).catch(() => undefined);
        if (!(await p.store.fits(cid, entry, approval)) || approval === undefined) {
          bad = true;
          ctx.out(
            `${cid}  not approved as it stands: the person approves it: kodel connector approve ${cid}\n`,
          );
          continue;
        }
        try {
          const live = await p.source.probe(cid, p.scope, timeout());
          const diff = diffTools(approval.tools, live);
          // What a call reaches: approved, let through by the entry, and given by the server as it was approved.
          const served = servedTools(cid, entry, approval).filter(
            (t) => !diff.changed.includes(t.name) && !diff.removed.includes(t.name),
          ).length;
          ctx.out(`${cid}  answers; ${served} tool${served === 1 ? "" : "s"} served\n`);
          if (diff.changed.length + diff.added.length + diff.removed.length > 0) {
            bad = true;
            if (diff.changed.length)
              ctx.out(`  changed since the approval (not served): ${diff.changed.join(", ")}\n`);
            if (diff.added.length) ctx.out(`  new (not served): ${diff.added.join(", ")}\n`);
            if (diff.removed.length) ctx.out(`  gone: ${diff.removed.join(", ")}\n`);
            ctx.out(`  the person approves them: kodel connector approve ${cid}\n`);
          }
        } catch (e) {
          bad = true;
          ctx.out(`${cid}  ${e instanceof Error ? e.message : String(e)}\n`);
        }
      }
      if (bad) process.exitCode = 1;
    });

  connector
    .command("add <id> [command...]")
    .description(
      "Add a connector to the node's catalog: --url for an HTTP server, or the command after -- for a local one; never approves it",
    )
    .option("--url <url>", "an HTTP MCP server (Streamable HTTP, or SSE)")
    .option(
      "--plugin <folder>",
      "the folder of a plugin whose tools surface is the connector (your own tools), or a version of one developed on the node: plugin:<id>@v<N>",
    )
    .option("--option <name=value>", "an option of the plugin; repeat for more", collect)
    .option(
      "--header <name: value>",
      "a header of an HTTP server; a secret as ${secret:NAME}; repeat for more",
      collect,
    )
    .option(
      "--env <NAME=value>",
      "a variable of a local server; a secret as ${secret:NAME}; repeat for more",
      collect,
    )
    .option(
      "--cwd <folder>",
      "where a local server starts (its own folder under the state base without it)",
    )
    .option("--title <text>", "a title for people")
    .option("--timeout <s>", "seconds one call may take (60 without it)")
    .option("--allow <mask>", "serve at most the tools this mask matches; repeat for more", collect)
    .action(
      async (
        id: string,
        command: string[],
        opts: Record<string, string | string[] | undefined>,
      ) => {
        ctx.requireHuman();
        const url = typeof opts.url === "string" ? opts.url : undefined;
        const plugin = typeof opts.plugin === "string" ? opts.plugin : undefined;
        if (
          [url !== undefined, command.length > 0, plugin !== undefined].filter(Boolean).length !== 1
        ) {
          ctx.fail(
            "give one of --url <url>, --plugin <folder> or the command of a local server after --",
          );
        }
        const options = Object.fromEntries(
          ((opts.option as string[] | undefined) ?? []).map((pair) => {
            const at = pair.indexOf("=");
            if (at < 1) ctx.fail(`--option takes name=value, not "${pair}"`);
            const raw = pair.slice(at + 1);
            let value: unknown = raw;
            try {
              value = /^(\[|\{|true$|false$|-?\d)/.test(raw) ? JSON.parse(raw) : raw;
            } catch {
              value = raw;
            }
            return [pair.slice(0, at), value];
          }),
        );
        if (plugin === undefined && Object.keys(options).length > 0)
          ctx.fail("--option is for a plugin");
        const pairs = (list: string[] | undefined, sep: string, flag: string) =>
          Object.fromEntries(
            (list ?? []).map((pair) => {
              const at = pair.indexOf(sep);
              if (at < 1) ctx.fail(`${flag} takes name${sep.trim()}value, not "${pair}"`);
              return [pair.slice(0, at).trim(), pair.slice(at + sep.length).trim()];
            }),
          );
        const headers = pairs(opts.header as string[] | undefined, ":", "--header");
        const env = pairs(opts.env as string[] | undefined, "=", "--env");
        if (url !== undefined && Object.keys(env).length > 0)
          ctx.fail("--env is for a local server");
        if (url === undefined && Object.keys(headers).length > 0)
          ctx.fail("--header is for an HTTP server");
        const seconds = opts.timeout === undefined ? undefined : Number(opts.timeout);
        if (seconds !== undefined && !Number.isInteger(seconds))
          ctx.fail("--timeout takes whole seconds");
        const entry: CatalogEntry = {
          ...(typeof opts.title === "string" ? { title: opts.title } : {}),
          transport:
            plugin !== undefined
              ? {
                  kind: "plugin",
                  from:
                    plugin.startsWith("~/") || PLUGIN_VERSION_REF.test(plugin)
                      ? plugin
                      : resolve(plugin),
                  ...(Object.keys(options).length ? { options } : {}),
                }
              : url !== undefined
                ? { kind: "http", url, ...(Object.keys(headers).length ? { headers } : {}) }
                : {
                    kind: "stdio",
                    command,
                    ...(Object.keys(env).length ? { env } : {}),
                    // Kept absolute: the server starts later, from the node, not from this folder.
                    ...(typeof opts.cwd === "string"
                      ? { cwd: resolve(ctx.cwd ?? (await ctx.root()), opts.cwd) }
                      : {}),
                  },
          ...(seconds === undefined ? {} : { timeout_s: seconds }),
          ...(Array.isArray(opts.allow) && opts.allow.length > 0
            ? { tools: { allow: opts.allow } }
            : {}),
        };
        const p = await place();
        await guard(() => p.store.put(id, entry));
        const secrets =
          entry.transport.kind === "plugin"
            ? await guard(async () => p.store.secretNames(id, entry))
            : secretRefsOf(entry);
        ctx.out(
          `added ${id} to the node's catalog; it serves nothing until you approve it: kodel connector approve ${id}\n`,
        );
        if (secrets.length > 0)
          ctx.out(
            `it reads the secrets ${secrets.join(", ")}: kodel secret set ${secrets[0]} (--node for every project)\n`,
          );
      },
    );

  connector
    .command("rm <id>")
    .description(
      "Remove a connector from the node's catalog, with its approval (grants that name it serve nothing)",
    )
    .action(async (id: string) => {
      ctx.requireHuman();
      const p = await place();
      await entryOf(p, id);
      await ctx.mustConfirm(`Remove connector "${id}" from the node's catalog, for every project?`);
      await guard(() => p.store.remove(id));
      ctx.out(`removed ${id}\n`);
    });

  connector
    .command("approve <id>")
    .description(
      "Look at a connector and its tools as they are now, and approve them: a local server is started to list them",
    )
    .action(async (id: string) => {
      ctx.requireHuman();
      const p = await place();
      const entry = await entryOf(p, id);
      // A plugin is read once: what is shown is what the approval pins.
      const t = entry.transport;
      const inspected =
        t.kind === "plugin"
          ? await guard(() => inspectToolsPlugin(id, t, p.store.base))
          : undefined;
      const config =
        inspected === undefined ? connectorConfigHash(entry) : pluginConfigHash(entry, inspected);
      const before = await p.store.readApproval(id).catch(() => undefined);
      ctx.out(`${id}${entry.title ? `  ${entry.title}` : ""}  ${entry.transport.kind}\n`);
      for (const line of transportLines(entry)) ctx.out(`${line}\n`);
      if (inspected !== undefined) {
        // What the plugin's code may read and where it says it talks: the person approves that too.
        const m = inspected.manifest;
        ctx.out(
          `  reads      ${m.env.length === 0 ? "no variable" : `${m.env.join(", ")} (secrets of the project or the node)`}\n`,
        );
        ctx.out(`  talks to   ${m.network.length === 0 ? "no host" : m.network.join(", ")}\n`);
      }
      if (before !== undefined && before.config !== config) {
        ctx.out("  changed since the last approval: how it is reached\n");
      }
      if (entry.transport.kind === "stdio") {
        await ctx.mustConfirm(
          `Start "${entry.transport.command.join(" ")}" on this machine, with the variables above, to list its tools?`,
        );
      }
      const live = await guard(() => p.source.probe(id, p.scope, timeout()));
      const diff = before === undefined ? undefined : diffTools(before.tools, live);
      ctx.out(`tools (${live.length}):\n`);
      for (const t of live) {
        const mark =
          diff === undefined
            ? ""
            : diff.added.includes(t.name)
              ? "  [new]"
              : diff.changed.includes(t.name)
                ? "  [changed]"
                : "";
        ctx.out(`${toolLine(t)}${mark}\n`);
        const problem = engineToolNameProblem(id, t.name);
        if (problem !== undefined) ctx.out(`    not served: ${problem}\n`);
      }
      if (diff !== undefined && diff.removed.length > 0)
        ctx.out(`  gone since the last approval: ${diff.removed.join(", ")}\n`);
      if (entry.tools?.allow !== undefined)
        ctx.out(`served at most: ${entry.tools.allow.join(", ")}\n`);
      await ctx.mustConfirm(`Approve connector "${id}" with these ${live.length} tools?`);
      await guard(() =>
        p.store.approve(
          id,
          { config, tools: live },
          { kind: "terminal" },
          ctx.now?.() ?? new Date(),
        ),
      );
      ctx.out(
        `approved. A project's agents call it once the project has a grant: kodel connector grant ${id}\n`,
      );
    });

  connector
    .command("unapprove <id>")
    .description("Withdraw the approval of a connector: it stays in the catalog and serves nothing")
    .action(async (id: string) => {
      ctx.requireHuman();
      const p = await place();
      await ctx.mustConfirm(`Stop serving connector "${id}" to every project?`);
      const removed = await guard(() => p.store.unapprove(id));
      ctx.out(removed ? `${id} is no longer approved\n` : `${id} was not approved\n`);
    });

  connector
    .command("grant <id>")
    .description(
      "Let this project's agents (or with --manager the node's manager) call a connector of the catalog: every approved tool, or those the masks match",
    )
    .option("--tools <mask>", "a tool name or mask (get_*); repeat for more", collect)
    .option(
      "--manager",
      "grant it to the node's manager sessions (manager.connectors of the registry)",
    )
    .action(async (id: string, opts: { tools?: string[]; manager?: boolean }) => {
      ctx.requireHuman();
      const p = await place();
      const grant = opts.tools?.length ? { tools: opts.tools } : {};
      if (opts.manager === true) {
        if ((await p.store.readCatalog()).connectors[id] === undefined) {
          ctx.fail(`no connector "${id}" in the node's catalog (kodel connector ls)`);
        }
        await guard(() => setManagerConnectorGrant(p.base, id, grant));
      } else {
        await guard(() => grantConnector(p, id, grant));
      }
      ctx.out(
        `granted ${id} to ${opts.manager === true ? "the node's manager" : "this project"}${opts.tools?.length ? `: ${opts.tools.join(", ")}` : ""}\n`,
      );
    });

  connector
    .command("revoke <id>")
    .description(
      "Take a connector away from this project's agents (or with --manager from the node's manager)",
    )
    .option("--manager", "take it from the node's manager sessions")
    .action(async (id: string, opts: { manager?: boolean }) => {
      ctx.requireHuman();
      const p = await place();
      if (opts.manager === true) {
        await guard(() => setManagerConnectorGrant(p.base, id, undefined));
        ctx.out(`revoked ${id} from the node's manager\n`);
        return;
      }
      const removed = await guard(async () => revokeConnector(p, id));
      ctx.out(removed ? `revoked ${id}\n` : `${id} was not granted to this project\n`);
    });
}
