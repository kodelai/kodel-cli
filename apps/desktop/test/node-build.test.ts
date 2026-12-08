import { describe, expect, test } from "bun:test";
import { buildHint, compareReleases, releaseOf } from "../src/node/build.ts";

describe("the release of a build", () => {
  test("is the version without its commit", () => {
    expect(releaseOf("0.1.0-beta.2+3f4e38d")).toBe("0.1.0-beta.2");
    expect(releaseOf("0.1.0+dev")).toBe("0.1.0");
    expect(releaseOf("0.1.0")).toBe("0.1.0");
  });

  test("orders as semantic versions, pre-releases before their release", () => {
    expect(compareReleases("0.1.0-beta.2", "0.1.0-beta.10")).toBe(-1);
    expect(compareReleases("0.1.0-beta.3", "0.1.0-beta.2")).toBe(1);
    expect(compareReleases("0.1.0-beta.3", "0.1.0")).toBe(-1);
    expect(compareReleases("0.2.0", "0.1.9")).toBe(1);
    expect(compareReleases("0.1.0-beta", "0.1.0-beta.1")).toBe(-1);
    expect(compareReleases("1.0.0", "1.0.0")).toBe(0);
    expect(compareReleases("dev", "0.1.0")).toBeUndefined();
  });
});

describe("the hint of a node that runs another kodel", () => {
  test("says nothing when the releases are the same, whatever the commits", () => {
    expect(buildHint("0.1.0-beta.2", "0.1.0-beta.2+3f4e38d")).toBeUndefined();
    expect(buildHint("0.1.0", "0.1.0+dev")).toBeUndefined();
  });

  test("says nothing when either side is not known", () => {
    expect(buildHint(undefined, "0.1.0+dev")).toBeUndefined();
    expect(buildHint("0.1.0", undefined)).toBeUndefined();
    expect(buildHint("0.1.0", "")).toBeUndefined();
  });

  test("an older node is to be updated", () => {
    expect(buildHint("0.1.0-beta.3", "0.1.0-beta.2+abc")).toEqual({
      update: "node",
      text: "This node runs kodel 0.1.0-beta.2, and this app 0.1.0-beta.3. Update kodel on the node: some screens may not work until both are the same.",
    });
  });

  test("a newer node asks for this app to be updated", () => {
    expect(buildHint("0.1.0-beta.2", "0.1.0-beta.3+abc")?.update).toBe("app");
  });

  test("a release that is no semantic version is told as the node's to update", () => {
    expect(buildHint("0.1.0", "nightly+abc")?.update).toBe("node");
  });
});
