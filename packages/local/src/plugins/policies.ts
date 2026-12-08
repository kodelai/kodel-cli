/**
 * The node's record of the policies of a project's task sources (`@kodel-ai/pipeline-core/plugins`, `policies.ts`):
 * `<base>/trust/<project>/_policies.json`, beside the person's trust records and, like them, outside the history base
 * `<base>/projects/` that an agent's sandbox opens. Only a person's action writes it (`kodel plugin policy`, the
 * window's plugin settings, the node's own add and trust); no tool of an agent does.
 *
 * Being in the trust folder, a change of it opens the project again in the daemon (`trustStamp`), so a new
 * `autostart` takes effect at the next cycle.
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { KodelError, type SourceAutostart, type TaskSourcePolicy } from "@kodel-ai/pipeline-core";
import {
  decodeSourcePolicies,
  emptySourcePolicies,
  encodeSourcePolicies,
  type SourcePolicies,
  type SourcePolicyEntry,
} from "@kodel-ai/pipeline-core/plugins";

/** Not a plugin id (`PLUGIN_ID` starts with a letter), so it never meets a trust record's name. */
export const POLICIES_FILE = "_policies.json";

/** `project` is the project's folder relative to the base (`projects/<id>`, `checkouts/<key>`). */
export const policiesFile = (base: string, project: string): string =>
  join(base, "trust", ...project.split("/"), POLICIES_FILE);

export async function readSourcePolicies(base: string, project: string): Promise<SourcePolicies> {
  try {
    return decodeSourcePolicies(await readFile(policiesFile(base, project), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return emptySourcePolicies();
    throw e;
  }
}

async function write(base: string, project: string, record: SourcePolicies): Promise<void> {
  const file = policiesFile(base, project);
  if (Object.keys(record.sources).length === 0) {
    await rm(file, { force: true });
    return;
  }
  await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  await writeFile(tmp, encodeSourcePolicies(record), { mode: 0o600 });
  await rename(tmp, file);
}

export interface PolicyChange {
  create?: TaskSourcePolicy;
  transition?: TaskSourcePolicy;
  autostart?: SourceAutostart;
}

/**
 * A person's change of the policies of the source of `kind`: only the keys given change. `only_if_absent`: write
 * nothing when the node already keeps policies of that source (the first values, taken from the settings).
 */
export async function setSourcePolicies(
  base: string,
  project: string,
  kind: string,
  change: PolicyChange,
  by: string,
  now: Date,
  options: { only_if_absent?: boolean } = {},
): Promise<SourcePolicyEntry> {
  if (
    change.create === undefined &&
    change.transition === undefined &&
    change.autostart === undefined
  ) {
    throw new KodelError("INVALID_ARGUMENTS", "give create, transition or autostart");
  }
  const record = await readSourcePolicies(base, project);
  const was = record.sources[kind];
  if (was !== undefined && options.only_if_absent) return was;
  const next: SourcePolicyEntry = {
    ...(was ?? {}),
    ...(change.create === undefined ? {} : { create: change.create }),
    ...(change.transition === undefined ? {} : { transition: change.transition }),
    ...(change.autostart === undefined ? {} : { autostart: change.autostart }),
    changed_at: now.toISOString(),
    changed_by: by,
  };
  record.sources[kind] = next;
  await write(base, project, record);
  return next;
}

/** Forget the policies of a source that is removed. */
export async function removeSourcePolicies(
  base: string,
  project: string,
  kind: string,
): Promise<void> {
  const record = await readSourcePolicies(base, project);
  if (record.sources[kind] === undefined) return;
  delete record.sources[kind];
  await write(base, project, record);
}
