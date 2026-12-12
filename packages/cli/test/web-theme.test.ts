import { describe, expect, test } from "bun:test";
import { drawnTheme, nextTheme, parseTheme, type Theme } from "@kodel-ai/ui/theme-model";

describe("theme the switch of the look", () => {
  test("theme_a_click_cycles_system_light_dark", () => {
    const seen: Theme[] = [];
    let theme: Theme = "system";
    for (let i = 0; i < 4; i++) {
      seen.push(theme);
      theme = nextTheme(theme);
    }
    expect(seen).toEqual(["system", "light", "dark", "system"]);
  });

  test("theme_system_follows_the_os", () => {
    expect(drawnTheme("system", true)).toBe("dark");
    expect(drawnTheme("system", false)).toBe("light");
  });

  test("theme_a_pick_overrides_the_os", () => {
    expect(drawnTheme("light", true)).toBe("light");
    expect(drawnTheme("dark", false)).toBe("dark");
  });

  test("theme_anything_stored_but_light_or_dark_is_system", () => {
    expect(parseTheme("light")).toBe("light");
    expect(parseTheme("dark")).toBe("dark");
    expect(parseTheme(null)).toBe("system");
    expect(parseTheme("system")).toBe("system");
    expect(parseTheme("sepia")).toBe("system");
  });
});
