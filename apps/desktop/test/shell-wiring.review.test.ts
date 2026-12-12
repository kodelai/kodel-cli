/**
 * The wiring of the shell (shell.tsx) that no other test drives: the update line at the foot of the left column
 * (`UpdateLine` with `update.ts`), the opener of a forwarded port on a remote node (`openForward`, through a tunnel of
 * the app's own) and the click on a notification (`notifyListen`, `node/open.ts`). The shell runs against a fake IPC,
 * as the other shell tests do; the update checks are fired by the test instead of waiting for their timers.
 */
import "./setup-window.ts";
import { installMiniDom } from "./mini-dom.ts";

const { body } = installMiniDom("#/");

import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Platform } from "@kodel-ai/ui";
import { PlatformContext } from "@kodel-ai/ui";
import type { Channel } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { h, options, render, type VNode } from "preact";
import type {
  NodeEntry,
  NoteTarget,
  UpdateCheck,
  UpdateInstall,
  UpdateNode,
  UpdateProgress,
} from "../src/bridge.ts";
import { Shell } from "../src/shell.tsx";
import { CHECK_EVERY_MS, FIRST_CHECK_MS } from "../src/update.ts";

/** One answer that serves every `/v1` read of these screens: a node with one project and nothing in it. */
const EVERYTHING = {
  ok: true,
  projects: [{ id: "p", state: "active" }],
  entries: [],
  managers: [],
  workers: [],
  sessions: [],
  proposals: 0,
  device: { id: "d", name: "test" },
  project: "p",
  source: "project",
  node: { pid: 1, started: 0, build: "0.1.0", url: "", mcp: false, ask: false },
};

const LOCAL: NodeEntry = { id: "local", kind: "local", name: "This node", address: "" };
const REMOTE: NodeEntry = {
  id: "n-remote",
  kind: "remote",
  name: "Build box",
  address: "https://box.example:4317",
};

interface Fake {
  /** Every IPC command, in order, with its arguments. */
  calls: { cmd: string; args: Record<string, unknown> }[];
  /** What `update_check` answers next: a check, or a thrown command error. */
  check: UpdateCheck | { code: string; message: string };
  /** The progress channel of the running install, and how to end it. */
  install?: {
    channel: Channel<UpdateProgress>;
    resolve: () => void;
    reject: (e: unknown) => void;
  };
  /** The channel the shell listens to notification clicks on. */
  notes?: Channel<NoteTarget>;
  nodes: NodeEntry[];
  current: string;
}

function updateCheckOf(install: UpdateInstall, node: UpdateNode = "app"): UpdateCheck {
  return {
    install,
    current: "0.1.0",
    available: {
      version: "0.2.0",
      notes: null,
      date: null,
      page: "https://github.com/kodelai/kodel/releases/tag/v0.2.0",
    },
    node,
  };
}

function fakeShellIpc(nodes: NodeEntry[] = [LOCAL], current = "local"): Fake {
  const fake: Fake = {
    calls: [],
    check: { install: "none", current: "0.1.0", available: null, node: "none" },
    nodes,
    current,
  };
  mockIPC((cmd, args) => {
    const a = (args ?? {}) as Record<string, unknown>;
    fake.calls.push({ cmd, args: a });
    switch (cmd) {
      case "node_config":
        return { socket: "/test/node.sock", canStart: false };
      case "nodes_list":
        return { current: fake.current, nodes: fake.nodes };
      case "node_select": {
        const id = a.id as string;
        if (!fake.nodes.some((n) => n.id === id))
          throw { code: "NODE_UNKNOWN", message: `no node ${id}` };
        fake.current = id;
        return { current: fake.current, nodes: fake.nodes };
      }
      case "node_fetch":
        return {
          status: 200,
          headers: [
            ["content-type", "application/json"],
            ["kodel-api", "1"],
          ],
          body: JSON.stringify(EVERYTHING),
        };
      case "node_stream_open":
        return {
          id: 1,
          status: 200,
          headers: [
            ["content-type", "text/event-stream"],
            ["kodel-api", "1"],
          ],
        };
      case "cli_command_status":
        return { state: "installed", path: "/usr/local/bin/kodel" };
      case "kodel_version":
        throw { code: "KODEL_NOT_FOUND", message: "not in this test" };
      case "update_check":
        if ("code" in fake.check) throw fake.check;
        return fake.check;
      case "update_install":
        return new Promise<void>((resolve, reject) => {
          fake.install = { channel: a.onProgress as Channel<UpdateProgress>, resolve, reject };
        });
      case "notify_listen":
        fake.notes = a.channel as Channel<NoteTarget>;
        return null;
      case "forward_tunnel":
        return { port: 49_152 };
      default:
        return null;
    }
  });
  return fake;
}

