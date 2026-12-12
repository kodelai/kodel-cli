/**
 * Review 2026-12-11 (core-run): the reader of a project archive refuses, before anything of it is used, an entry
 * that is not canonical base64, an entry out of its section's place, a manifest whose sections are out of order or
 * listed twice, an entry line with a field it does not know, a stream that is cut short or is not text, and a
 * project entry that is not in its canonical form. The fixture is the one of `archive.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  decide,
  decodeProjectArchive,
  encodeProjectArchive,
  KodelError,
  type ProjectArchive,
  parsePipeline,
  readArchiveManifest,
} from "../src";

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const text = (value: string): Uint8Array => new TextEncoder().encode(value);

const UUID = "0190a000-0000-7000-8000-000000000001";
const RUN = "r_0mx5ybxva_3npn";
const SESSION = "a_0mx5ybxva_0001";

/** The state of a run as the engine writes it. */
function runState(edit: (state: Record<string, unknown>) => void = () => {}): string {
  const spec = parsePipeline(
    "name: p\nnodes:\n  - { slug: a, kind: agent, prompt: x }\nedges: []\n",
  );
  const started = decide(
    spec,
    undefined,
    { type: "start", runId: RUN, task: "t", specHash: "h" },
    1_000,
  );
  if (!started.ok) throw started.error;
  if (started.encoded === undefined) throw new Error("the start wrote no state");
  const state = structuredClone(started.encoded.state) as unknown as Record<string, unknown>;
  edit(state);
  return JSON.stringify(state);
}

const settings = (uuid = UUID, epoch = 2) =>
  text(
    [
      "version: 3",
      "project:",
      `  uuid: ${uuid}`,
      `  epoch: ${epoch}`,
      "  repositories:",
      "    - name: widgets",
      "      clone_url: https://github.com/acme/widgets.git",
      "      default_branch: main",
      "      primary: true",
      "tasks:",
      "  store: home",
      "  sources:",
      "    - kind: local",
      "agents:",
      "  max: 3",
      "",
    ].join("\n"),
  );

const journal = [
  { v: 3, id: "0190a000-0000-7000-8000-0000000000a1", epoch: 1, seq: 1, event: "run_started" },
  { v: 3, id: "0190a000-0000-7000-8000-0000000000a2", epoch: 2, seq: 2, event: "step_served" },
]
  .map((record) => JSON.stringify(record))
  .join("\n");

/** A small project with an entry in every section, one of them an image that is not text. */
function fixture(): ProjectArchive {
  return {
    project: {
      uuid: UUID,
      name: "Widgets",
      epoch: 2,
      repositories: [
        {
          name: "widgets",
          clone_url: "https://github.com/acme/widgets.git",
          default_branch: "main",
          primary: true,
        },
      ],
    },
    exportedAt: 1_800_000_000_000,
    sections: {
      settings: [{ path: "settings.yaml", bytes: settings() }],
      pipelines: [
        { path: "pipelines/dev.yaml", bytes: text("name: dev\nnodes: []\n") },
        { path: "proposals/p_1/pipeline.yaml", bytes: text("name: dev2\n") },
      ],
      tasks: [{ path: "WID-1.yaml", bytes: text("key: WID-1\ntitle: Do it\n") }],
      runs: [
        { path: `${RUN}/state.json`, bytes: text(runState()) },
        { path: `${RUN}/journal.jsonl`, bytes: text(`${journal}\n`) },
        { path: `${RUN}/changes/write-1.patch`, bytes: text("--- a\n+++ b\n") },
        { path: "sessions.jsonl", bytes: text("") },
      ],
      attachments: [
        {
          path: `${RUN}/attachments/${"a".repeat(64)}-shot.png`,
          bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0xfe]),
        },
      ],
      sessions: [
        { path: `${SESSION}/session.json`, bytes: text(`{"v":2,"project":"${UUID}","epoch":2}`) },
        {
          path: `${SESSION}/events.jsonl`,
          bytes: text('{"v":2,"id":"e1","seq":1,"type":"turn.started"}\n'),
        },
        { path: `${SESSION}/tail.txt`, bytes: text("done\n") },
      ],
    },
  };
}

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (error) {
    if (error instanceof KodelError) return error.code;
    throw error;
  }
  return undefined;
};

const messageOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "";
};

/** The archive's lines, changed by `edit`, with every section's count, size and hash in the manifest made to agree. */
function resign(bytes: Uint8Array, edit: (lines: Record<string, unknown>[]) => void): Uint8Array {
  const lines = new TextDecoder()
    .decode(bytes)
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const [manifest, ...entries] = lines as [
    { sections: { name: string; entries: number; bytes: number; sha256: string }[] },
    ...{ section: string; path: string; encoding: string; data: string }[],
  ];
  edit(entries as unknown as Record<string, unknown>[]);
  for (const section of manifest.sections) {
    const own = entries.filter((entry) => entry.section === section.name);
    const datas = own.map((entry) =>
      entry.encoding === "utf8"
        ? text(entry.data)
        : new Uint8Array(Buffer.from(entry.data, "base64")),
    );
    section.entries = own.length;
    section.bytes = datas.reduce((sum, data) => sum + data.length, 0);
    section.sha256 = sha256(
      text(own.map((entry, i) => `${sha256(datas[i] as Uint8Array)}  ${entry.path}\n`).join("")),
    );
  }
  return text(`${[manifest, ...entries].map((line) => JSON.stringify(line)).join("\n")}\n`);
}

const lines = (bytes: Uint8Array): string[] =>
  new TextDecoder().decode(bytes).trimEnd().split("\n");
const joined = (rows: string[]): Uint8Array => text(`${rows.join("\n")}\n`);

/** The archive with one entry line, found by its path, changed as JSON (the manifest left as it is). */
function editLine(
  bytes: Uint8Array,
  path: string,
  edit: (entry: Record<string, unknown>) => void,
): Uint8Array {
  const rows = lines(bytes);
  const at = rows.findIndex((row) => row.includes(JSON.stringify(path)));
  if (at < 1) throw new Error(`no entry ${path}`);
  const entry = JSON.parse(rows[at] as string) as Record<string, unknown>;
  edit(entry);
  rows[at] = JSON.stringify(entry);
  return joined(rows);
}

const IMAGE = `${RUN}/attachments/${"a".repeat(64)}-shot.png`;

