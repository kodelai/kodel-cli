import { describe, expect, test } from "bun:test";
import { tokens, tone, usageParts, windowLabel } from "../../../packages/ui/src/usage-ring.tsx";

describe("mgro how full a conversation is", () => {
  test("mgro_the_ring_takes_the_fullest_of_the_context_and_the_windows", () => {
    const { parts, top } = usageParts({ used: 42_000, window: 258_400 }, [
      { name: "five_hour", used: 0.82, resets_at: Date.UTC(2026, 11, 11, 18, 40) },
      { name: "seven_day", used: 0.11 },
    ]);
    expect(parts.map((p) => [p.label, Math.round(p.used * 100)])).toEqual([
      ["Context", 16],
      ["5 hours", 82],
      ["Week", 11],
    ]);
    expect(parts[0]?.said).toBe("42k of 258k");
    expect(top?.short).toBe("5 h");
    expect(top?.part.used).toBe(0.82);
  });

  test("mgro_a_context_without_its_window_and_no_limits_show_nothing", () => {
    expect(usageParts({ used: 10_000 }, undefined).top).toBeUndefined();
    expect(usageParts(undefined, []).parts).toEqual([]);
    // a context past its window is full, not more
    expect(usageParts({ used: 300_000, window: 200_000 }, []).top?.part.used).toBe(1);
    expect(windowLabel("seven_day_opus")).toBe("Week, Opus");
    expect(windowLabel("2d")).toBe("2d");
  });
});

describe("mgro the ring says what the person reads", () => {
  test("mgro_the_tone_follows_the_rounded_percent_and_a_million_is_said_in_millions", () => {
    expect(tone(0.796)).toBe("wait");
    expect(tone(0.794)).toBe("off");
    expect(tone(0.946)).toBe("fail");
    expect(tokens(999_600)).toBe("1.0M");
    expect(tokens(999_400)).toBe("999k");
  });
});