/** Delivers `message` on a channel as the Rust side does. */
function send<T>(channel: Channel<T>, index: number, message: T) {
  const internals = (
    globalThis as { __TAURI_INTERNALS__?: { runCallback(id: number, d: unknown): void } }
  ).__TAURI_INTERNALS__;
  internals?.runCallback(channel.id, { message, index });
}

// The update checks wait 10 s and then 6 h: their timers are held here and fired by the test.
const realSetTimeout = globalThis.setTimeout;
let held: (() => void)[] = [];
function holdUpdateTimers() {
  held = [];
  const fake = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms === FIRST_CHECK_MS || ms === CHECK_EVERY_MS) {
      held.push(fn);
      return held.length as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(fn, ms, ...rest);
  }) as unknown as typeof setTimeout;
  globalThis.setTimeout = fake;
}
/** Fires the update checks that are due now. */
function fireChecks() {
  const due = held.splice(0);
  for (const fn of due) fn();
}

// The platform the shell hands its screens, read from the Provider as it is rendered.
let platform: Platform | undefined;
const previousVnode = options.vnode;
options.vnode = (vnode: VNode) => {
  if (vnode.type === PlatformContext.Provider) {
    platform = (vnode.props as unknown as { value: Platform }).value;
  }
  previousVnode?.(vnode);
};

const root = body as unknown as Element;
const state = () => body.find("#node-state")?.getAttribute("data-state");
const location = () => (globalThis as unknown as { location: { hash: string } }).location;

