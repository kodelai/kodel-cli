/**
 * The node, `kodel daemon` (TASK-JEGN): the codec of its record (machine-local, one codec, a known
 * `v` ignores unknown optional fields, a newer `v` says "upgrade kodel", `encode` is strict) and the
 * registry of its projects (a user-written file, read strictly).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { KodelError } from "../src";
import {
  decodeNodeRecord,
  defaultProjectId,
  emptyRegistry,
  encodeNodeRecord,
  NODE_RECORD_CAPABILITIES,
  NODE_RECORD_VERSION,
  type NodeRecord,
  parseRegistry,
  registryText,
} from "../src/node";

const FIXTURES = new URL("../../../fixtures/daemon-formats/", import.meta.url).pathname;

const RECORD: NodeRecord = {
  v: 1,
  pid: 4242,
  identity: { method: "ps-lstart", value: "Tue Dec  1 10:10:00 2026" },
  started: 1_796_117_400_000,
  cycle_at: 1_796_117_405_000,
  build: "0.1.0+abc1234",
  state_base: "/Users/me/.kodel",
  listen: { host: "127.0.0.1", port: 4317 },
  url: "http://127.0.0.1:4317/",
  mcp: true,
  ask: false,
  projects: [
    {
      id: "etude",
      path: "/Users/me/code/etude",
      state: "active",
      serving_since: 1_796_117_401_000,
    },
    { id: "docs", path: "/Users/me/code/docs", state: "error", reason: "config does not load" },
  ],
};

describe("jegn the node's record", () => {
  test("jegn_node_record_round_trips_and_refuses_newer_v", () => {
    const text = encodeNodeRecord(RECORD);
    const read = decodeNodeRecord(JSON.parse(text));
    expect(read).toEqual({ ok: true, record: RECORD });
    if (read.ok) expect(encodeNodeRecord(read.record)).toBe(text);
    const bare: NodeRecord = {
      v: 1,
      pid: 7,
      started: 0,
      build: "b",
      state_base: "/s",
      listen: { host: "localhost", port: 0 },
      mcp: false,
      ask: true,
      projects: [],
    };
    expect(decodeNodeRecord(JSON.parse(encodeNodeRecord(bare)))).toEqual({
      ok: true,
      record: bare,
    });

    // An unknown optional field of a known `v` is dropped, at any level.
    const [first, second] = RECORD.projects;
    const later = {
      ...RECORD,
      host: "laptop",
      listen: { ...RECORD.listen, tls: true },
      projects: [{ ...first, workers: 2 }, second],
    };
    expect(decodeNodeRecord(later)).toEqual({ ok: true, record: RECORD });
    const strange = decodeNodeRecord({ ...RECORD, identity: { method: "wmi", value: "x" } });
    expect(strange.ok && strange.record.identity).toBeUndefined();

    // A newer `v` says "upgrade kodel"; a broken field is "cannot read" and named.
    const newer = decodeNodeRecord({ ...RECORD, v: NODE_RECORD_VERSION + 1 });
    expect(newer).toMatchObject({ ok: false, code: "NEWER_FORMAT" });
    expect(newer.ok ? "" : newer.why).toContain("upgrade kodel");
    const broken = decodeNodeRecord({ ...RECORD, listen: { host: "h", port: "4317" } });
    expect(broken).toMatchObject({ ok: false, code: "CANNOT_READ" });
    expect(broken.ok ? "" : broken.why).toContain("listen.port");
    const badState = decodeNodeRecord({ ...RECORD, projects: [{ ...first, state: "busy" }] });
    expect(badState.ok ? "" : badState.why).toContain("projects.0.state");
    expect(decodeNodeRecord({ ...RECORD, v: undefined })).toMatchObject({
      ok: false,
      code: "CANNOT_READ",
    });
    expect(decodeNodeRecord([])).toMatchObject({ ok: false, code: "CANNOT_READ" });
    const { mcp: _, ...noMcp } = RECORD;
    expect(decodeNodeRecord(noMcp)).toMatchObject({ ok: false, code: "CANNOT_READ" });

    // encode is strict: an unknown or a missing field is refused.
    expect(() => encodeNodeRecord({ ...RECORD, extra: 1 } as NodeRecord)).toThrow();
    expect(() => encodeNodeRecord(noMcp as NodeRecord)).toThrow();
  });

  test("jegn_node_codec_has_a_fixture_directory", () => {
    const versions = Object.keys(NODE_RECORD_CAPABILITIES);
    expect(versions).toEqual([String(NODE_RECORD_VERSION)]);
    for (const v of versions) expect(existsSync(join(FIXTURES, `v${v}`)), `v${v}`).toBe(true);
    let fixtures = 0;
    for (const dir of readdirSync(FIXTURES, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      for (const file of readdirSync(join(FIXTURES, dir.name))) {
        if (!file.endsWith(".json")) continue;
        fixtures += 1;
        const raw = JSON.parse(readFileSync(join(FIXTURES, dir.name, file), "utf8")) as unknown;
        const fixture = decodeNodeRecord(raw);
        expect(fixture.ok, `${dir.name}/${file}`).toBe(true);
        if (fixture.ok) {
          expect(`v${fixture.record.v}`).toBe(dir.name);
          expect(JSON.parse(encodeNodeRecord(fixture.record))).toEqual(raw);
        }
      }
    }
    expect(fixtures).toBeGreaterThan(0);
  });
});

const refusal = (text: string): string => {
  try {
    parseRegistry(parse(text));
  } catch (error) {
    expect(error).toBeInstanceOf(KodelError);
    expect((error as KodelError).code).toBe("CONFIG_INVALID");
    return (error as KodelError).message;
  }
  throw new Error("not refused");
};

describe("jegn the registry of the node", () => {
  test("jegn_registry_refuses_bad_files_and_duplicates", () => {
    const good = parseRegistry(
      parse(
        "version: 1\nprojects:\n  - id: etude\n    path: /home/me/code/etude\n    serve: true\n  - id: my-app\n    path: C:\\code\\my-app\n",
      ),
    );
    expect(good.projects).toEqual([
      { id: "etude", path: "/home/me/code/etude", serve: true },
      { id: "my-app", path: "C:\\code\\my-app", serve: false },
    ]);
    expect(parseRegistry(parse(registryText(good)))).toEqual(good);
    expect(registryText(good)).not.toContain("serve: false");
    expect(parseRegistry(parse(""))).toEqual(emptyRegistry());
    expect(parseRegistry(parse("version: 1\n"))).toEqual(emptyRegistry());

    expect(refusal("version: 2\nprojects: []\n")).toContain(
      "version 2: written by a newer kodel, upgrade kodel",
    );
    expect(refusal("projects: []\n")).toContain("version");
    expect(refusal('version: "one"\n')).toContain("version");
    expect(refusal("version: 1\nprojects:\n  - id: a\n    path: /a\n    serv: true\n")).toContain(
      "projects[0].serv: unknown key",
    );
    expect(refusal("version: 1\nowner: me\n")).toContain("owner: unknown key");
    expect(
      refusal("version: 1\nprojects:\n  - id: a\n    path: /a\n    serve: yes-please\n"),
    ).toContain("projects[0].serve");
    expect(refusal("version: 1\nprojects:\n  - id: a\n    path: code/a\n")).toContain(
      "projects[0].path: must be an absolute path",
    );
    expect(refusal("version: 1\nprojects:\n  - id: A_b\n    path: /a\n")).toContain(
      "projects[0].id",
    );
    expect(
      refusal("version: 1\nprojects:\n  - id: a\n    path: /a\n  - id: a\n    path: /b\n"),
    ).toContain('projects[1].id: "a" is already the id of projects[0]');
    expect(
      refusal("version: 1\nprojects:\n  - id: a\n    path: /a\n  - id: b\n    path: /a\n"),
    ).toContain("projects[1].path: /a is already registered as projects[0]");
    expect(() =>
      registryText({ version: 1, projects: [{ id: "-x", path: "/x", serve: false }] }),
    ).toThrow();

    expect(defaultProjectId("KodelAI")).toBe("kodelai");
    expect(defaultProjectId("my_app")).toBe("my-app");
    expect(defaultProjectId("--My  App!!")).toBe("my-app");
    expect(defaultProjectId("___")).toBeUndefined();
    expect(defaultProjectId("Проект")).toBeUndefined();
    const long = defaultProjectId(`${"a".repeat(39)}_b`);
    expect(long).toBe("a".repeat(39));
    expect(defaultProjectId("x".repeat(60))?.length).toBe(40);
  });
});
