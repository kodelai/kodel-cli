/**
 * The policies of a task source and the plugin doctor from the window and from a terminal on the node (T-48 as
 * revised on 2026-12-07, `docs/plugins.md`, "Policies"): `POST /v1/projects/{id}/sources/{source}/policies`,
 * `GET /v1/projects/{id}/plugins/doctor`, `kodel plugin policy` and `kodel plugin doctor --json`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trackerSource, writePlugin } from "../../local/test/helpers/plugins";
import { autostartOf, autostartWords, pluginBanner } from "../../ui/src/plugins-model";
import { runCli } from "../src/cli";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebRequest, type WebResponse } from "../src/web/handler";
import { nodePlugins } from "../src/web/plugins";
import { matchRoute } from "../src/web/scope";
import { sourceOf } from "./web-source";

const HOST = "127.0.0.1:4317";
const ASSETS = { html: "<html></html>", js: "app()", css: "body{}" };
const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

let state: string;
let root: string;
let plugin: string;
beforeEach(async () => {
  state = await mkdtemp(join(tmpdir(), "kodel-ghpol-state-"));
  root = await mkdtemp(join(tmpdir(), "kodel-ghpol-root-"));
  await mkdir(join(root, ".kodel"), { recursive: true });
  await writeFile(join(root, ".kodel", "config.yaml"), "");
  plugin = writePlugin(
    join(state, "plugins", "local", "acme"),
    "acme",
    trackerSource("return { tasks: [], truncated: false, problems: [] };"),
    { env: ["ACME_TOKEN"] },
  );
});
afterEach(async () => {
  await rm(state, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

const env = () => ({
  KODEL_STATE_DIR: state,
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
});

async function setup() {
  const audit: string[] = [];
  const devices = new DeviceStore(join(state, "web"));
  const handler = createHandler({
    source: sourceOf([{ id: "a", api: await demoApi(Date.now()) }]),
    devices,
    assets: ASSETS,
    secureCookie: false,
    audit: (line) => audit.push(line),
    plugins: nodePlugins({
      base: state,
      env: env(),
      rootOf: async (id) => (id === "a" ? root : undefined),
    }),
  });
  const paired = await devices.redeemPairing((await devices.createPairing()).code, "phone");
  const cookie = paired?.credential ?? "";
  const call = (method: string, path: string, body?: unknown) => {
    const headers: WebRequest["headers"] = { host: HOST, cookie: `kodel_device=${cookie}` };
    if (method !== "GET") {
      headers.origin = `http://${HOST}`;
      headers["content-type"] = "application/json";
    }
    const url = new URL(path, `http://${HOST}`);
    return handler.handle({
      method,
      path: url.pathname,
      query: url.searchParams,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ip: "10.0.0.5",
      peer: "10.0.0.5",
    } as WebRequest);
  };
  return { call, audit };
}

async function cli(args: string[], interactive = false) {
  let out = "";
  let err = "";
  const code = await runCli(args, {
    cwd: root,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    interactive,
    environment: env(),
    confirm: async () => true,
    select: async () => [],
    readStdin: async () => "",
  });
  return { code, out, err };
}

describe("ghpol the window's model", () => {
  test("ghpol_board_banner_names_the_first_broken_source", () => {
    expect(pluginBanner(undefined)).toBeUndefined();
    expect(pluginBanner({ ok: true, plugins: [] })).toBeUndefined();
    const banner = pluginBanner({
      ok: false,
      plugins: [
        { id: "fine", source: "fine", state: "trusted", ok: true, verified: true, problems: [] },
        {
          id: "github",
          source: "gh",
          state: "trusted",
          ok: false,
          problems: [{ kind: "sign_in", message: "the node is not signed in to GitHub" }],
        },
        {
          id: "acme",
          source: "acme",
          state: "untrusted",
          ok: false,
          problems: [{ kind: "untrusted", message: "it is not trusted" }],
        },
      ],
    });
    expect(banner).toEqual({
      plugin: "github",
      text: "The task source gh needs the node's GitHub sign-in: the node is not signed in to GitHub (and 1 more)",
    });
  });

  test("ghpol_autostart_form_reads_the_choice", () => {
    expect(autostartOf("off", "x", "any", "")).toBe("off");
    expect(autostartOf("labels", " , ", "any", "")).toBeUndefined();
    expect(autostartOf("labels", "kodel, bot", "all", " todo ")).toEqual({
      labels: ["kodel", "bot"],
      match: "all",
      status: "todo",
    });
    expect(autostartWords({ labels: ["a", "b"], match: "any" })).toBe("tasks labelled a or b");
  });
});

describe("ghpol from the window", () => {
  test("ghpol_routes_are_in_the_scope", () => {
    expect(matchRoute("GET", "/v1/projects/a/plugins/doctor")).toMatchObject({ found: true });
    expect(matchRoute("POST", "/v1/projects/a/sources/local/policies")).toMatchObject({
      found: true,
      params: { id: "a", source: "local" },
    });
  });

  test("ghpol_policy_route_changes_a_policy_and_keeps_trust", async () => {
    const { call, audit } = await setup();
    const added = bodyOf(
      await call("POST", "/v1/projects/a/plugins", { folder: plugin, prefix: "ACM" }),
    );
    const shown = (added.plugin as { summary: { hashes: unknown } }).summary.hashes;
    expect(
      (await call("POST", "/v1/projects/a/plugins/acme/trust", { hashes: shown })).status,
    ).toBe(200);
    const changed = await call("POST", "/v1/projects/a/sources/acme/policies", {
      create: "person",
      autostart: "all",
    });
    expect(changed.status).toBe(200);
    expect(bodyOf(changed).source).toMatchObject({
      name: "acme",
      kind: "plugin:acme",
      policies: { create: "person", transition: "off", autostart: "all", from: "node" },
    });
    expect(audit.join("\n")).toContain(
      "changed the policies of the task source acme: create, autostart",
    );
    const list = bodyOf(await call("GET", "/v1/projects/a/plugins"));
    expect((list.plugins as { state: string }[])[0]?.state).toBe("trusted");
    expect((list.sources as { name: string }[]).map((s) => s.name)).toEqual(["local", "acme"]);
    // The local tracker has policies of its own, and keeps labels.
    const localChange = await call("POST", "/v1/projects/a/sources/local/policies", {
      autostart: { labels: ["kodel"], match: "all" },
    });
    expect(localChange.status).toBe(200);
    // Refusals: no key, a bad value, a tracker without labels, a source that is not there.
    expect((await call("POST", "/v1/projects/a/sources/acme/policies", {})).status).toBe(400);
    expect(
      (await call("POST", "/v1/projects/a/sources/acme/policies", { create: "everyone" })).status,
    ).toBe(400);
    const noLabels = await call("POST", "/v1/projects/a/sources/acme/policies", {
      autostart: { labels: ["kodel"], match: "any" },
    });
    expect(noLabels.status).toBe(400);
    expect(bodyOf(noLabels).message).toContain("keeps no labels");
    expect(
      (await call("POST", "/v1/projects/a/sources/nope/policies", { autostart: "off" })).status,
    ).toBe(400);
  });

  test("ghpol_doctor_from_window_matches_cli", async () => {
    const { call } = await setup();
    await call("POST", "/v1/projects/a/plugins", { folder: plugin, prefix: "ACM" });
    const untrusted = bodyOf(await call("GET", "/v1/projects/a/plugins/doctor"));
    const terminal = await cli(["plugin", "doctor", "--json"]);
    expect(terminal.code).toBe(0);
    expect(JSON.parse(terminal.out)).toEqual(untrusted.doctor);
    expect(untrusted.doctor).toMatchObject({
      ok: false,
      plugins: [
        { id: "acme", state: "untrusted", problems: [{ kind: "untrusted" }, { kind: "secrets" }] },
      ],
    });
    const text = await cli(["plugin", "doctor"]);
    expect(text.out).toContain("the person turns it on: kodel plugin trust acme");
    // The command says a problem with its exit code; this process is the test's.
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });

  test("ghpol_plugin_policy_command_shows_and_sets", async () => {
    await cli(["plugin", "add", plugin, "--prefix", "ACM"], true);
    const shown = await cli(["plugin", "policy"]);
    expect(shown.out).toContain("local  create agent  transition agent  autostart all");
    expect(shown.out).toContain("acme  create off  transition off  autostart off");
    // A change is the person's.
    const script = await cli(["plugin", "policy", "local", "--autostart", "off"]);
    expect(script.code).not.toBe(0);
    expect(script.err).toContain("for a person at a terminal");
    const set = await cli(
      [
        "plugin",
        "policy",
        "local",
        "--autostart",
        "kodel, ready",
        "--match",
        "all",
        "--status",
        "todo",
      ],
      true,
    );
    expect(set.code).toBe(0);
    expect(set.out).toContain("autostart labels kodel and ready, status todo");
    expect(set.out).toContain("the trust of the source is unchanged");
  });
});
