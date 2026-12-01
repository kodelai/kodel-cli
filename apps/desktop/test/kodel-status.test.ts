import { expect, test } from "bun:test";
import { loadStatus, statusText } from "../src/kodel-status.ts";

test("a found kodel is shown with its version", async () => {
  const status = await loadStatus(async () => ({ version: "1.2.3" }));
  expect(status).toEqual({ kind: "ok", version: "1.2.3" });
  expect(statusText(status)).toBe("kodel 1.2.3");
});

test("a failure is shown with its code", async () => {
  const status = await loadStatus(async () => {
    throw { code: "KODEL_NOT_FOUND", message: "kodel was not found" };
  });
  expect(statusText(status)).toBe("KODEL_NOT_FOUND: kodel was not found");
});
