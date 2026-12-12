import "./setup-window.ts";
import { afterEach, expect, test } from "bun:test";
import { Channel } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import {
  type CliCommandStatus,
  cliCommandStatus,
  installCliCommand,
  isCommandError,
  kodelVersion,
  type NodesAnswer,
  nodeConfig,
  nodeSetup,
  nodeStart,
  nodesWatchListen,
  notify,
  notifyListen,
  type WatchMessage,
  windowOpen,
} from "../src/bridge.ts";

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
    if (cmd === "node_config") return { socket: "/home/a/.kodel/run/node.sock", canStart: true };
  });
  expect(await nodeConfig()).toEqual({ socket: "/home/a/.kodel/run/node.sock", canStart: true });
});

test("nodeStart calls node_start with no argument and passes its refusal on", async () => {
  const calls: { cmd: string; args: unknown }[] = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args });
    return { outcome: "started", pid: 4242, log: "/home/a/.kodel/desktop/node.log" };
  });
  expect(await nodeStart()).toEqual({
    outcome: "started",
    pid: 4242,
    log: "/home/a/.kodel/desktop/node.log",
  });
  expect(calls).toEqual([{ cmd: "node_start", args: {} }]);
  mockIPC(() => {
    throw {
      code: "NODE_START_FAILED",
      message: "kodel daemon exited with code 78: kodel: refused",
    };
  });
  await expect(nodeStart()).rejects.toEqual({
    code: "NODE_START_FAILED",
    message: "kodel daemon exited with code 78: kodel: refused",
  });
});

test("installCliCommand passes replace and returns the new status", async () => {
  const calls: { cmd: string; args: unknown }[] = [];
  const status = {
    path: "/usr/local/bin/kodel",
    state: "ours",
    current: true,
    in_path: true,
    available: true,
  };
  mockIPC((cmd, args) => {
    calls.push({ cmd, args });
    return status;
  });
  expect(await installCliCommand()).toEqual(status as CliCommandStatus);
  expect(await installCliCommand(true)).toEqual(status as CliCommandStatus);
  expect(await cliCommandStatus()).toEqual(status as CliCommandStatus);
  expect(calls).toEqual([
    { cmd: "install_cli_command", args: { replace: false } },
    { cmd: "install_cli_command", args: { replace: true } },
    { cmd: "cli_command_status", args: {} },
  ]);
});

test("a conflict comes through as CLI_CONFLICT", async () => {
  mockIPC(() => {
    throw { code: "CLI_CONFLICT", message: "/usr/local/bin/kodel is another kodel" };
  });
  const error = await installCliCommand().catch((e: unknown) => e);
  expect(error).toEqual({ code: "CLI_CONFLICT", message: "/usr/local/bin/kodel is another kodel" });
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

test("notify sends the run a click on it opens", async () => {
  const calls: [string, unknown][] = [];
  mockIPC((cmd, args) => {
    calls.push([cmd, args]);
    return null;
  });
  await notify("Gate", "", { node: "local", run: "r1" });
  expect(calls).toEqual([
    ["notify", { title: "Gate", body: "", target: { node: "local", run: "r1" } }],
  ]);
});

test("notifyListen hands the window's channel to notify_listen", async () => {
  const calls: [string, unknown][] = [];
  mockIPC((cmd, args) => {
    calls.push([cmd, args]);
    return null;
  });
  const channel = new Channel<{ node: string; run: string }>();
  await notifyListen(channel);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.[0]).toBe("notify_listen");
  expect((calls[0]?.[1] as { channel?: unknown } | undefined)?.channel).toBe(channel);
});

test("a refused notification comes back as NOTIFY_INVALID", async () => {
  mockIPC(() => {
    throw { code: "NOTIFY_INVALID", message: "a notification needs a title" };
  });
  const error = await notify("", "x").catch((e: unknown) => e);
  expect(error).toEqual({ code: "NOTIFY_INVALID", message: "a notification needs a title" });
});

test("tasknshz windowOpen and nodesWatchListen reach their commands", async () => {
  const calls: [string, unknown][] = [];
  mockIPC((cmd, args) => {
    calls.push([cmd, args]);
    return cmd === "window_open" ? { window: "node-1" } : null;
  });
  expect(await windowOpen()).toEqual({ window: "node-1" });
  await windowOpen("box");
  const channel = new Channel<WatchMessage>();
  await nodesWatchListen(channel);
  expect(calls.slice(0, 2)).toEqual([
    ["window_open", {}],
    ["window_open", { id: "box" }],
  ]);
  expect(calls[2]?.[0]).toBe("nodes_watch_listen");
});

test("tasknshz nodeSetup hands on or off to node_setup and returns the list", async () => {
  const seen: unknown[] = [];
  const list: NodesAnswer = {
    current: "local",
    nodes: [],
    setup: { local: "on", onboarding: false, canStart: true },
  };
  mockIPC((cmd, args) => {
    if (cmd === "node_setup") {
      seen.push(args);
      return list;
    }
  });
  expect(await nodeSetup("on")).toEqual(list);
  expect(seen).toEqual([{ local: "on" }]);
});
