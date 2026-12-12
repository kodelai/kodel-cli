/**
 * Phase 1, task 6: the archive of a project. One format for the whole state of a project, read back equal, and a
 * reader that fails closed on an unknown version, a tampered entry, a missing section and a credential.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  ARCHIVE_SECTIONS,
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

describe("ph1arch the archive of a project", () => {
  test("ph1arch_round_trip_reads_back_what_was_written", () => {
    const archive = fixture();
    const bytes = encodeProjectArchive(archive, sha256);
    const { manifest, archive: back } = decodeProjectArchive(bytes, sha256);
    // the same content, each section in path order
    const inOrder = (a: ProjectArchive) =>
      Object.fromEntries(
        Object.entries(a.sections).map(([name, entries]) => [
          name,
          [...entries].sort((x, y) => (x.path < y.path ? -1 : 1)),
        ]),
      );
    expect(back.project).toEqual(archive.project);
    expect(back.exportedAt).toBe(archive.exportedAt);
    expect(inOrder(back)).toEqual(inOrder(archive));
    expect(manifest).toMatchObject({
      kind: "kodel.project-archive",
      version: 1,
      project: UUID,
      epoch: 2,
      exported_at: 1_800_000_000_000,
    });
    expect(manifest.sections.map((section) => section.name)).toEqual([...ARCHIVE_SECTIONS]);
    const runs = manifest.sections.find((section) => section.name === "runs");
    expect(runs?.entries).toBe(4);
    expect(manifest.sections.find((s) => s.name === "attachments")?.unscanned).toBe(1);
    // the same archive is the same bytes, whatever order the writer gathered the entries in
    const shuffled = fixture();
    shuffled.sections.runs.reverse();
    expect(encodeProjectArchive(shuffled, sha256)).toEqual(bytes);
    // the reader of the manifest alone needs no hash
    expect(readArchiveManifest(bytes)).toEqual(manifest);
  });

  test("ph1arch_records_keep_their_ids_and_epochs", () => {
    const bytes = encodeProjectArchive(fixture(), sha256);
    const { archive } = decodeProjectArchive(bytes, sha256);
    const kept = archive.sections.runs.find((entry) => entry.path === `${RUN}/journal.jsonl`);
    const records = new TextDecoder()
      .decode(kept?.bytes)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: string; epoch: number });
    expect(records.map((record) => [record.id, record.epoch])).toEqual([
      ["0190a000-0000-7000-8000-0000000000a1", 1],
      ["0190a000-0000-7000-8000-0000000000a2", 2],
    ]);
    // a journal record without an id cannot be added to by id later, and is refused
    const noId = fixture();
    noId.sections.runs[1] = { path: `${RUN}/journal.jsonl`, bytes: text('{"v":3,"epoch":1}\n') };
    expect(messageOf(() => encodeProjectArchive(noId, sha256))).toContain("without a uuid id");
    // a record of an epoch the exporting host has not reached is not its record
    const later = fixture();
    later.project.epoch = 1;
    later.sections.settings = [{ path: "settings.yaml", bytes: settings(UUID, 1) }];
    expect(messageOf(() => encodeProjectArchive(later, sha256))).toContain(
      "past the archive's epoch",
    );
  });

  test("ph1arch_tampered_entry_is_refused", () => {
    const bytes = encodeProjectArchive(fixture(), sha256);
    const lines = new TextDecoder().decode(bytes).split("\n");
    const at = lines.findIndex((line) => line.includes("write-1.patch"));
    const entry = JSON.parse(lines[at] as string) as { data: string };
    entry.data = "--- a\n+++ c\n";
    lines[at] = JSON.stringify(entry);
    const tampered = text(lines.join("\n"));
    expect(codeOf(() => decodeProjectArchive(tampered, sha256))).toBe("ARCHIVE_INVALID");
    expect(messageOf(() => decodeProjectArchive(tampered, sha256))).toContain(
      "section runs does not match its hash",
    );
    // an entry dropped, and one cut short at the end
    const dropped = text(lines.filter((_, i) => i !== at).join("\n"));
    expect(messageOf(() => decodeProjectArchive(dropped, sha256))).toContain(
      "section runs has 3 entries",
    );
    const cut = bytes.slice(0, bytes.length - 10);
    expect(codeOf(() => decodeProjectArchive(cut, sha256))).toBe("ARCHIVE_INVALID");
    // an image changed in a single byte
    const image = new TextDecoder().decode(bytes).replace(/"data":"iVBOR/, '"data":"iVBOS');
    expect(messageOf(() => decodeProjectArchive(text(image), sha256))).toContain(
      "section attachments does not match its hash",
    );
  });

  test("ph1arch_manifest_that_lies_is_refused", () => {
    const bytes = encodeProjectArchive(fixture(), sha256);
    const [head, ...rest] = new TextDecoder().decode(bytes).split("\n");
    const lie = (change: (manifest: Record<string, unknown>) => void): Uint8Array => {
      const manifest = JSON.parse(head as string) as Record<string, unknown>;
      change(manifest);
      return text([JSON.stringify(manifest), ...rest].join("\n"));
    };
    // another project, another epoch: the project's own entry says otherwise
    const other = lie((m) => {
      m.project = "0190a000-0000-7000-8000-000000000009";
    });
    expect(messageOf(() => decodeProjectArchive(other, sha256))).toContain("names project");
    const epoch = lie((m) => {
      m.epoch = 5;
    });
    expect(codeOf(() => decodeProjectArchive(epoch, sha256))).toBe("ARCHIVE_INVALID");
    // a section left out of the manifest
    const missing = lie((m) => {
      m.sections = (m.sections as { name: string }[]).filter((s) => s.name !== "sessions");
    });
    expect(messageOf(() => decodeProjectArchive(missing, sha256))).toContain(
      "the manifest has no section sessions",
    );
    // the images are said to be scanned
    const scanned = lie((m) => {
      for (const s of m.sections as { name: string; unscanned: number }[]) s.unscanned = 0;
    });
    expect(messageOf(() => decodeProjectArchive(scanned, sha256))).toContain("unscanned");
  });

  test("ph1arch_missing_section_entries_are_refused", () => {
    // the settings carry the identity: an archive without them is no project at all
    const bytes = encodeProjectArchive(fixture(), sha256);
    const without = resign(bytes, (entries) => {
      entries.splice(
        entries.findIndex((entry) => entry.section === "settings"),
        1,
      );
    });
    expect(messageOf(() => decodeProjectArchive(without, sha256))).toContain(
      "the settings section holds settings.yaml",
    );
    const none = fixture();
    none.sections.settings = [];
    expect(codeOf(() => encodeProjectArchive(none, sha256))).toBe("ARCHIVE_INVALID");
    // the settings of another project
    const foreign = fixture();
    foreign.sections.settings = [
      { path: "settings.yaml", bytes: settings("0190a000-0000-7000-8000-000000000009") },
    ];
    expect(messageOf(() => encodeProjectArchive(foreign, sha256))).toContain(
      "is the settings of project",
    );
  });

  test("ph1arch_unknown_version_is_refused", () => {
    const bytes = encodeProjectArchive(fixture(), sha256);
    const [head, ...rest] = new TextDecoder().decode(bytes).split("\n");
    for (const [version, says] of [
      [2, "written by a newer kodel"],
      [0, "is not one this kodel reads"],
      ["1", "is not one this kodel reads"],
    ] as const) {
      const manifest = JSON.parse(head as string) as Record<string, unknown>;
      manifest.version = version;
      const other = text([JSON.stringify(manifest), ...rest].join("\n"));
      expect(codeOf(() => decodeProjectArchive(other, sha256))).toBe("UNSUPPORTED_FORMAT");
      expect(messageOf(() => readArchiveManifest(other))).toContain(says);
    }
    // not an archive of a project at all
    expect(codeOf(() => readArchiveManifest(text('{"kind":"tarball"}\n')))).toBe("ARCHIVE_INVALID");
    expect(codeOf(() => readArchiveManifest(text("PK\u0003\u0004")))).toBe("ARCHIVE_INVALID");
  });

  test("ph1arch_secret_shaped_field_is_refused", () => {
    // a field named for a credential, whatever its value
    const field = fixture();
    field.sections.runs[0] = {
      path: `${RUN}/state.json`,
      bytes: text(`{"v":3,"project":"${UUID}","claim":{"api_key":"x"}}`),
    };
    expect(codeOf(() => encodeProjectArchive(field, sha256))).toBe("SECRET_IN_RECORD");
    expect(messageOf(() => encodeProjectArchive(field, sha256))).toContain("claim.api_key");
    // a text that still has the shape of a credential, in any entry that is text
    const token = `ghp_${"A1b2C3d4E5".repeat(4)}`;
    const shaped = fixture();
    shaped.sections.sessions[2] = { path: `${SESSION}/tail.txt`, bytes: text(`push ${token}\n`) };
    expect(codeOf(() => encodeProjectArchive(shaped, sha256))).toBe("SECRET_IN_RECORD");
    expect(messageOf(() => encodeProjectArchive(shaped, sha256))).not.toContain(token);
    // in the settings of the project too (the options of a task source)
    const settingsSecret = fixture();
    settingsSecret.sections.settings = [
      {
        path: "settings.yaml",
        bytes: text(
          new TextDecoder()
            .decode(settings())
            .replace(
              "    - kind: local\n",
              "    - kind: local\n    - kind: jira\n      prefix: JR\n      options:\n        api_token: abc\n",
            ),
        ),
      },
    ];
    expect(codeOf(() => encodeProjectArchive(settingsSecret, sha256))).toBe("SECRET_IN_RECORD");
    // and an archive another writer made with one is refused by the reader, its hashes right
    const bytes = encodeProjectArchive(fixture(), sha256);
    const smuggled = resign(bytes, (entries) => {
      const entry = entries.find((e) => e.path === `${SESSION}/events.jsonl`) as { data: string };
      entry.data = '{"v":2,"id":"e1","seq":1,"type":"turn.started","authorization":"Bearer x"}\n';
    });
    expect(codeOf(() => decodeProjectArchive(smuggled, sha256))).toBe("SECRET_IN_RECORD");
    // a clone URL with a credential in it is no repository of a project
    const url = fixture();
    url.project.repositories = [
      {
        name: "widgets",
        clone_url: "https://x-access-token:s3cr3t@github.com/acme/widgets.git",
        default_branch: "main",
        primary: true,
      },
    ];
    expect(codeOf(() => encodeProjectArchive(url, sha256))).toBe("ARCHIVE_INVALID");
  });

  test("ph1arch_entries_stay_in_their_place", () => {
    const bytes = encodeProjectArchive(fixture(), sha256);
    for (const [path, says] of [
      [`../${RUN}/state.json`, "no empty, . or .. part"],
      [`${RUN}/attachments/x.png`, "belongs to the attachments section"],
      ["state.json", "must be a file of a run"],
    ] as const) {
      const moved = resign(bytes, (entries) => {
        const entry = entries.find((e) => e.path === `${RUN}/state.json`) as { path: string };
        entry.path = path;
        entries.sort((a, b) =>
          a.section === b.section ? String(a.path).localeCompare(String(b.path)) : 0,
        );
      });
      expect(codeOf(() => decodeProjectArchive(moved, sha256))).toBe("ARCHIVE_INVALID");
      expect(messageOf(() => decodeProjectArchive(moved, sha256))).toContain(says);
    }
    // text is never smuggled as base64, so every text entry is scanned
    const hidden = resign(bytes, (entries) => {
      const entry = entries.find((e) => e.path === `${SESSION}/tail.txt`) as {
        encoding: string;
        data: string;
      };
      entry.encoding = "base64";
      entry.data = Buffer.from(entry.data).toString("base64");
    });
    expect(messageOf(() => decodeProjectArchive(hidden, sha256))).toContain(
      "text is written as utf8",
    );
    // binary data outside the attachments
    const binary = fixture();
    binary.sections.runs[2] = {
      path: `${RUN}/changes/write-1.patch`,
      bytes: new Uint8Array([0xff, 0xfe]),
    };
    expect(messageOf(() => encodeProjectArchive(binary, sha256))).toContain("is not UTF-8 text");
  });
});
