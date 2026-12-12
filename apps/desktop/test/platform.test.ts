import "./setup-window.ts";
import { afterEach, expect, test } from "bun:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { NOTIFY_BODY_MAX, NOTIFY_TITLE_MAX } from "../src/bridge.ts";
import { clean, clip, desktopPlatform, tell } from "../src/platform.ts";

afterEach(() => clearMocks());

/** The `notify` calls the platform made, and what it warned about, once its promises have settled. */
async function run(note: { title: string; body: string; runId?: string }, answer?: () => unknown) {
  const calls: unknown[] = [];
  const warnings: string[] = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args });
    return answer ? answer() : null;
  });
  desktopPlatform((m) => warnings.push(m)).notify?.(note);
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { calls, warnings };
}

test("notify hands the title and the body to the notify command", async () => {
  const { calls, warnings } = await run({ title: "Gate", body: "Run r1 waits", runId: "r1" });
  expect(calls).toEqual([{ cmd: "notify", args: { title: "Gate", body: "Run r1 waits" } }]);
  expect(warnings).toEqual([]);
});

test("tell names the run a click opens", async () => {
  const calls: unknown[] = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args });
    return null;
  });
  tell({ title: "Failed: ship\tit", body: "etude · build" }, { node: "n-1", run: "r-9" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(calls).toEqual([
    {
      cmd: "notify",
      args: {
        title: "Failed: ship it",
        body: "etude · build",
        target: { node: "n-1", run: "r-9" },
      },
    },
  ]);
});

test("notify keeps the text within what the command takes", async () => {
  const { calls } = await run({
    title: `a\tb\n${"т".repeat(200)}`,
    body: `line\nnext\u001b[2J${"x".repeat(2000)}`,
  });
  const args = (calls[0] as { args: { title: string; body: string } }).args;
  expect(Array.from(args.title)).toHaveLength(NOTIFY_TITLE_MAX);
  expect(args.title.startsWith("a b ")).toBe(true);
  expect(args.title.endsWith("…")).toBe(true);
  expect(Array.from(args.body)).toHaveLength(NOTIFY_BODY_MAX);
  expect(args.body.startsWith("line\nnext[2Jx")).toBe(true);
});

test("a note without a title is not sent", async () => {
  const { calls, warnings } = await run({ title: " \n ", body: "x" });
  expect(calls).toEqual([]);
  expect(warnings).toHaveLength(1);
});

test("a refusal is warned about, not thrown", async () => {
  const { warnings } = await run({ title: "Gate", body: "" }, () => {
    throw { code: "NOTIFY_FAILED", message: "no notification server" };
  });
  expect(warnings).toEqual(["notify: NOTIFY_FAILED: no notification server"]);
});

test("the desktop does not offer to open a terminal yet", () => {
  expect(desktopPlatform().openInTerminal).toBeUndefined();
});

test("clip counts characters, not UTF-16 units", () => {
  expect(clip("😀😀😀", 3)).toBe("😀😀😀");
  expect(clip("😀😀😀😀", 3)).toBe("😀😀…");
  expect(clean("a\r\nb\u0007", true)).toBe("a \nb");
});

test("pickFolder asks the pick_folder command and answers its folder, or nothing when cancelled", async () => {
  const calls: unknown[] = [];
  let answer: { path: string | null } = { path: "/Users/me/code/app" };
  mockIPC((cmd, args) => {
    calls.push({ cmd, args });
    return answer;
  });
  const platform = desktopPlatform(() => undefined);
  expect(await platform.pickFolder?.("Choose\nthe folder")).toBe("/Users/me/code/app");
  expect(calls).toEqual([{ cmd: "pick_folder", args: { title: "Choose the folder" } }]);
  answer = { path: null };
  expect(await platform.pickFolder?.("Choose")).toBeUndefined();
});

test("a chooser that fails is warned about and answers nothing", async () => {
  const warnings: string[] = [];
  mockIPC(() => {
    throw { code: "PICK_FAILED", message: "no display" };
  });
  expect(await desktopPlatform((m) => warnings.push(m)).pickFolder?.("Choose")).toBeUndefined();
  expect(warnings).toEqual(["pickFolder: PICK_FAILED: no display"]);
});
