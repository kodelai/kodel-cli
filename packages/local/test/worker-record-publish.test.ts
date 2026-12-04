import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SESSION_FORMAT_VERSION } from "@kodel-ai/pipeline-core";
import {
  publishSession,
  readWorker,
  type SessionRecord,
  snapshotOf,
  WORKER_FILE,
} from "../src/session-records";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const base = () => {
  const dir = mkdtempSync(join(tmpdir(), "wrk-publish-"));
  dirs.push(dir);
  return dir;
};

const record: SessionRecord = {
  v: SESSION_FORMAT_VERSION,
  id: "a_000000001_abcd",
  mode: "sdk",
  spec: { argv: ["claude"], cwd: "/work", envNames: [] },
  started: 1,
  root: "/work",
  epoch: 1,
};
const worker = { v: SESSION_FORMAT_VERSION, title: "t", branch: "kodel/w1", shared: false };

describe("worker.json is published with the session folder", () => {
  test("wrk_worker_record_publish_is_atomic", () => {
    const place = base();
    const dir = join(place, record.id);
    publishSession(dir, record, { v: SESSION_FORMAT_VERSION, engine: "claude" }, worker);
    // all three files are there at once, and no temporary folder is left
    expect(readdirSync(dir).sort()).toEqual(["agent.json", WORKER_FILE, "session.json"].sort());
    expect(readdirSync(place)).toEqual([record.id]);
    expect(readWorker(dir)).toEqual(worker);

    // a worker the codec refuses stops the publication before the folder is renamed in: no half session
    const broken = join(place, "a_000000002_abcd");
    expect(() =>
      publishSession(
        broken,
        { ...record, id: "a_000000002_abcd" },
        { v: SESSION_FORMAT_VERSION, engine: "claude" },
        { ...worker, shared: "no" } as never,
      ),
    ).toThrow();
    expect(existsSync(broken)).toBe(false);
  });

  test("wrk_session_without_worker_json_reads_the_same", () => {
    const place = base();
    const dir = join(place, record.id);
    publishSession(dir, record);
    expect(readWorker(dir)).toBe("missing");
    expect(snapshotOf(dir).session).toEqual({ v: SESSION_FORMAT_VERSION, started: 1 });
    // a worker record of a newer build is "upgrade kodel" for the whole folder
    const newer = join(place, "a_000000003_abcd");
    publishSession(newer, { ...record, id: "a_000000003_abcd" }, undefined, worker);
    writeFileSync(
      join(newer, WORKER_FILE),
      JSON.stringify({ ...worker, v: SESSION_FORMAT_VERSION + 1 }),
    );
    expect(readWorker(newer)).toBe("newer");
    expect(snapshotOf(newer).session).toEqual({ v: SESSION_FORMAT_VERSION + 1, started: 0 });
  });
});
