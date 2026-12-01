import { expect, test } from "bun:test";
import { cliView, loadStatus, statusText } from "../src/kodel-status.ts";

test("a found kodel is shown with its version", async () => {
  const status = await loadStatus(async () => ({ version: "1.2.3" }));
  expect(status).toEqual({ kind: "ok", version: "1.2.3" });
  expect(statusText(status)).toBe("kodel 1.2.3");
});

test("a failure is shown with its code", async () => {
  const status = await loadStatus(async () => {
    throw { code: "KODEL_NOT_FOUND", message: "kodel was not found" };
  });
  expect(statusText(status)).toBe("KODEL_NOT_FOUND: kodel was not found");
});

const installed = {
  path: "/usr/local/bin/kodel",
  state: "ours" as const,
  current: true,
  in_path: true,
  available: true,
};

test("the kodel command: installed, missing, another kodel, a conflict, a dev build", () => {
  expect(cliView(installed)).toEqual({
    text: "The kodel command is installed: /usr/local/bin/kodel",
    action: null,
  });
  expect(cliView({ ...installed, state: "missing", current: false }).action).toBe("install");
  expect(cliView({ ...installed, current: false }).action).toBe("install");
  expect(cliView({ ...installed, state: "foreign", current: false }).action).toBe("replace");
  expect(cliView({ code: "CLI_CONFLICT", message: "x is another kodel" }).action).toBe("replace");
  expect(cliView({ code: "CLI_CANCELLED", message: "no password" })).toEqual({
    text: "CLI_CANCELLED: no password",
    action: null,
  });
  expect(cliView({ ...installed, available: false }).action).toBe(null);
  expect(cliView({ ...installed, in_path: false }).text).toContain("not in your PATH");
});