describe("review_arch the reader of an archive refuses", () => {
  test("review_arch_data_that_is_not_canonical_base64_is_refused", () => {
    const bytes = encodeProjectArchive(fixture(), sha256);
    const image = lines(bytes).find((row) => row.includes(IMAGE)) as string;
    expect(JSON.parse(image).data).toBe("iVBOR/8A/g==");
    // the same bytes, spelled with bits the padding drops
    const loose = editLine(bytes, IMAGE, (entry) => {
      entry.data = "iVBOR/8A/h==";
    });
    expect(codeOf(() => decodeProjectArchive(loose, sha256))).toBe("ARCHIVE_INVALID");
    expect(messageOf(() => decodeProjectArchive(loose, sha256))).toContain("not canonical base64");
    for (const data of ["iVBOR!8A/g==", "iVBOR/8A/g=", "iVBOR/8A/g===", "iVB=R/8A"]) {
      const bad = editLine(bytes, IMAGE, (entry) => {
        entry.data = data;
      });
      expect(messageOf(() => decodeProjectArchive(bad, sha256))).toContain("is not base64");
    }
  });

  test("review_arch_an_entry_of_a_section_after_its_place_is_refused", () => {
    const bytes = encodeProjectArchive(fixture(), sha256);
    const rows = lines(bytes);
    const session = rows.findIndex((row) => row.includes('"section":"sessions"'));
    const [moved] = rows.splice(session, 1);
    const firstRun = rows.findIndex((row) => row.includes('"section":"runs"'));
    rows.splice(firstRun, 0, moved as string);
    const out = joined(rows);
    expect(codeOf(() => decodeProjectArchive(out, sha256))).toBe("ARCHIVE_INVALID");
    expect(messageOf(() => decodeProjectArchive(out, sha256))).toContain("comes after its place");
  });

  test("review_arch_entries_of_a_section_out_of_path_order_or_twice_are_refused", () => {
    const bytes = encodeProjectArchive(fixture(), sha256);
    // the hashes agree with the order given: the order itself is what is refused
    const swapped = resign(bytes, (entries) => {
      const at = entries.findIndex((e) => e.section === "pipelines");
      const [first] = entries.splice(at, 1);
      entries.splice(at + 1, 0, first as Record<string, unknown>);
    });
    expect(messageOf(() => decodeProjectArchive(swapped, sha256))).toContain(
      "unique and in path order",
    );
    const twice = fixture();
    twice.sections.tasks.push({ path: "WID-1.yaml", bytes: text("key: WID-1\n") });
    expect(messageOf(() => encodeProjectArchive(twice, sha256))).toContain(
      "unique and in path order",
    );
  });

  test("review_arch_a_manifest_with_sections_out_of_order_or_twice_is_refused", () => {
    const bytes = encodeProjectArchive(fixture(), sha256);
    const [head, ...rest] = lines(bytes);
    const change = (edit: (sections: unknown[]) => unknown[]): Uint8Array => {
      const manifest = JSON.parse(head as string) as { sections: unknown[] };
      manifest.sections = edit(manifest.sections);
      return joined([JSON.stringify(manifest), ...rest]);
    };
    const swapped = change(([a, b, ...more]) => [b, a, ...more]);
    expect(messageOf(() => readArchiveManifest(swapped))).toContain("out of order");
    const twice = change((sections) => [...sections, sections[0]]);
    expect(messageOf(() => readArchiveManifest(twice))).toContain("a section twice");
    // every section in its place and once, but one of them carries a field the manifest does not know
    const extra = change(([first, ...more]) => [{ ...(first as object), more: 1 }, ...more]);
    expect(codeOf(() => readArchiveManifest(extra))).toBe("ARCHIVE_INVALID");
    expect(messageOf(() => readArchiveManifest(extra))).toContain("sections.0");
    // a field the manifest itself does not know
    const manifest = JSON.parse(head as string) as Record<string, unknown>;
    const unknown = joined([JSON.stringify({ ...manifest, signed_by: "me" }), ...rest]);
    expect(codeOf(() => readArchiveManifest(unknown))).toBe("ARCHIVE_INVALID");
    expect(messageOf(() => readArchiveManifest(unknown))).toContain("signed_by");
  });

  test("review_arch_an_entry_line_that_is_not_an_entry_is_refused", () => {
    const bytes = encodeProjectArchive(fixture(), sha256);
    const extra = editLine(bytes, "WID-1.yaml", (entry) => {
      entry.mode = "0755";
    });
    expect(codeOf(() => decodeProjectArchive(extra, sha256))).toBe("ARCHIVE_INVALID");
    const encoding = editLine(bytes, "WID-1.yaml", (entry) => {
      entry.encoding = "hex";
    });
    expect(codeOf(() => decodeProjectArchive(encoding, sha256))).toBe("ARCHIVE_INVALID");
    const section = editLine(bytes, "WID-1.yaml", (entry) => {
      entry.section = "secrets";
    });
    expect(codeOf(() => decodeProjectArchive(section, sha256))).toBe("ARCHIVE_INVALID");
    const rows = lines(bytes);
    rows.splice(2, 0, "not json");
    expect(messageOf(() => decodeProjectArchive(joined(rows), sha256))).toContain(
      "line 3: is not JSON",
    );
  });

  test("review_arch_a_stream_cut_short_or_not_text_is_refused", () => {
    const bytes = encodeProjectArchive(fixture(), sha256);
    const noBreak = bytes.slice(0, bytes.length - 1);
    expect(messageOf(() => decodeProjectArchive(noBreak, sha256))).toContain("cut short");
    // cut at a line break: whole lines, but the last sections are missing
    const rows = lines(bytes);
    const atLine = joined(rows.slice(0, rows.length - 2));
    expect(codeOf(() => decodeProjectArchive(atLine, sha256))).toBe("ARCHIVE_INVALID");
    const notText = new Uint8Array([...bytes.slice(0, 20), 0xff, 0xfe, ...bytes.slice(20)]);
    expect(messageOf(() => decodeProjectArchive(notText, sha256))).toContain("is not UTF-8 text");
    expect(codeOf(() => decodeProjectArchive(new Uint8Array(), sha256))).toBe("ARCHIVE_INVALID");
  });

  test("review_arch_a_project_entry_not_in_its_canonical_form_is_refused", () => {
    const bytes = encodeProjectArchive(fixture(), sha256);
    const loose = resign(bytes, (entries) => {
      const entry = entries.find((e) => e.section === "project") as { data: string };
      entry.data = JSON.stringify(JSON.parse(entry.data));
    });
    expect(messageOf(() => decodeProjectArchive(loose, sha256))).toContain("canonical form");
    const two = resign(bytes, (entries) => {
      const entry = entries.find((e) => e.section === "project") as Record<string, unknown>;
      entries.splice(1, 0, { ...entry, path: "project2.json" });
    });
    expect(messageOf(() => decodeProjectArchive(two, sha256))).toContain(
      "holds project.json and nothing else",
    );
    const name = fixture();
    name.project.name = "Wid\u0007gets";
    expect(codeOf(() => encodeProjectArchive(name, sha256))).toBe("ARCHIVE_INVALID");
    const time = fixture();
    time.exportedAt = -1;
    expect(messageOf(() => encodeProjectArchive(time, sha256))).toContain("exportedAt");
  });

  test("review_arch_a_journal_line_that_is_not_an_object_is_refused", () => {
    const bad = fixture();
    bad.sections.runs[1] = { path: `${RUN}/journal.jsonl`, bytes: text("[1,2]\n") };
    expect(messageOf(() => encodeProjectArchive(bad, sha256))).toContain("is not a JSON object");
    const feed = fixture();
    feed.sections.sessions[1] = {
      path: `${SESSION}/events.jsonl`,
      bytes: text('{"v":2,"seq":1,"type":"turn.started"}\n'),
    };
    expect(messageOf(() => encodeProjectArchive(feed, sha256))).toContain("without an id");
  });

  test("review_arch_a_run_state_that_does_not_decode_is_refused", () => {
    const state = fixture();
    state.sections.runs[0] = {
      path: `${RUN}/state.json`,
      bytes: text(`{"v":3,"project":"${UUID}","epoch":99,"workdir":"/"}`),
    };
    expect(codeOf(() => encodeProjectArchive(state, sha256))).toBe("ARCHIVE_INVALID");
  });

  test("review_arch_a_run_state_is_held_to_its_run_epoch_and_places", () => {
    const cases: [(state: Record<string, unknown>) => void, string][] = [
      [(state) => (state.epoch = 99), "epoch 99 is past the archive's epoch 2"],
      [(state) => (state.workdir = "/"), "folder to work in"],
      [(state) => (state.workdir = "relative/dir"), "folder to work in"],
      [(state) => (state.workdir = "/w/../etc"), "folder to work in"],
      [(state) => (state.pipelineFile = "../outside.yaml"), "pipeline file"],
      [(state) => (state.runId = "r_0mx5ybxva_zzzz"), "state of run r_0mx5ybxva_zzzz"],
    ];
    for (const [edit, says] of cases) {
      const archive = fixture();
      archive.sections.runs[0] = { path: `${RUN}/state.json`, bytes: text(runState(edit)) };
      expect(codeOf(() => encodeProjectArchive(archive, sha256))).toBe("ARCHIVE_INVALID");
      expect(messageOf(() => encodeProjectArchive(archive, sha256))).toContain(says);
    }
    const fine = fixture();
    fine.sections.runs[0] = {
      path: `${RUN}/state.json`,
      bytes: text(
        runState((state) => {
          state.workdir = "/work/r";
          state.pipelineFile = ".kodel/pipelines/dev.yaml";
        }),
      ),
    };
    expect(() => encodeProjectArchive(fine, sha256)).not.toThrow();
  });
});
