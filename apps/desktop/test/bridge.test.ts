import "./setup-window.ts";
import { afterEach, expect, test } from "bun:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { isCommandError, kodelVersion, nodeConfig } from "../src/bridge.ts";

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

test("nodeConfig calls the node_config command and returns its answer", async () => {
  mockIPC((cmd) => {
    if (cmd === "node_config") return { address: "http://127.0.0.1:4317", token: null };
  });
  expect(await nodeConfig()).toEqual({ address: "http://127.0.0.1:4317", token: null });
});
