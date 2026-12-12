/**
 * `kodel plugin …` (TASK-PC62, docs/plans/plugin_design.md, "Commands"). `ls` and `doctor` only read
 * and run only trusted code; everything that changes what runs or what a plugin may do is the
 * person's (`requireHuman`): `add`, `update`, `rm`, `secret`, `trust`, `untrust`.
 */

import { join, resolve } from "node:path";
import {
  acceptDevPlugin,
  addPluginSource,
  createDevPlugin,
  devPaths,
  devPluginIds,
  hashTree,
  listVersions,
  NodeSecrets,
  type PluginPlace,
  type PluginStatus,
  pluginDoctor,
  pluginPlace,
  pluginStatuses,
  readProjectSettings,
  removePluginSource,
  resolveBase,
  restoreDevPlugin,
  type SourcePolicyView,
  setTaskSourcePolicies,
  snapshotDevPlugin,
  sourcePolicyViews,
  trustPluginSource,
  tryPluginTool,
  untrustPluginSource,
  writeToolsPlugin,
} from "@kodel-ai/local";
import { autostartText, KodelError, type SourceAutostart } from "@kodel-ai/pipeline-core";
import { parseFrom, type TrustSummary } from "@kodel-ai/pipeline-core/plugins";
import type { Command } from "commander";

/** The person's commands of `kodel plugin` (`human-only.ts`); `ls` and `doctor` are the agent's. */
export const PLUGIN_HUMAN_COMMANDS = [
  "plugin add",
  "plugin update",
  "plugin rm",
  "secret set",
  "secret rm",
  "plugin trust",
  "plugin untrust",
  "plugin policy",
  "plugin accept",
  "plugin dev new",
  "plugin dev restore",
] as const;

