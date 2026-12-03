import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureManagerHome,
  managerPlaceInput,
  startManagerSession,
  withManagerSessions,
} from "../src/manager-sessions";
import { sessionPlace } from "../src/session-paths";
import { PipesSessionAdapter } from "../src/session-pipes";

const entry = join(import.meta.dir, "../src/session-holder-entry.ts");
let base: string;
let root: string;
const made: string[] = [];

const adapterAt = (at: string) =>
  new PipesSessionAdapter({
    base,
    root: at,
    holder: { exec: process.execPath, args: [entry, "holder"] },
    intermediate: { exec: process.execPath, args: [entry] },
    pollMs: 50,
  });

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "kdmp-base-"));
  root = mkdtempSync(join(tmpdir(), "kdmp-root-"));
  made.push(base, root);
});
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sleepy = (cwd: string) => ({ argv: ["sh", "-c", "sleep 30"], cwd });

describe("manager sessions place (TASK-JEGN stage 4)", () => {
  test("tA_manager_place_is_apart_from_the_project_and_names_are_km_n", async () => {
    const home = ensureManagerHome(base);
    expect(home).toBe(managerPlaceInput(base).root);
    const managers = adapterAt(home);
    const project = adapterAt(root);
    expect(managers.place.dir).not.toBe(project.place.dir);
    const first = await startManagerSession(managers, sleepy(home));
    const second = await startManagerSession(managers, sleepy(home));
    try {
      const names = (await managers.list()).map((row) => row.name).sort();
      expect(names).toEqual(["km-1", "km-2"]);
      expect(first.id).not.toBe(second.id);
      expect(await project.list()).toEqual([]);
    } finally {
      await managers.stop(first.id).catch(() => {});
      await managers.stop(second.id).catch(() => {});
    }
  });

  test("tA_manager_place_two_starts_at_once_get_different_names", async () => {
    const home = ensureManagerHome(base);
    const managers = adapterAt(home);
    const started = await Promise.all([
      startManagerSession(managers, sleepy(home)),
      startManagerSession(managers, sleepy(home)),
    ]);
    try {
      const names = (await managers.list()).map((row) => row.name).sort();
      expect(new Set(names).size).toBe(2);
    } finally {
      for (const one of started) await managers.stop(one.id).catch(() => {});
    }
  });

  test("tA_manager_place_joined_adapter_lists_both_and_guards_names_and_rm", async () => {
    const home = ensureManagerHome(base);
    const managers = adapterAt(home);
    const project = adapterAt(root);
    const joined = withManagerSessions(project, managers);
    const one = await startManagerSession(managers, { argv: ["true"], cwd: home });
    try {
      const rows = await joined.list();
      expect(rows.map((row) => row.name)).toEqual(["km-1"]);
      expect((rows[0] as { manager?: boolean }).manager).toBe(true);
      await expect(joined.start({ argv: ["true"], cwd: root, name: "km-9" })).rejects.toMatchObject(
        {
          code: "SPEC_INVALID",
        },
      );
      // a finished session is removed through the joined adapter, from its own place
      await new Promise((r) => setTimeout(r, 500));
      await joined.remove(one.id);
      expect(await managers.list()).toEqual([]);
    } finally {
      await managers.stop(one.id).catch(() => {});
    }
  });
});

describe("jegn manager place key", () => {
  test("jegn_manager_place_key_is_the_same_before_and_after_the_folder_exists", () => {
    const fresh = mkdtempSync(join(tmpdir(), "kodel-place-key-"));
    try {
      // a base reached through a symlink (macOS: /var is /private/var) that does not exist yet
      mkdirSync(join(fresh, "real"));
      symlinkSync(join(fresh, "real"), join(fresh, "link"));
      const base = join(fresh, "link", "state");
      const before = sessionPlace(managerPlaceInput(base)).key;
      // a look creates nothing
      expect(existsSync(base)).toBe(false);
      ensureManagerHome(base);
      expect(sessionPlace(managerPlaceInput(base)).key).toBe(before);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });
});
