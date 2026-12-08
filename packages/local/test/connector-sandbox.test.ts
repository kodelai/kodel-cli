/**
 * TASK-YX58: a stdio connector starts in the node's sandbox (TASK-M4CA). On the real backend (macOS Seatbelt, Linux
 * bubblewrap): it runs and writes its own folder, and reads nothing of the state base (the node's secrets) or of the
 * person's home. Skipped with the reason where the backend does not work; `KODEL_REQUIRE_SANDBOX=1` makes that a failure.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { connectorConfigHash, connectorPlace, detectDiskBackend, grantConnector } from "../src";

const backend = detectDiskBackend();
const skip = backend.ok ? undefined : `the disk sandbox does not work here: ${backend.reason}`;
if (skip !== undefined) {
  if (process.env.KODEL_REQUIRE_SANDBOX === "1")
    throw new Error(`connector sandbox cannot run: ${skip}`);
  console.log(`connector sandbox skipped: ${skip}`);
}
const real = test.skipIf(skip !== undefined);

const SERVER = join(import.meta.dir, "fixtures", "connector", "plain-server.mjs");
let state: string;
let root: string;
let area: string;
const o = () => ({ signal: AbortSignal.timeout(60_000) });

beforeAll(() => {
  state = realpathSync(mkdtempSync(join(tmpdir(), "kodel-csb-state-")));
  root = realpathSync(mkdtempSync(join(tmpdir(), "kodel-csb-root-")));
  area = realpathSync(mkdtempSync(join(tmpdir(), "kodel-csb-area-")));
  mkdirSync(join(root, ".kodel"), { recursive: true });
  copyFileSync(SERVER, join(area, "server.mjs"));
  writeFileSync(join(state, "secret.txt"), "the-node-secret");
});
afterAll(() => {
  for (const d of [state, root, area]) rmSync(d, { recursive: true, force: true });
});

describe("yx58 a stdio connector in the node's sandbox", () => {
  real(
    "yx58_a_stdio_connector_runs_in_the_disk_sandbox_and_reaches_no_secret",
    async () => {
      const env = { ...process.env, KODEL_STATE_DIR: state, KODEL_SANDBOX: "disk" };
      const place = await connectorPlace(root, env);
      await place.store.put("plain", {
        transport: { kind: "stdio", command: ["node", "server.mjs"], cwd: area },
      });
      const entry = (await place.store.readCatalog()).connectors.plain;
      if (entry === undefined) throw new Error("no entry");
      const tools = await place.source.probe("plain", place.scope, o());
      expect(tools.map((t) => t.name)).toEqual(["read", "write", "env"]);
      await place.store.approve(
        "plain",
        { config: connectorConfigHash(entry), tools },
        { kind: "terminal" },
        new Date(),
      );
      await grantConnector(place, "plain", {});
      const channel = await place.source.open("plain", place.scope, o());
      const said = async (tool: string, args: Record<string, unknown>) =>
        ((await channel.call(tool, args, o())).content[0] as { text: string }).text;
      try {
        expect(await said("write", { path: join(area, "out.txt") })).toBe("ok:written");
        expect(existsSync(join(area, "out.txt"))).toBe(true);
        expect(await said("read", { path: join(state, "secret.txt") })).toStartWith("refused:");
        // What it writes there never reaches the node's state base (bubblewrap may give it an empty folder of its own).
        await said("write", { path: join(state, "planted.txt") });
        expect(existsSync(join(state, "planted.txt"))).toBe(false);
        // A file that is there, in the person's home (this repository): closed to it, as it is not to this test.
        expect(SERVER.startsWith(homedir())).toBe(true);
        expect(await said("read", { path: SERVER })).toStartWith("refused:");
        expect(await said("read", { path: join(area, "server.mjs") })).toStartWith("ok:");
        // Its HOME is a private one, not the person's.
        expect(await said("env", {})).not.toBe(`HOME=${homedir()}`);
      } finally {
        await channel.close();
      }
    },
    120_000,
  );

  test("yx58_a_sandbox_that_cannot_be_made_refuses_the_connector", async () => {
    const env = { ...process.env, KODEL_STATE_DIR: state, KODEL_SANDBOX: "docker" };
    const place = await connectorPlace(root, env);
    await place.store.put("plain2", {
      transport: { kind: "stdio", command: ["node", "server.mjs"], cwd: area },
    });
    // docker with no image named in the registry: never started without the sandbox the person asked for.
    await expect(place.source.probe("plain2", place.scope, o())).rejects.toThrow("sandbox");
  });
});
