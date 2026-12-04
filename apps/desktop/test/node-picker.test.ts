import { expect, test } from "bun:test";
import { pairError } from "../src/node/picker.tsx";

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
