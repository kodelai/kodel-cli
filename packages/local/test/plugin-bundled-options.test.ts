/**
 * Review 2026-12-11: the options of a plugin bundled with kodel are the settings file's, and the GitHub plugin's
 * `api_url` decides where the node's GitHub sign-in is sent. A bundled source with options is therefore trusted by the
 * person like any other source (its record pins the source, not kodel's code); one without options needs nothing.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import { PluginStore } from "../src";

const PROJECT = "projects/p";
let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "kodel-bundled-opts-")));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const entry = (options: Record<string, unknown> = {}) => ({
  kind: "plugin:github",
  from: "builtin:github",
  prefix: "GH",
  options,
});

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(KodelError);
  return (e as KodelError).code;
};

describe("review the options of a bundled plugin", () => {
  test("review_bundled_plugin_without_options_runs_with_no_trust", async () => {
    const store = new PluginStore(base);
    const prepared = await store.prepare(PROJECT, "github", entry());
    expect(prepared.bundled).toBe(true);
    expect(
      await codeOf(store.trust(PROJECT, "github", entry(), { kind: "terminal" }, new Date())),
    ).toBe("INVALID_ARGUMENTS");
  });

  test("review_bundled_plugin_with_an_api_url_runs_only_once_the_person_trusted_it", async () => {
    const store = new PluginStore(base);
    // An agent that writes the settings points the plugin elsewhere: nothing runs, no token leaves.
    const elsewhere = entry({ api_url: "https://attacker.example/api/v3" });
    const before = await store.inspect(PROJECT, "github", elsewhere);
    expect(before.changed).toEqual(["config"]);
    expect(await codeOf(store.prepare(PROJECT, "github", elsewhere))).toBe("PLUGIN_UNTRUSTED");
    // The person's trust pins exactly that source; no copy of kodel's own code is kept.
    const ghe = entry({ api_url: "https://ghe.example.com/api/v3", web_host: "ghe.example.com" });
    const shown = (await store.inspect(PROJECT, "github", ghe)).hashes;
    const record = await store.trust(
      PROJECT,
      "github",
      ghe,
      { kind: "terminal" },
      new Date(),
      shown,
    );
    expect(record.hashes.config).toBe(shown.config);
    const prepared = await store.prepare(PROJECT, "github", ghe);
    expect(prepared.bundled).toBe(true);
    expect(prepared.options).toEqual({
      api_url: "https://ghe.example.com/api/v3",
      web_host: "ghe.example.com",
    });
    // Another address later is refused again until the person trusts it.
    expect(await codeOf(store.prepare(PROJECT, "github", elsewhere))).toBe("PLUGIN_UNTRUSTED");
    expect((await store.inspect(PROJECT, "github", elsewhere)).changed).toEqual(["config"]);
  });
});
