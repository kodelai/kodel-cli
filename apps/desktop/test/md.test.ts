/** The Markdown of an agent's text in the window (`packages/ui/src/md.tsx`). */
import { describe, expect, test } from "bun:test";
import type { VNode } from "preact";
import { blocksOf, inline, TitleText, titleLine } from "../../../packages/ui/src/md.tsx";

type Props = { href?: string; target?: string; rel?: string; children?: unknown };

describe("markdown of agent text", () => {
  test("e2e_left_3_gfm_table_is_a_block_with_alignment", () => {
    const blocks = blocksOf(
      "Before\n\n| Name | Count |\n|:-----|------:|\n| a `x` | 1 |\n| b \\| c | 2 |\nafter",
    );
    expect(blocks.map((b) => b.kind)).toEqual(["para", "table", "para"]);
    const table = blocks[1];
    if (table?.kind !== "table") throw new Error("no table");
    expect(table.head).toEqual(["Name", "Count"]);
    expect(table.align).toEqual(["left", "right"]);
    expect(table.rows).toEqual([
      ["a `x`", "1"],
      ["b | c", "2"],
    ]);
  });

  test("e2e_left_3_a_pipe_without_a_delimiter_row_stays_text", () => {
    expect(blocksOf("a | b\nc | d").map((b) => b.kind)).toEqual(["para"]);
  });

  test("e2e_left_3_a_table_right_after_a_paragraph_starts_its_own_block", () => {
    expect(blocksOf("Text\n| a | b |\n|---|---|\n| 1 | 2 |").map((b) => b.kind)).toEqual([
      "para",
      "table",
    ]);
  });

  test("e2e_left_3_bare_url_is_a_link_to_a_new_tab", () => {
    const out = inline("See https://example.com/a_b?x=1. Then `https://no.link` and **bold**.");
    const links = out.filter(
      (c): c is VNode<Props> => typeof c === "object" && c !== null && (c as VNode).type === "a",
    );
    expect(links).toHaveLength(1);
    expect(links[0]?.props.href).toBe("https://example.com/a_b?x=1");
    expect(links[0]?.props.target).toBe("_blank");
    expect(links[0]?.props.rel).toBe("noopener noreferrer");
    expect(out).toContain(". Then ");
  });
});

describe("a task's title", () => {
  test("e2e_left_7_the_title_is_its_first_line_and_its_code_is_drawn", () => {
    expect(titleLine("Percent coupons lose a cent in formatMoney\nAdd `JPY` too")).toEqual({
      title: "Percent coupons lose a cent in formatMoney",
      rest: "Add `JPY` too",
    });
    const el = TitleText({ text: "Use `formatMoney` for [JPY](https://x.test)\nbody" }) as VNode<{
      children: unknown[];
    }>;
    const parts = el.props.children;
    const code = parts.find(
      (c) => typeof c === "object" && c !== null && (c as VNode).type === "code",
    ) as VNode<Props>;
    expect(code.props.children).toBe("formatMoney");
    // No link inside the title: it sits inside the card's own link.
    expect(
      parts.some((c) => typeof c === "object" && c !== null && (c as VNode).type === "a"),
    ).toBe(false);
    expect(parts).toContain("JPY");
    expect(JSON.stringify(parts)).not.toContain("body");
  });
});
