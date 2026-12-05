import { expect, test } from "bun:test";
import { BackgroundWatch } from "../src/node/background.ts";
import { openTarget, runHash } from "../src/node/open.ts";

/** A watch whose streams record when they were opened and closed. */
function watch() {
  const log: string[] = [];
  const background = new BackgroundWatch((node) => {
    log.push(`open ${node}`);
    return { close: () => log.push(`close ${node}`) };
  });
  return { background, log };
}

test("every node named is watched by one stream, and a node no longer named is let go", () => {
  const { background, log } = watch();
  background.sync(["remote-a", "remote-b"]);
  expect(log).toEqual(["open remote-a", "open remote-b"]);
  // The same nodes again: nothing is opened twice.
  background.sync(["remote-b", "remote-a"]);
  expect(log).toHaveLength(2);
  // `remote-a` is opened in the window now, and `local` is shown no more: watched in the background.
  background.sync(["remote-b", "local"]);
  expect(log.slice(2)).toEqual(["close remote-a", "open local"]);
  expect(background.watched().sort()).toEqual(["local", "remote-b"]);
  background.close();
  expect(log.slice(4).sort()).toEqual(["close local", "close remote-b"]);
  expect(background.watched()).toEqual([]);
});

test("a click opens the run on the open node by its address alone", () => {
  const did: string[] = [];
  openTarget(
    { node: "local", run: "r 1/x" },
    { current: "local", select: (n) => did.push(`select ${n}`), go: (h) => did.push(`go ${h}`) },
  );
  expect(did).toEqual([`go ${runHash("r 1/x")}`]);
  expect(runHash("r 1/x")).toBe("#/run/r%201%2Fx");
});

test("a click on a run of another node sets the address, then opens that node", () => {
  const did: string[] = [];
  openTarget(
    { node: "n-remote", run: "r2" },
    { current: "local", select: (n) => did.push(`select ${n}`), go: (h) => did.push(`go ${h}`) },
  );
  expect(did).toEqual(["go #/run/r2", "select n-remote"]);
});
