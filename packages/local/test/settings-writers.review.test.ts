// review: every read-change-write of a project's settings goes through the settings' lock, so two writers at once both
// land (the connectors' grants here; the plugins' sources and the node's project admin use the same call).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectorPlace, grantConnector, readProjectSettings, revokeConnector } from "../src";

let state: string;
let root: string;

beforeEach(async () => {
  state = await mkdtemp(join(tmpdir(), "kodel-setw-state-"));
  root = await mkdtemp(join(tmpdir(), "kodel-setw-root-"));
  await mkdir(join(root, ".kodel"), { recursive: true });
});
afterEach(async () => {
  for (const d of [state, root]) await rm(d, { recursive: true, force: true });
});

const entry = { transport: { kind: "http" as const, url: "https://example.com/mcp" } };

describe("review the writers of a project's settings", () => {
  test("left_two_writers_of_the_settings_at_once_both_land", async () => {
    const place = await connectorPlace(root, { ...process.env, KODEL_STATE_DIR: state });
    const ids = ["one", "two", "three", "four", "five", "six"];
    for (const id of ids) await place.store.put(id, entry);
    await Promise.all(ids.map((id) => grantConnector(place, id, { tools: ["*"] })));
    expect(Object.keys((await readProjectSettings(place.home)).connectors ?? {}).sort()).toEqual(
      [...ids].sort(),
    );
    await place.store.put("seven", entry);
    const answers = await Promise.all([
      revokeConnector(place, "one"),
      grantConnector(place, "seven", { tools: ["a"] }).then(() => "granted"),
      revokeConnector(place, "two"),
    ]);
    expect(answers).toEqual([true, "granted", true]);
    const grants = (await readProjectSettings(place.home)).connectors ?? {};
    expect(Object.keys(grants).sort()).toEqual(["five", "four", "seven", "six", "three"]);
  });
});
