/**
 * The head of a workspace of several repositories (TASK-WS): the map of each clone's `HEAD`. What a person approves at a
 * gate is that map; its id is the sha256 of the map (64 hex digits, the form the engine keeps for a gate's commit), and
 * the map is kept by the node next to the workspace's record, so a `merge` merges exactly the commits that were shown.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkspaceRecord } from "@kodel-ai/pipeline-core";
import { readHead } from "./git";
import { workspacesDir } from "./workspace-records";

const DIGEST = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40,64}$/;

const headsDir = (stateBase: string, id: string) => join(workspacesDir(stateBase), `${id}.heads`);

/** The id of the workspace's heads now, kept with the map; none while a clone has no commit. */
export async function workspaceHead(
  stateBase: string,
  record: WorkspaceRecord,
): Promise<string | undefined> {
  const map: Record<string, string> = {};
  for (const repo of record.repos) {
    const head = await readHead(join(record.path, repo.clone_path));
    if (head === undefined) return undefined;
    map[repo.clone_path] = head;
  }
  const text = JSON.stringify(Object.fromEntries(Object.entries(map).sort()));
  const id = createHash("sha256").update(text).digest("hex");
  const dir = headsDir(stateBase, record.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${id}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
  return id;
}

/** The heads an id names, as the node kept them; none for an id it did not make. */
export function workspaceHeads(
  stateBase: string,
  recordId: string,
  id: string,
): Record<string, string> | undefined {
  if (!DIGEST.test(id)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(headsDir(stateBase, recordId), `${id}.json`), "utf8"));
  } catch {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [name, sha] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof sha !== "string" || !COMMIT.test(sha)) return undefined;
    out[name] = sha;
  }
  return out;
}
