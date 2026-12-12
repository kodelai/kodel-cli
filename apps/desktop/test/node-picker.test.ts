import { expect, test } from "bun:test";
import { pairError, splitPairLink } from "../src/node/picker.tsx";

test("a failed pairing is said in the person's words, by the shell's code", () => {
  expect(
    pairError({
      code: "NODE_PAIR_REFUSED",
      message:
        "the node did not pair this app (403 bad_code): This code is wrong, used or older than five minutes.",
    }),
  ).toBe("The node did not take the code. This code is wrong, used or older than five minutes.");
  expect(pairError({ code: "BAD_NODE_ADDRESS", message: "only https" })).toBe("only https");
  expect(pairError({ code: "NODE_UNREACHABLE", message: "refused" })).toBe(
    "Nothing answers at that address: refused",
  );
  expect(pairError({ code: "SECRET_STORE_LOCKED", message: "locked" })).toBe(
    "SECRET_STORE_LOCKED: locked",
  );
  expect(pairError(new Error("x"))).toBe("BRIDGE_ERROR: Error: x");
});

test("the link of kodel web pair, pasted whole, gives the address and the code", () => {
  expect(splitPairLink("http://127.0.0.1:4317/#pair=pBcOlKCGS4Khqw9eSI6mwg")).toEqual({
    address: "http://127.0.0.1:4317",
    code: "pBcOlKCGS4Khqw9eSI6mwg",
  });
  expect(splitPairLink(" https://box.example.com#pair=abc ")).toEqual({
    address: "https://box.example.com",
    code: "abc",
  });
  expect(splitPairLink("https://box.example.com")).toBeUndefined();
  expect(splitPairLink("abc-123")).toBeUndefined();
});
