/**
 * The node's audit log (`<state base>/web/audit.log`): one line a decision, a pairing, a start. A line that cannot be
 * written is said on the node's error output, with why the first time, never swallowed: a person who reads the log
 * must be able to learn that it has a hole, and what fell in it.
 */
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { redactText } from "@kodel-ai/pipeline-core";
import { plain } from "./plain";

/** Appends stamped lines to `file`; returns a promise per line for tests, which callers may ignore. */
export function auditAppender(
  file: string,
  err: (text: string) => void,
): (stamped: string) => Promise<void> {
  let failing = false;
  // One line after another, in the order they were given.
  let last: Promise<void> = Promise.resolve();
  return (stamped) => {
    last = last.then(async () => {
      try {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await appendFile(file, `${stamped}\n`, { mode: 0o600 });
        failing = false;
      } catch (error) {
        if (!failing) {
          failing = true;
          const why = error instanceof Error ? error.message : String(error);
          err(
            `kodel: the audit log cannot be written at ${plain(file)} (${plain(redactText(why))}); its lines are said here until one is written again\n`,
          );
        }
        err(`kodel: audit (not written): ${plain(redactText(stamped))}\n`);
      }
    });
    return last;
  };
}