async function until(what: string, ok: () => boolean, ms = 3_000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what} (state ${state()})`);
    await new Promise((r) => realSetTimeout(r, 10));
  }
}

beforeEach(() => {
  holdUpdateTimers();
  platform = undefined;
  location().hash = "#/";
});

afterEach(() => {
  render(null, root);
  clearMocks();
  globalThis.setTimeout = realSetTimeout;
});

// --- the update line --------------------------------------------------------------------------------------------

test("review_update_line_says_nothing_until_a_check_finds_a_newer_release", async () => {
  const fake = fakeShellIpc();
  render(h(Shell, null), root);
  await until("the node ready", () => state() === "ready");
  // No check before its timer: the node comes first.
  expect(fake.calls.some((c) => c.cmd === "update_check")).toBe(false);
  expect(body.find("#update")).toBeUndefined();

  // A failed check is quiet.
  fake.check = { code: "UPDATE_FAILED", message: "offline" };
  fireChecks();
  await until("the check", () => fake.calls.some((c) => c.cmd === "update_check"));
  await new Promise((r) => realSetTimeout(r, 20));
  expect(body.find("#update")).toBeUndefined();

  // The next one (every six hours) finds a release the app installs itself.
  fake.check = updateCheckOf("replace");
  fireChecks();
  await until("the update line", () => body.find("#update") !== undefined);
  expect(body.find("#update")?.getAttribute("data-state")).toBe("available");
  expect(body.find("#update-text")?.textContent).toBe("Kodel 0.2.0 is out.");
  expect(body.find("#update-install")?.textContent).toBe("Install and restart");
  expect(body.find("#update-note")?.textContent).toContain("The node restarts with it");
});

test("review_update_line_installs_on_click_shows_progress_and_a_return_is_a_failure", async () => {
  const fake = fakeShellIpc();
  fake.check = updateCheckOf("replace");
  render(h(Shell, null), root);
  await until("the node ready", () => state() === "ready");
  fireChecks();
  await until("the install button", () => body.find("#update-install") !== undefined);

  body.find("#update-install")?.fire("click");
  await until("the install", () => fake.install !== undefined);
  expect(body.find("#update")?.getAttribute("data-state")).toBe("installing");
  expect(body.find("#update-text")?.textContent).toBe("Starting the update…");
  expect(body.find("#update-install")).toBeUndefined();

  const install = fake.install;
  if (install === undefined) throw new Error("no install");
  send<UpdateProgress>(install.channel, 0, { step: "downloading", done: 50, total: 200 });
  await until("the progress", () => body.find("#update-text")?.textContent === "Downloading… 25%");

  // A check that falls due while the install runs does not ask, nor replace what is shown.
  const checks = fake.calls.filter((c) => c.cmd === "update_check").length;
  fireChecks();
  await new Promise((r) => realSetTimeout(r, 20));
  expect(fake.calls.filter((c) => c.cmd === "update_check").length).toBe(checks);
  expect(body.find("#update")?.getAttribute("data-state")).toBe("installing");

  // On success the app restarts before the call returns: a return is a failure, offered again.
  install.resolve();
  await until("the failure", () => body.find("#update")?.getAttribute("data-state") === "failed");
  expect(body.find("#update-text")?.textContent).toBe(
    "The update to 0.2.0 failed: the app did not restart",
  );
  expect(body.find("#update-install")?.textContent).toBe("Try again");
});

test("review_update_line_a_refused_install_says_why_and_a_retry_installs_again", async () => {
  const fake = fakeShellIpc();
  fake.check = updateCheckOf("replace", "theirs");
  render(h(Shell, null), root);
  await until("the node ready", () => state() === "ready");
  fireChecks();
  await until("the install button", () => body.find("#update-install") !== undefined);
  expect(body.find("#update-note")?.textContent).toBe(
    "Your node keeps the old kodel: restart it to run 0.2.0.",
  );

  body.find("#update-install")?.fire("click");
  await until("the install", () => fake.install !== undefined);
  fake.install?.reject({ code: "UPDATE_BUSY", message: "an install is already running" });
  await until("the failure", () => body.find("#update")?.getAttribute("data-state") === "failed");
  expect(body.find("#update-text")?.textContent).toBe(
    "The update to 0.2.0 failed: an install is already running",
  );

  fake.install = undefined;
  body.find("#update-install")?.fire("click");
  await until("the second install", () => fake.install !== undefined);
  expect(fake.calls.filter((c) => c.cmd === "update_install").length).toBe(2);
  expect(body.find("#update")?.getAttribute("data-state")).toBe("installing");
});

test("review_update_line_an_install_refused_as_unavailable_says_so_and_the_next_check_decides_again", async () => {
  const fake = fakeShellIpc();
  fake.check = updateCheckOf("replace");
  render(h(Shell, null), root);
  await until("the node ready", () => state() === "ready");
  fireChecks();
  await until("the install button", () => body.find("#update-install") !== undefined);

  body.find("#update-install")?.fire("click");
  await until("the install", () => fake.install !== undefined);
  fake.install?.reject({
    code: "UPDATE_UNAVAILABLE",
    message: "this app does not install updates itself: install the new package",
  });
  await until("the failure", () => body.find("#update")?.getAttribute("data-state") === "failed");
  expect(body.find("#update-text")?.textContent).toBe(
    "The update to 0.2.0 failed: this app does not install updates itself: install the new package",
  );

  // The next check is asked again once the install is over, and what it says replaces the failure: here the
  // build turns out to be one that downloads, so the line links to the release and offers no install.
  fake.install = undefined;
  fake.check = updateCheckOf("download");
  fireChecks();
  await until("the download link", () => body.find("#update-download") !== undefined);
  expect(body.find("#update")?.getAttribute("data-state")).toBe("available");
  expect(body.find("#update-install")).toBeUndefined();
  expect(fake.calls.filter((c) => c.cmd === "update_install").length).toBe(1);
});

test("review_update_line_a_deb_links_to_the_release_and_installs_nothing", async () => {
  const fake = fakeShellIpc();
  fake.check = updateCheckOf("download");
  render(h(Shell, null), root);
  await until("the node ready", () => state() === "ready");
  fireChecks();
  await until("the download link", () => body.find("#update-download") !== undefined);
  expect(body.find("#update-download")?.getAttribute("href")).toBe(
    "https://github.com/kodelai/kodel/releases/tag/v0.2.0",
  );
  expect(body.find("#update-install")).toBeUndefined();
  expect(fake.calls.some((c) => c.cmd === "update_install")).toBe(false);
});

test("review_update_line_a_build_without_an_updater_shows_nothing", async () => {
  const fake = fakeShellIpc();
  fake.check = { ...updateCheckOf("none"), node: "none" };
  render(h(Shell, null), root);
  await until("the node ready", () => state() === "ready");
  fireChecks();
  await until("the check", () => fake.calls.some((c) => c.cmd === "update_check"));
  await new Promise((r) => realSetTimeout(r, 20));
  expect(body.find("#update")).toBeUndefined();
});

// --- a forwarded port -------------------------------------------------------------------------------------------

test("review_open_forward_on_this_machine_s_node_opens_the_link_as_given_without_a_tunnel", async () => {
  const fake = fakeShellIpc();
  render(h(Shell, null), root);
  await until("the node ready", () => state() === "ready");
  const open = platform?.openForward;
  if (open === undefined) throw new Error("the shell offers no openForward");
  const url = "http://127.0.0.1:4317/v1/forwards/f1/open?t=one-time#/app";
  await open({ project: "p", id: "f1", url, local: true });
  expect(fake.calls.some((c) => c.cmd === "forward_tunnel")).toBe(false);
  const opened = fake.calls.filter((c) => c.cmd === "open_external");
  expect(opened.map((c) => c.args.url)).toEqual([url]);
});

test("review_open_forward_on_a_remote_node_goes_through_the_app_s_tunnel_with_its_path_and_query", async () => {
  const fake = fakeShellIpc([LOCAL, REMOTE], REMOTE.id);
  render(h(Shell, null), root);
  await until("the remote node opened", () => platform?.remoteNode === REMOTE.address);
  const open = platform?.openForward;
  if (open === undefined) throw new Error("the shell offers no openForward");
  await open({
    project: "p",
    id: "f1",
    url: "https://box.example:4317/forward/f1/app/page?x=1&y=2",
    local: false,
  });
  const tunnel = fake.calls.filter((c) => c.cmd === "forward_tunnel");
  expect(tunnel.map((c) => c.args)).toEqual([{ id: REMOTE.id, project: "p", forward: "f1" }]);
  // The tunnel is on this machine: the remote node's host never reaches the browser.
  const opened = fake.calls.filter((c) => c.cmd === "open_external").map((c) => c.args.url);
  expect(opened).toEqual(["http://ws-f1.localhost:49152/forward/f1/app/page?x=1&y=2"]);
});

test("review_open_forward_on_a_remote_node_keeps_the_link_s_fragment", async () => {
  const fake = fakeShellIpc([LOCAL, REMOTE], REMOTE.id);
  render(h(Shell, null), root);
  await until("the remote node opened", () => platform?.remoteNode === REMOTE.address);
  await platform?.openForward?.({
    project: "p",
    id: "f1",
    url: "https://box.example:4317/forward/f1/?x=1#/settings",
    local: false,
  });
  const opened = fake.calls.filter((c) => c.cmd === "open_external").map((c) => c.args.url);
  expect(opened).toEqual(["http://ws-f1.localhost:49152/forward/f1/?x=1#/settings"]);
});

test("review_open_forward_a_refused_tunnel_opens_nothing_and_comes_back_to_the_screen", async () => {
  const fake = fakeShellIpc([LOCAL, REMOTE], REMOTE.id);
  render(h(Shell, null), root);
  await until("the remote node opened", () => platform?.remoteNode === REMOTE.address);
  clearMocks();
  mockIPC((cmd, args) => {
    fake.calls.push({ cmd, args: (args ?? {}) as Record<string, unknown> });
    if (cmd === "forward_tunnel")
      throw { code: "NODE_UNREACHABLE", message: "the node does not answer" };
    return null;
  });
  const open = platform?.openForward;
  if (open === undefined) throw new Error("the shell offers no openForward");
  await expect(
    open({ project: "p", id: "f1", url: "https://box.example:4317/forward/f1/", local: false }),
  ).rejects.toMatchObject({ code: "NODE_UNREACHABLE" });
  expect(fake.calls.some((c) => c.cmd === "open_external")).toBe(false);
});

// --- a click on a notification ----------------------------------------------------------------------------------

test("review_notification_click_on_the_open_node_shows_the_run_and_switches_nothing", async () => {
  const fake = fakeShellIpc();
  render(h(Shell, null), root);
  await until("the node ready", () => state() === "ready");
  await until("the notification channel", () => fake.notes !== undefined);
  const notes = fake.notes;
  if (notes === undefined) throw new Error("no channel");
  send<NoteTarget>(notes, 0, { node: "local", run: "r 1/x" });
  await until("the run's address", () => location().hash === "#/run/r%201%2Fx");
  expect(fake.calls.some((c) => c.cmd === "node_select")).toBe(false);
});

test("review_notification_click_on_another_node_opens_that_node_on_the_run", async () => {
  const fake = fakeShellIpc([LOCAL, REMOTE], "local");
  render(h(Shell, null), root);
  await until("the node ready", () => state() === "ready");
  await until("the notification channel", () => fake.notes !== undefined);
  const notes = fake.notes;
  if (notes === undefined) throw new Error("no channel");
  send<NoteTarget>(notes, 0, { node: REMOTE.id, run: "r2" });
  await until("the node switch", () => fake.calls.some((c) => c.cmd === "node_select"));
  expect(location().hash).toBe("#/run/r2");
  expect(fake.calls.filter((c) => c.cmd === "node_select").map((c) => c.args.id)).toEqual([
    REMOTE.id,
  ]);
  await until("the remote node open", () => platform?.remoteNode === REMOTE.address);
});

test("review_notification_click_on_a_forgotten_node_leaves_the_window_as_it_is", async () => {
  const fake = fakeShellIpc([LOCAL], "local");
  render(h(Shell, null), root);
  await until("the node ready", () => state() === "ready");
  await until("the notification channel", () => fake.notes !== undefined);
  const notes = fake.notes;
  if (notes === undefined) throw new Error("no channel");
  location().hash = "#/";
  send<NoteTarget>(notes, 0, { node: "n-forgotten", run: "r9" });
  await new Promise((r) => realSetTimeout(r, 30));
  expect(location().hash).toBe("#/");
});
