// TASK-WS: the tunnel of a forwarded port (`GET /v1/projects/{id}/forwards/{forward}/tunnel`), the desktop's way to a
// forward of a node on another machine. Node's http emits `upgrade`, Bun's does not: the harness is bundled and run
// under Node, as the built kodel runs.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const node = spawnSync("node", ["--version"], { encoding: "utf8" });
const skip = node.status === 0 ? undefined : "node is not on PATH";
if (skip !== undefined) console.log(`forward tunnel tests skipped: ${skip}`);
const real = skip === undefined ? test : test.skip;

describe("TASK-WS the tunnel of a forwarded port", () => {
  real(
    "tws_a_tunnel_carries_only_its_forward_for_a_paired_client",
    async () => {
      const out = join(mkdtempSync(join(tmpdir(), "twst-build-")), "harness.mjs");
      // `bun build` as a process of its own: `Bun.build` inside `bun test` does not resolve the workspace's packages.
      const built = spawnSync(
        process.execPath,
        [
          "build",
          join(import.meta.dir, "fixtures", "forward-tunnel-harness.ts"),
          "--target",
          "node",
          "--outfile",
          out,
        ],
        { encoding: "utf8", timeout: 120_000 },
      );
      expect(built.status, built.stderr).toBe(0);
      const run = spawnSync("node", [out], { encoding: "utf8", timeout: 60_000 });
      expect(run.stderr).toBe("");
      const seen = JSON.parse(run.stdout.trim()) as Record<string, string>;
      // Refused: no device, a page, a host that is not the node's, a forward that is not there.
      expect(seen.noAuth).toContain(" 401 ");
      expect(seen.page).toContain(" 403 ");
      expect(seen.foreignHost).toContain(" 421 ");
      expect(seen.unknown).toContain(" 404 ");
      // Inside the tunnel only its own forward is served.
      expect(seen.nodeInside).toContain("101 Switching Protocols");
      expect(seen.nodeInside).toContain("HTTP/1.1 404");
      expect(seen.nodeInside).not.toContain('"ok"');
      expect(seen.otherInside).toContain("HTTP/1.1 404");
      // Positive control: the login link of the forward, then its program, with nothing of kodel's passed on.
      expect(seen.login).toContain("HTTP/1.1 302");
      expect(seen.login).toMatch(/kodel_fwd=[0-9a-f]{64}/);
      expect(seen.page2).toContain("program /hello -");
    },
    120_000,
  );
});
