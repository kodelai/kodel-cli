/**
 * The node's audit log: a line that cannot be written is said on the error output, with the reason once and the line
 * itself each time, redacted; a line written again ends that.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditAppender } from "../src/audit-log";

const SECRET = `sk-ant-${"q".repeat(10)}${"Z9".repeat(8)}`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kodel-audit-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the audit log", () => {
  test("review_audit_lines_are_appended_in_order", async () => {
    const file = join(dir, "web", "audit.log");
    let err = "";
    const append = auditAppender(file, (t) => {
      err += t;
    });
    void append("one");
    await append("two");
    expect(readFileSync(file, "utf8")).toBe("one\ntwo\n");
    expect(err).toBe("");
  });

  test("review_audit_line_that_cannot_be_written_is_said_not_swallowed", async () => {
    // the folder of the log is a file: nothing can be written there
    writeFileSync(join(dir, "web"), "");
    const file = join(dir, "web", "audit.log");
    let err = "";
    const append = auditAppender(file, (t) => {
      err += t;
    });
    await append(`device d1 paired with ${SECRET}`);
    await append("device d1 approved r_1 g#1");
    expect(err.match(/cannot be written/g)?.length).toBe(1);
    expect(err).toContain("audit (not written): device d1 paired with");
    expect(err).toContain("audit (not written): device d1 approved r_1 g#1");
    expect(err).not.toContain(SECRET);
  });
});
