import { describe, expect, test } from "bun:test";
import { AutoStart } from "../src/node/autostart.ts";

describe("the window starts the node by itself", () => {
  test("on its first look, when nothing answers and it may start one", () => {
    expect(new AutoStart().take("unreachable", true)).toBe(true);
  });

  test("never where it may not start one, or when something answered", () => {
    expect(new AutoStart().take("unreachable", false)).toBe(false);
    for (const kind of ["ready", "api_mismatch", "error"]) {
      expect(new AutoStart().take(kind, true)).toBe(false);
    }
  });

  test("not again for a node that answered at first and was stopped later", () => {
    const auto = new AutoStart();
    expect(auto.take("ready", true)).toBe(false);
    expect(auto.take("unreachable", true)).toBe(false);
    expect(auto.take("unreachable", true)).toBe(false);
  });

  test("only once for a window that opened on no node", () => {
    const auto = new AutoStart();
    expect(auto.take("unreachable", true)).toBe(true);
    expect(auto.take("unreachable", true)).toBe(false);
  });
});
