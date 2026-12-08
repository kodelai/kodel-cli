/** `kodel plugin add` reads a folder or a bundled plugin as a place on this machine, anything else as a git url. */
import { expect, test } from "bun:test";
import { isLocalPluginSource } from "../src/plugin-commands";

test("ghcode_plugin_add_takes_builtin_as_a_local_source", () => {
  expect(isLocalPluginSource("builtin:github")).toBe(true);
  expect(isLocalPluginSource("/srv/plugins/acme")).toBe(true);
  expect(isLocalPluginSource("~/kodel-plugins/acme")).toBe(true);
  expect(isLocalPluginSource("git@host:team/plugin.git")).toBe(false);
  expect(isLocalPluginSource("https://github.com/team/plugin.git")).toBe(false);
});
