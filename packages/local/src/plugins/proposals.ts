/**
 * The plugins an agent proposes to develop (TASK-YX58, `docs/plugins.md`, "When an agent proposes a plugin"): the
 * node's manager (`manager_propose_plugin`) or the agent of a run (`pipeline_propose_plugin`) says what plugin would
 * help and why; the proposal waits for the person in `<base>/plugins/proposals/<id>.json`. Nothing is created or
 * started by it: the person starts developing it in the Plugins window, or dismisses it.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { KodelError, redactText } from "@kodel-ai/pipeline-core";
import { z } from "zod";
import { writeAtomic } from "../pipeline-store";

export const PLUGIN_PROPOSAL_VERSION = 1;
/** Proposals that wait at once: past it the agent is told to wait for the person. */
export const MAX_PLUGIN_PROPOSALS = 20;
export const PLUGIN_PROPOSAL_KINDS = ["tools", "tracker", "code-host"] as const;
export type PluginProposalKind = (typeof PLUGIN_PROPOSAL_KINDS)[number];
/** The longest idea and reason an agent may give, in characters. */
export const PLUGIN_PROPOSAL_TEXT = 4000;

const PROPOSAL_ID = /^pp_[0-9a-f]{12}$/;

const recordSchema = z
  .object({
    v: z.literal(PLUGIN_PROPOSAL_VERSION),
    id: z.string().regex(PROPOSAL_ID),
    kind: z.enum(PLUGIN_PROPOSAL_KINDS),
    idea: z.string().min(1).max(PLUGIN_PROPOSAL_TEXT),
    why: z.string().min(1).max(PLUGIN_PROPOSAL_TEXT),
    /** The project it would serve, when the agent named one. */
    project: z.string().min(1).max(64).optional(),
    by: z
      .object({
        role: z.enum(["manager", "worker"]),
        /** The manager's session, or the run the agent of a run worked. */
        session: z.string().min(1).max(128).optional(),
        run: z.string().min(1).max(128).optional(),
      })
      .strict(),
    proposed_at: z.string().min(1),
  })
  .strict();

export type PluginProposal = z.infer<typeof recordSchema>;

export interface PluginProposalInput {
  kind: PluginProposalKind;
  idea: string;
  why: string;
  project?: string;
  by: PluginProposal["by"];
}

const folderOf = (base: string): string => join(base, "plugins", "proposals");
const fileOf = (base: string, id: string): string => join(folderOf(base), `${id}.json`);

/** Keep a proposal; the agent's words are redacted before they are written. */
export async function proposePlugin(
  base: string,
  input: PluginProposalInput,
  options: { now?: () => Date } = {},
): Promise<PluginProposal> {
  const idea = redactText(input.idea.trim());
  const why = redactText(input.why.trim());
  if (idea === "" || why === "") {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      "say what the plugin would do (idea) and why it helps",
    );
  }
  if ((await listPluginProposals(base)).length >= MAX_PLUGIN_PROPOSALS) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `${MAX_PLUGIN_PROPOSALS} proposals of plugins already wait for the person; propose more after they decided`,
    );
  }
  const parsed = recordSchema.safeParse({
    v: PLUGIN_PROPOSAL_VERSION,
    id: `pp_${randomBytes(6).toString("hex")}`,
    kind: input.kind,
    idea: idea.slice(0, PLUGIN_PROPOSAL_TEXT),
    why: why.slice(0, PLUGIN_PROPOSAL_TEXT),
    ...(input.project === undefined ? {} : { project: input.project }),
    by: input.by,
    proposed_at: (options.now?.() ?? new Date()).toISOString(),
  });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `the proposal cannot be kept: ${[...(first?.path ?? [])].join(".") || "it"}: ${first?.message ?? "invalid"}`,
    );
  }
  const record: PluginProposal = parsed.data;
  await mkdir(folderOf(base), { recursive: true, mode: 0o700 });
  await writeAtomic(fileOf(base, record.id), `${JSON.stringify(record, null, 1)}\n`);
  return record;
}

/** One proposal, or nothing for an id that is not one or a file this engine does not read. */
export async function readPluginProposal(
  base: string,
  id: string,
): Promise<PluginProposal | undefined> {
  if (!PROPOSAL_ID.test(id)) return undefined;
  let text: string;
  try {
    text = await readFile(fileOf(base, id), "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = recordSchema.safeParse(JSON.parse(text));
    return parsed.success && parsed.data.id === id ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The proposals that wait, the oldest first. */
export async function listPluginProposals(base: string): Promise<PluginProposal[]> {
  const names = await readdir(folderOf(base)).catch(() => [] as string[]);
  const out: PluginProposal[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const record = await readPluginProposal(base, name.slice(0, -".json".length));
    if (record !== undefined) out.push(record);
  }
  return out.sort((a, b) => a.proposed_at.localeCompare(b.proposed_at) || a.id.localeCompare(b.id));
}

/** Done with a proposal: the person started developing it or dismissed it. Whether there was one. */
export async function removePluginProposal(base: string, id: string): Promise<boolean> {
  if (!PROPOSAL_ID.test(id)) return false;
  if ((await readPluginProposal(base, id)) === undefined) return false;
  await rm(fileOf(base, id), { force: true });
  return true;
}
