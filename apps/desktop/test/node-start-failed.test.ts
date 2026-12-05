import { describe, expect, test } from "bun:test";
import { startFailedText } from "../src/node/start-failed.ts";

describe("the text of a failed start of the node", () => {
  test("a taken port names the port and the usual cause", () => {
    const t = startFailedText(
      "NODE_START_FAILED",
      "kodel daemon exited with code 78: kodel: port 4317 on 127.0.0.1 is taken (another program, or another kodel node, listens there): stop it or pass --port <n>",
    );
    expect(t.title).toBe("Port 4317 is busy");
    expect(t.text).toContain("127.0.0.1:4317");
    expect(t.text).toContain("SSH tunnel");
  });

  test("each code has its own heading, and an unknown one a plain one", () => {
    expect(startFailedText("KODEL_NOT_FOUND", "").title).toBe("kodel was not found");
    expect(startFailedText("NODE_START_TIMEOUT", "").title).toBe(
      "The node did not come up in time",
    );
    expect(startFailedText("NODE_NOT_ANSWERING", "").title).toBe("The node does not answer");
    expect(startFailedText("SOMETHING_ELSE", "boom").title).toBe("The node did not start");
  });
});
