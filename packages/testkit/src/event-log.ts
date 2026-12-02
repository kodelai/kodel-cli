import { existsSync, readFileSync } from "node:fs";

/**
 * The events a fake program appended to its log, one JSON line each. A line still being written is left for the
 * next read: an append is not atomic for a reader (Linux copies a write that crosses a page one page at a time), so
 * only a line that ends in a newline is complete.
 */
export const readEventLog = (log: string): Record<string, unknown>[] =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .split("\n")
        .slice(0, -1)
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];
