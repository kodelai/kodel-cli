import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importsLeavingTree } from "../src/plugins/tree";

async function scan(code: string): Promise<string[]> {
  const root = await mkdtemp(join(tmpdir(), "kodel-plugin-imports-"));
  await writeFile(join(root, "plugin.mjs"), code);
  return importsLeavingTree(root, {
    hash: "",
    bytes: code.length,
    files: [{ path: "plugin.mjs", size: code.length, sha256: "" }],
  });
}

describe("the imports a plugin's code leaves its folder by", () => {
  test("e1_a_string_ending_in_from_is_not_read_as_an_import", async () => {
    // A bundled message that ends in "from" and a quote on a later line are not one specifier.
    const code = [
      'throw fail("the run is no longer on the version this change was made from");',
      'if (x.includes("y")) {}',
      "",
    ].join("\n");
    expect(await scan(code)).toEqual([]);
  });

  test("e1_a_real_package_import_is_still_found", async () => {
    expect(await scan('import { a } from "left-pad";\n')).toEqual([
      "plugin.mjs: left-pad is a package; bundle it into the plugin",
    ]);
  });
});
