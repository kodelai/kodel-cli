import { describe, expect, test } from "bun:test";
import { stampedCache } from "../src/stamped-cache";

describe("mcpa a project's manager parts follow its config", () => {
  test("mcpa_parts_are_built_again_when_the_config_stamp_changes", async () => {
    let stamp = "a";
    let builds = 0;
    const of = stampedCache<string, string>({
      key: (k) => k,
      stamp: async () => stamp,
      build: async (k) => `${k}:${stamp}:${++builds}`,
    });
    expect(await of("proj")).toBe("proj:a:1");
    expect(await of("proj")).toBe("proj:a:1");
    stamp = "b";
    expect(await of("proj")).toBe("proj:b:2");
    expect(await of("other")).toBe("other:b:3");
  });

  test("mcpa_a_failed_build_is_tried_again", async () => {
    let fail = true;
    const of = stampedCache<string, string>({
      key: (k) => k,
      stamp: async () => undefined,
      build: async () => {
        if (fail) throw new Error("cannot open");
        return "ok";
      },
    });
    await expect(of("proj")).rejects.toThrow("cannot open");
    fail = false;
    expect(await of("proj")).toBe("ok");
  });
});