export interface PluginContext {
  out(text: string): void;
  environment: Record<string, string | undefined>;
  root(): Promise<string>;
  fail(message: string): never;
  requireHuman(): void;
  mustConfirm(question: string): Promise<void>;
  readStdin?(): Promise<string>;
  /** One line typed at a terminal, not echoed; given only when stdin is a terminal. */
  readSecretLine?(question: string): Promise<string | undefined>;
  now?(): Date;
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

function optionsOf(
  pairs: string[] | undefined,
  fail: (m: string) => never,
): Record<string, unknown> | undefined {
  if (!pairs || pairs.length === 0) return undefined;
  const out: Record<string, unknown> = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at < 1) fail(`--option takes name=value, not "${pair}"`);
    const name = pair.slice(0, at);
    const raw = pair.slice(at + 1);
    // JSON for lists, numbers and flags; anything else is text.
    let value: unknown = raw;
    if (/^(\[|\{|true$|false$|-?\d)/.test(raw)) {
      try {
        value = JSON.parse(raw);
      } catch {
        value = raw;
      }
    }
    out[name] = value;
  }
  return out;
}

const policy = (v: unknown, fail: (m: string) => never) => {
  if (v === undefined) return undefined;
  if (v === "off" || v === "person" || v === "agent") return v;
  return fail(`a policy is off, person or agent, not "${String(v)}"`);
};

/** The node's sign-ins a plugin asks for, as a person reads them before trusting. */
const credentialText = (names: readonly string[]): string =>
  names
    .map((n) =>
      n === "github" ? "the node's GitHub sign-in (every repository that account reaches)" : n,
    )
    .join(", ");

/** What a person reads before trusting: the same lines the window shows. */
export function summaryText(s: TrustSummary): string {
  const lines = [
    `${s.plugin} ${s.version}  from ${s.from}`,
    `  provides   ${s.surfaces.join(", ")}${s.capabilities?.length ? ` (${s.capabilities.join(", ")})` : ""}`,
    `  reads      ${s.reads.join(", ") || "no variable"}`,
    ...(s.credentials.length > 0 ? [`  signs in   ${credentialText(s.credentials)}`] : []),
    `  talks to   ${s.talks_to.join(", ") || "no host declared"}`,
    `  receives   ${s.receives.join("; ") || "-"}`,
    `  source     ${Object.entries(s.source)
      .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(",") || "-" : String(v)}`)
      .join(" ")}`,
    `  options    ${
      Object.entries(s.options)
        .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join(" ") || "-"
    }`,
    `  code       sha256 ${s.hashes.tree.slice(0, 4)}…${s.hashes.tree.slice(-4)} (${s.files} files, ${Math.ceil(s.bytes / 1024)} KB)`,
  ];
  return `${lines.join("\n")}\n`;
}

/** The policies of a source in one line. */
function policyLine(v: SourcePolicyView): string {
  const p = v.policies;
  return `${v.name}  create ${p.create}  transition ${p.transition}  autostart ${autostartText(p.autostart)}${p.from === "settings" ? "  (from the settings, not yet set on the node)" : ""}\n`;
}

function statusLine(s: PluginStatus): string {
  const state =
    s.state === "changed"
      ? `changed (${(s.changed ?? []).join(", ")})`
      : s.state === "broken"
        ? `broken: ${s.problem?.message}`
        : s.state;
  const missing = Object.entries(s.secrets ?? {})
    .filter(([, set]) => !set)
    .map(([n]) => n);
  return `${s.id}  ${s.summary?.version ?? "?"}  ${state}${missing.length ? `  secrets not set: ${missing.join(", ")}` : ""}\n  from ${s.from}\n`;
}

/** The files added, removed and changed since the copy the person trusted last. */
async function codeDiff(place: PluginPlace, s: PluginStatus): Promise<string[]> {
  // A bundled plugin's record pins its source only (`config`): its code is kodel's and has no trusted copy.
  if (!s.record || !s.summary || !(s.changed ?? []).includes("code")) return [];
  if (s.record.hashes.tree === s.summary.hashes.tree) return [];
  try {
    const old = await hashTree(place.store.verifiedDir(s.record.hashes.tree));
    const dir = place.store.sourceDir(s.id, parseFrom(s.from));
    const now = await hashTree(dir);
    const before = new Map(old.files.map((f) => [f.path, f.sha256]));
    const after = new Map(now.files.map((f) => [f.path, f.sha256]));
    const out: string[] = [];
    for (const [p, h] of after) {
      if (!before.has(p)) out.push(`+ ${p}`);
      else if (before.get(p) !== h) out.push(`~ ${p}`);
    }
    for (const p of before.keys()) if (!after.has(p)) out.push(`- ${p}`);
    return out.sort((a, b) => a.slice(2).localeCompare(b.slice(2)));
  } catch {
    return ["(the copy trusted last is gone; the whole plugin is new to this trust)"];
  }
}

/**
 * Whether `kodel plugin add` reads its source as a place on this machine (a folder, or a plugin bundled with kodel,
 * `builtin:github`) rather than a git url.
 */
export function isLocalPluginSource(source: string): boolean {
  return source.startsWith("/") || source.startsWith("~/") || source.startsWith("builtin:");
}

export function registerPluginCommands(program: Command, ctx: PluginContext): void {
  const place = async () => pluginPlace(await ctx.root(), ctx.environment);
  const find = async (p: PluginPlace, id: string): Promise<PluginStatus> => {
    const s = (await pluginStatuses(p)).find((x) => x.id === id);
    if (!s) ctx.fail(`no task source of this project is the plugin "${id}" (kodel plugin ls)`);
    return s;
  };

  const plugin = program
    .command("plugin")
    .description(
      "The plugins of this project: a tracker plugin as a task source (docs/plans/plugin_design.md)",
    );

  plugin
    .command("ls")
    .description(
      "The plugin sources of this project: trusted or not, what changed, which secrets are set",
    )
    .option("--json", "the statuses as JSON")
    .action(async (opts: { json?: boolean }) => {
      const statuses = await pluginStatuses(await place());
      if (opts.json) {
        ctx.out(`${JSON.stringify(statuses, null, 2)}\n`);
        return;
      }
      if (statuses.length === 0) {
        ctx.out(
          "no plugin source in this project (a person adds one: kodel plugin add, or the project's settings in the window)\n",
        );
        return;
      }
      for (const s of statuses) ctx.out(statusLine(s));
    });

  plugin
    .command("doctor [id]")
    .description(
      "Check each plugin source: trust, options, secrets, the node's sign-in, and its tracker's own verify",
    )
    .option("--json", "the report as JSON (what the window's banner reads)")
    .action(async (id: string | undefined, opts: { json?: boolean }) => {
      const p = await place();
      const report = await pluginDoctor(p, {
        ...(id === undefined ? {} : { id }),
        env: ctx.environment,
      });
      if (id !== undefined && report.plugins.length === 0)
        ctx.fail(`no task source of this project is the plugin "${id}"`);
      if (opts.json) {
        ctx.out(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        const statuses = await pluginStatuses(p);
        for (const entry of report.plugins) {
          const s = statuses.find((x) => x.id === entry.id);
          if (s) ctx.out(statusLine(s));
          for (const problem of entry.problems) {
            if (problem.kind === "broken" || problem.kind === "secrets") continue; // said by the status line
            const fix = problem.command === undefined ? "" : `: ${problem.command}`;
            ctx.out(
              problem.kind === "verify"
                ? `  verify: ${problem.message}\n`
                : `  ${problem.message}${problem.kind === "untrusted" ? `; the person turns it on${fix}` : fix}\n`,
            );
          }
          if (entry.verified === true) ctx.out("  verify: ok\n");
        }
      }
      if (!report.ok) process.exitCode = 1;
    });

  plugin
    .command("policy [source]")
    .description(
      "Who may create and move the tasks of a task source, and which of them the node starts on its own (kept by the node; a change never resets trust)",
    )
    .option("--create <policy>", "who may create tasks there: off, person or agent")
    .option("--transition <policy>", "who may move their status: off, person or agent")
    .option(
      "--autostart <which>",
      "which tasks the node starts on its own: off, all, or labels (comma-separated) for a condition",
    )
    .option("--match <any|all>", "with labels: a task carries any of them (the default) or all")
    .option("--status <status>", "with labels: and it has this status")
    .action(
      async (
        name: string | undefined,
        opts: {
          create?: string;
          transition?: string;
          autostart?: string;
          match?: string;
          status?: string;
        },
      ) => {
        const changing =
          opts.create !== undefined ||
          opts.transition !== undefined ||
          opts.autostart !== undefined;
        // Only a change is the person's; the policies as they are are read by anyone.
        if (changing) ctx.requireHuman();
        const p = await place();
        if (!changing) {
          if (opts.match !== undefined || opts.status !== undefined)
            ctx.fail("--match and --status go with --autostart <labels>");
          const views = (await sourcePolicyViews(p)).filter(
            (v) => name === undefined || v.name === name,
          );
          if (name !== undefined && views.length === 0)
            ctx.fail(`no task source of this project is named "${name}"`);
          for (const v of views) ctx.out(policyLine(v));
          return;
        }
        if (name === undefined) ctx.fail("name the task source: kodel plugin policy <source> …");
        let autostart: SourceAutostart | undefined;
        if (opts.autostart === "off" || opts.autostart === "all") {
          if (opts.match !== undefined || opts.status !== undefined)
            ctx.fail("--match and --status go with --autostart <labels>");
          autostart = opts.autostart;
        } else if (opts.autostart !== undefined) {
          const labels = opts.autostart
            .split(",")
            .map((l) => l.trim())
            .filter((l) => l !== "");
          if (opts.match !== undefined && opts.match !== "any" && opts.match !== "all")
            ctx.fail(`--match is any or all, not "${opts.match}"`);
          autostart = {
            labels,
            match: opts.match === "all" ? "all" : "any",
            ...(opts.status === undefined ? {} : { status: opts.status }),
          };
        }
        try {
          const view = await setTaskSourcePolicies(
            p,
            name,
            {
              ...(opts.create === undefined ? {} : { create: opts.create }),
              ...(opts.transition === undefined ? {} : { transition: opts.transition }),
              ...(autostart === undefined ? {} : { autostart }),
            },
            "terminal",
            ctx.now?.() ?? new Date(),
          );
          ctx.out(policyLine(view));
          ctx.out("kept by the node; the trust of the source is unchanged\n");
        } catch (e) {
          if (e instanceof KodelError) ctx.fail(e.message);
          throw e;
        }
      },
    );

  plugin
    .command("new <id>")
    .description(
      "Write a new plugin of tools to start from (one tool, hello): into .kodel/plugins/<id> of this project, or --dir; it runs and trusts nothing",
    )
    .option("--tools", "a plugin of tools an agent may call (the one kind this command writes)")
    .option("--dir <folder>", "where to write it (a folder that does not exist or is empty)")
    .option("--description <text>", "one line on what its tools are for")
    .action(async (id: string, opts: { tools?: boolean; dir?: string; description?: string }) => {
      if (opts.tools !== true)
        ctx.fail("give --tools: a plugin of tools is the kind this command writes");
      const dir =
        opts.dir === undefined
          ? join(await ctx.root(), ".kodel", "plugins", id)
          : resolve(opts.dir);
      let files: string[];
      try {
        files = await writeToolsPlugin(dir, id, opts.description);
      } catch (e) {
        if (e instanceof KodelError) ctx.fail(e.message);
        throw e;
      }
      ctx.out(
        `wrote ${files.join(", ")} in ${dir}\ntry it: kodel plugin test ${dir} --tool hello --args '{"name":"Ann"}'\nturn it on (the person): kodel connector add ${id} --plugin ${dir}, then approve and grant it\n`,
      );
    });

  plugin
    .command("test <folder>")
    .description(
      "Call one tool of a plugin folder as it is, untrusted: nothing is approved or recorded; the variables it reads come from this environment or --env-file",
    )
    .requiredOption("--tool <name>", "the tool to call")
    .option("--args <json>", "its arguments, as a JSON object", "{}")
    .option("--option <name=value>", "an option of the plugin; repeat for more", collect)
    .option(
      "--env-file <file>",
      "NAME=value lines for the variables its manifest declares (test values)",
    )
    .option("--json", "print the answer as JSON")
    .action(
      async (
        folder: string,
        opts: { tool: string; args: string; option?: string[]; envFile?: string; json?: boolean },
      ) => {
        let args: unknown;
        try {
          args = JSON.parse(opts.args);
        } catch {
          ctx.fail("--args takes a JSON object");
        }
        if (args === null || typeof args !== "object" || Array.isArray(args))
          ctx.fail("--args takes a JSON object");
        const env: Record<string, string> = {};
        for (const [k, v] of Object.entries(ctx.environment)) if (v !== undefined) env[k] = v;
        if (opts.envFile !== undefined) {
          const { readFile } = await import("node:fs/promises");
          for (const line of (await readFile(opts.envFile, "utf8")).split("\n")) {
            const at = line.indexOf("=");
            if (at > 0 && !line.trimStart().startsWith("#"))
              env[line.slice(0, at).trim()] = line.slice(at + 1).trim();
          }
        }
        let tried: Awaited<ReturnType<typeof tryPluginTool>>;
        try {
          tried = await tryPluginTool({
            folder: resolve(folder),
            tool: opts.tool,
            args: args as Record<string, unknown>,
            ...(() => {
              const o = optionsOf(opts.option, ctx.fail);
              return o ? { options: o } : {};
            })(),
            env,
            hostEnv: ctx.environment,
          });
        } catch (e) {
          if (e instanceof KodelError) ctx.fail(e.message);
          throw e;
        }
        if (opts.json) {
          ctx.out(`${JSON.stringify(tried, null, 2)}\n`);
        } else {
          for (const line of tried.log) ctx.out(`log  ${line}\n`);
          if (tried.ok) {
            const parts = (tried.result?.content ?? []) as { type?: string; text?: string }[];
            const text = parts
              .map((p) => (p.type === "text" ? p.text : JSON.stringify(p)))
              .join("\n");
            ctx.out(`${tried.result?.isError ? "error" : "ok"} in ${tried.ms} ms\n${text}\n`);
          } else {
            ctx.out(`failed in ${tried.ms} ms: ${tried.problem}\n`);
          }
        }
        if (!tried.ok) ctx.fail(`the tool did not answer: ${tried.problem ?? "unknown"}`);
        if (tried.result?.isError === true) ctx.fail("the tool answered with an error");
      },
    );

  plugin
    .command("add <source>")
    .description(
      "Add a tracker plugin as a task source: a git url (with --ref) or a folder on this machine; never trusts it",
    )
    .option(
      "--prefix <PREFIX>",
      "the part of the tracker's keys before the dash (ABC of ABC-12); GH for GitHub, else made from the plugin id",
    )
    .option(
      "--ref <ref>",
      "for a git url: the branch, tag or commit (the remote's default branch without it)",
      "HEAD",
    )
    .option("--path <folder>", "for a git url: the plugin's folder inside the repository")
    .option("--name <name>", "the name of the source (its plugin id without it)")
    .option("--option <name=value>", "an option of the plugin; repeat for more", collect)
    .option(
      "--create <policy>",
      "who may create tasks there: off, person or agent (off without it)",
    )
    .option(
      "--transition <policy>",
      "who may move their status: off, person or agent (off without it)",
    )
    .action(async (source: string, opts: Record<string, string | string[] | undefined>) => {
      ctx.requireHuman();
      const fail = ctx.fail;
      const status = await addPluginSource(await place(), {
        ...(isLocalPluginSource(source)
          ? { folder: source }
          : {
              git: {
                url: source,
                ref: String(opts.ref ?? "HEAD"),
                ...(typeof opts.path === "string" ? { subdir: opts.path } : {}),
              },
            }),
        ...(typeof opts.prefix === "string" ? { prefix: opts.prefix } : {}),
        ...(typeof opts.name === "string" ? { name: opts.name } : {}),
        ...(() => {
          const o = optionsOf(opts.option as string[] | undefined, fail);
          return o ? { options: o } : {};
        })(),
        ...(() => {
          const c = policy(opts.create, fail);
          return c ? { create: c } : {};
        })(),
        ...(() => {
          const t = policy(opts.transition, fail);
          return t ? { transition: t } : {};
        })(),
      });
      if (status.summary) ctx.out(summaryText(status.summary));
      const missing = Object.entries(status.secrets ?? {})
        .filter(([, set]) => !set)
        .map(([n]) => n);
      ctx.out(
        status.state === "untrusted"
          ? `added as a task source; nothing of it runs until you trust it: kodel plugin trust ${status.id}\n`
          : "added as a task source\n",
      );
      if (missing.length > 0) ctx.out(`set its secrets first: kodel secret set ${missing[0]}\n`);
    });

  plugin
    .command("update <id>")
    .description(
      "Fetch another commit of a git plugin source (the same ref's latest without --ref); never trusts it",
    )
    .option("--ref <ref>", "the branch, tag or commit", "HEAD")
    .action(async (id: string, opts: { ref: string }) => {
      ctx.requireHuman();
      const p = await place();
      const s = await find(p, id);
      const from = parseFrom(s.from);
      if (from.kind !== "git")
        ctx.fail(`plugin "${id}" comes from a folder; change the folder, then trust it again`);
      const settings = await readProjectSettings(p.home);
      const entry = settings.tasks.sources.find((x) => x.kind === `plugin:${id}`);
      const status = await addPluginSource(p, {
        git: { url: from.url, ref: opts.ref, ...(from.subdir ? { subdir: from.subdir } : {}) },
        prefix: entry?.prefix ?? ctx.fail(`the source of "${id}" has no prefix`),
      });
      ctx.out(
        status.state === "trusted"
          ? `${id} is at the same commit; nothing to trust\n`
          : `${id} now at ${status.from}; trust it again: kodel plugin trust ${id}\n`,
      );
    });

  plugin
    .command("rm <id>")
    .description("Remove a plugin source with its trust (the project's secrets stay)")
    .action(async (id: string) => {
      ctx.requireHuman();
      await ctx.mustConfirm(`Remove the task source of plugin "${id}" and its trust?`);
      await removePluginSource(await place(), id);
      ctx.out(`removed ${id}\n`);
    });

  registerDevCommands(plugin, ctx);

  plugin
    .command("trust <id>")
    .description(
      "Turn a plugin source on: shows what it reads, where it talks and what changed, then asks",
    )
    .action(async (id: string) => {
      ctx.requireHuman();
      const p = await place();
      const s = await find(p, id);
      if (s.state === "broken") ctx.fail(`plugin "${id}" cannot be used: ${s.problem?.message}`);
      if (s.state === "trusted") {
        ctx.out(`${id} is trusted as it is\n`);
        return;
      }
      if (!s.summary) ctx.fail(`plugin "${id}" cannot be read`);
      ctx.out(summaryText(s.summary));
      if (s.state === "changed") {
        ctx.out(`  changed since the last trust: ${(s.changed ?? []).join(", ")}\n`);
        for (const line of await codeDiff(p, s)) ctx.out(`    ${line}\n`);
      }
      await ctx.mustConfirm(`Run this plugin for this project?`);
      try {
        await trustPluginSource(
          p,
          id,
          { kind: "terminal" },
          ctx.now?.() ?? new Date(),
          s.summary.hashes,
        );
      } catch (e) {
        if (e instanceof KodelError) ctx.fail(e.message);
        throw e;
      }
      ctx.out(
        "trusted. The node picks it up now; reconnect the agent's MCP server (Claude Code: /mcp) to use it there.\n",
      );
    });

  plugin
    .command("untrust <id>")
    .description("Turn a plugin source off: removes its trust record")
    .action(async (id: string) => {
      ctx.requireHuman();
      await ctx.mustConfirm(`Stop running plugin "${id}" for this project?`);
      const removed = await untrustPluginSource(await place(), id);
      ctx.out(removed ? `${id} is no longer trusted\n` : `${id} was not trusted\n`);
    });

  const secretsOf = async (node: boolean | undefined) => {
    const p = await place();
    return node ? new NodeSecrets(p.base) : p.secrets;
  };
  const secret = program
    .command("secret")
    .description(
      "The project's secrets, kept by the node (values are never shown; docs/plugins.md)",
    );
  secret
    .command("ls")
    .description(
      "The project's secrets: name, who set it and when, its expiry, whether agents get it",
    )
    .option("--node", "the node's secrets (for connectors of every project) instead")
    .action(async (opts: { node?: boolean }) => {
      const list = await (await secretsOf(opts.node)).list();
      if (list.length === 0) ctx.out("no secret\n");
      for (const s of list) {
        const when = new Date(s.set_at).toISOString().slice(0, 10);
        const expires =
          s.expires_at === undefined
            ? ""
            : `  expires ${new Date(s.expires_at).toISOString().slice(0, 10)}`;
        ctx.out(
          `${s.name}  set by ${s.set_by} on ${when}${expires}${s.agents ? "  agents" : ""}\n`,
        );
      }
    });
  secret
    .command("set <NAME>")
    .description(
      "Set a secret of the project; the value is asked at the terminal (not shown) or read from piped stdin, never from an argument",
    )
    .option("--agents", "give it to the project's agents and to the command steps of its runs")
    .option("--no-agents", "keep it from them")
    .option("--expires <date>", "when it stops working (YYYY-MM-DD), for the window's warning")
    .option("--node", "a secret of the node, for connectors of every project (docs/connectors.md)")
    .action(async (name: string, opts: { agents?: boolean; expires?: string; node?: boolean }) => {
      ctx.requireHuman();
      if (opts.node && opts.agents) ctx.fail("a secret of the node is never given to agents");
      let value: string;
      if (ctx.readSecretLine) {
        // At a terminal: one line, not shown, ended by Enter.
        const typed = await ctx.readSecretLine(`Value of ${name} (not shown): `);
        if (typed === undefined) ctx.fail("no value was given");
        value = typed;
      } else {
        // Piped: everything up to the end of the input.
        if (!ctx.readStdin) ctx.fail("cannot read the value: no input");
        value = (await ctx.readStdin()).replace(/\r?\n$/, "");
      }
      if (value === "") ctx.fail("no value was given");
      let expires: number | undefined;
      if (opts.expires !== undefined) {
        expires = Date.parse(`${opts.expires}T00:00:00Z`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.expires) || Number.isNaN(expires)) {
          ctx.fail(`--expires takes a date as YYYY-MM-DD, not "${opts.expires}"`);
        }
      }
      const shown = await (await secretsOf(opts.node)).set(name, {
        value,
        ...(expires === undefined ? {} : { expires_at: expires }),
        ...(opts.agents === undefined ? {} : { agents: opts.agents }),
        by: "local",
        at: (ctx.now?.() ?? new Date()).getTime(),
      });
      ctx.out(
        `${name} is set${shown.agents ? "; the project's agents get it" : ""}. A running node takes it at its next change of a plugin or a secret, or its next start.\n`,
      );
    });
  secret
    .command("rm <NAME>")
    .description("Remove a secret of the project")
    .option("--node", "a secret of the node instead")
    .action(async (name: string, opts: { node?: boolean }) => {
      ctx.requireHuman();
      const removed = await (await secretsOf(opts.node)).remove(name);
      ctx.out(removed ? `${name} is removed\n` : `${name} was not set\n`);
    });
}

const versionOf = (value: string, fail: (m: string) => never): number => {
  const m = /^v?([1-9][0-9]{0,5})$/.exec(value);
  return m === null ? fail(`a version is v<N>, not "${value}"`) : Number(m[1]);
};

/**
 * Plugins developed on the node (TASK-YX58, `docs/plugins.md`, "Developing a plugin on the node"): `dev ls`, `diff`
 * and `versions` only read and are the agent's; `dev new`, `accept` and `dev restore` are the person's.
 */
function registerDevCommands(plugin: Command, ctx: PluginContext): void {
  const base = () => resolveBase(ctx.environment);
  const guard = async <T>(f: () => Promise<T>): Promise<T> => {
    try {
      return await f();
    } catch (e) {
      if (e instanceof KodelError) ctx.fail(e.message);
      throw e;
    }
  };
  const dev = plugin
    .command("dev")
    .description(
      "Plugins developed on this node: a working folder an agent writes with you, and the versions you accept",
    );

  dev
    .command("new <id>")
    .description(
      "Start a plugin to develop on this node: its working folder (a plugin of tools with one tool, or --from a plugin folder) and its repository",
    )
    .option("--from <folder>", "a plugin folder to start from: its files are copied")
    .option("--description <text>", "one line on what it is for")
    .action(async (id: string, opts: { from?: string; description?: string }) => {
      ctx.requireHuman();
      const made = await guard(() =>
        createDevPlugin(base(), id, {
          ...(opts.from === undefined ? {} : { from: resolve(opts.from) }),
          ...(opts.description === undefined ? {} : { description: opts.description }),
        }),
      );
      ctx.out(
        `started ${id} in ${made.work}\nwhen it does what it should: kodel plugin diff ${id}, then kodel plugin accept ${id}\n`,
      );
    });

  dev
    .command("ls")
    .description(
      "The plugins developed on this node: their last version, and whether the folder changed since",
    )
    .option("--json", "print them as JSON")
    .action(async (opts: { json?: boolean }) => {
      const b = base();
      const rows: { id: string; work: string; last?: number; changed: number | null }[] = [];
      for (const id of await devPluginIds(b)) {
        const last = (await listVersions(b, id)).at(-1);
        let changed: number | null = null;
        try {
          const snap = await snapshotDevPlugin(b, id);
          changed = snap.changes.length;
          await snap.dispose();
        } catch {
          changed = null;
        }
        rows.push({
          id,
          work: devPaths(b, id).work,
          ...(last ? { last: last.version } : {}),
          changed,
        });
      }
      if (opts.json) {
        ctx.out(`${JSON.stringify(rows, null, 2)}\n`);
        return;
      }
      if (rows.length === 0)
        ctx.out("no plugin is developed on this node (kodel plugin dev new <id>)\n");
      for (const r of rows) {
        const state =
          r.changed === null
            ? "cannot be accepted as it is"
            : r.changed === 0
              ? "as accepted"
              : `${r.changed} file${r.changed === 1 ? "" : "s"} changed`;
        ctx.out(`${r.id}  ${r.last ? `v${r.last}` : "no version yet"}  ${state}  ${r.work}\n`);
      }
    });

  plugin
    .command("diff <id>")
    .description(
      "What accepting a plugin developed on this node would make: the next version, the files changed, what it reads and where it talks",
    )
    .option("--json", "print it as JSON")
    .action(async (id: string, opts: { json?: boolean }) => {
      const snap = await guard(() => snapshotDevPlugin(base(), id));
      try {
        if (opts.json) {
          ctx.out(
            `${JSON.stringify(
              {
                id,
                next: snap.next,
                last: snap.last?.version ?? null,
                tree: snap.tree,
                changes: snap.changes,
                summary: snap.summary,
                diff: snap.diff,
              },
              null,
              2,
            )}\n`,
          );
          return;
        }
        ctx.out(summaryText(snap.summary));
        ctx.out(
          snap.last === undefined
            ? `  first version: v${snap.next}\n`
            : `  since v${snap.last.version}: ${snap.changes.length === 0 ? "nothing changed" : `${snap.changes.length} file(s)`}\n`,
        );
        for (const c of snap.changes) ctx.out(`    ${c.status} ${c.path}\n`);
        if (snap.diff !== "") ctx.out(`\n${snap.diff}`);
      } finally {
        await snap.dispose();
      }
    });

  plugin
    .command("accept <id>")
    .description(
      "Accept a plugin developed on this node as its next version: shows what changed, what it reads and where it talks, then commits, tags and keeps it",
    )
    .option("--note <text>", "one line on what changed")
    .action(async (id: string, opts: { note?: string }) => {
      ctx.requireHuman();
      const b = base();
      const snap = await guard(() => snapshotDevPlugin(b, id));
      let shown: string;
      try {
        ctx.out(summaryText(snap.summary));
        if (snap.last !== undefined && snap.changes.length === 0) {
          ctx.fail(`nothing changed in ${id} since v${snap.last.version}`);
        }
        ctx.out(
          snap.last === undefined
            ? `  first version: v${snap.next}\n`
            : `  since v${snap.last.version}:\n`,
        );
        for (const c of snap.changes) ctx.out(`    ${c.status} ${c.path}\n`);
        shown = snap.tree;
      } finally {
        await snap.dispose();
      }
      await ctx.mustConfirm(`Accept this as v${snap.next} of ${id}, to run on this node?`);
      const record = await guard(() =>
        acceptDevPlugin(b, id, {
          via: { kind: "terminal" },
          now: ctx.now?.() ?? new Date(),
          shown,
          ...(opts.note === undefined ? {} : { note: opts.note }),
        }),
      );
      ctx.out(
        `accepted ${id} v${record.version} (${record.commit.slice(0, 12)}). A place uses it by naming plugin:${id}@v${record.version}\n`,
      );
    });

  plugin
    .command("versions <id>")
    .description("The versions of a plugin developed on this node that a person accepted")
    .option("--json", "print them as JSON")
    .action(async (id: string, opts: { json?: boolean }) => {
      const versions = await guard(() => listVersions(base(), id));
      if (opts.json) {
        ctx.out(`${JSON.stringify(versions, null, 2)}\n`);
        return;
      }
      if (versions.length === 0) ctx.out(`${id} has no accepted version\n`);
      for (const v of versions) {
        ctx.out(
          `v${v.version}  ${v.accepted_at}  ${v.commit.slice(0, 12)}  plugin:${id}@v${v.version}${v.note ? `  ${v.note}` : ""}\n`,
        );
      }
    });

  dev
    .command("restore <id>")
    .description(
      "Put the files of an accepted version back into the working folder of a plugin developed on this node (what is there now is replaced)",
    )
    .requiredOption("--to <version>", "the version, v<N>")
    .action(async (id: string, opts: { to: string }) => {
      ctx.requireHuman();
      const version = versionOf(opts.to, ctx.fail);
      await ctx.mustConfirm(
        `Replace the working folder of ${id} with the files of v${version}? What is not accepted is lost.`,
      );
      await guard(() => restoreDevPlugin(base(), id, version));
      ctx.out(`the working folder of ${id} holds v${version} again\n`);
    });
}
