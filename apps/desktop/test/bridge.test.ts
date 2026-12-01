import "./setup-window.ts";
import { afterEach, expect, test } from "bun:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { isCommandError, kodelVersion, notify, traySetWaiting } from "../src/bridge.ts";

afterEach(() => clearMocks());

test("kodelVersion calls the kodel_version command and returns its answer", async () => {
  const calls: string[] = [];
  mockIPC((cmd) => {
    calls.push(cmd);
    if (cmd === "kodel_version") return { version: "0.1.0" };
  });
  expect(await kodelVersion()).toEqual({ version: "0.1.0" });
  expect(calls).toEqual(["kodel_version"]);
});

test("a command error comes through with its code and message", async () => {
  mockIPC(() => {
    throw { code: "KODEL_NOT_FOUND", message: "kodel was not found" };
  });
  const error = await kodelVersion().catch((e: unknown) => e);
  expect(error).toEqual({ code: "KODEL_NOT_FOUND", message: "kodel was not found" });
});

test("any other rejection becomes a BRIDGE_ERROR", async () => {
  mockIPC(() => {
    throw "Command kodel_version not allowed by ACL";
  });
  const error = await kodelVersion().catch((e: unknown) => e);
  expect(isCommandError(error)).toBe(true);
  expect(error).toEqual({
    code: "BRIDGE_ERROR",
    message: "Command kodel_version not allowed by ACL",
  });
});

test("notify sends the title and the body to the notify command", async () => {
  const calls: [string, unknown][] = [];
  mockIPC((cmd, args) => {
    calls.push([cmd, args]);
    return null;
  });
  await notify("Gate: review", "Run r1 waits for you");
  expect(calls).toEqual([["notify", { title: "Gate: review", body: "Run r1 waits for you" }]]);
});

test("a refused notification comes back as NOTIFY_INVALID", async () => {
  mockIPC(() => {
    throw { code: "NOTIFY_INVALID", message: "a notification needs a title" };
  });
  const error = await notify("", "x").catch((e: unknown) => e);
  expect(error).toEqual({ code: "NOTIFY_INVALID", message: "a notification needs a title" });
});

test("traySetWaiting sends the count to tray_set_waiting", async () => {
  const calls: [string, unknown][] = [];
  mockIPC((cmd, args) => {
    calls.push([cmd, args]);
    return null;
  });
  await traySetWaiting(3);
  expect(calls).toEqual([["tray_set_waiting", { count: 3 }]]);
});
