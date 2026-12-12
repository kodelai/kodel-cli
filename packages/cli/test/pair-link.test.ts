/**
 * A `#pair=<code>` link opened in a tab that already shows the page changes only its hash: the top of the page follows
 * the hash, so the pairing screen shows without a reload.
 */
import { describe, expect, test } from "bun:test";
import { pairCodeOf } from "../../ui/src/pair-link";

describe("the pairing link", () => {
  test("e2e_pair_link_reads_the_code_of_the_hash_it_is_given", () => {
    expect(pairCodeOf("#pair=AbC_12-x")).toBe("AbC_12-x");
    expect(pairCodeOf("#/runs")).toBeUndefined();
    expect(pairCodeOf("")).toBeUndefined();
    expect(pairCodeOf("#pair=")).toBeUndefined();
  });
});
