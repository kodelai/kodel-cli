/**
 * The local sign-in says what it is, and an agent is told not to use it: the docs carry the accepted risk
 * (any process of the person's OS user that opens `node.sock` acts with the person's rights, an agent with a
 * shell included), the instructions of the server and `AGENTS.md` forbid an agent the socket, and the deny lists
 * of the background agents that have one refuse a command that names it. The rule is stated as what it is: a
 * refusal by name, not a wall (codex has no list at all).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverInstructions } from "@kodel-ai/pipeline-core/mcp";
import { claudeProfile, NODE_SOCKET_PATTERN, workerDenylist } from "../src/claude-worker";
import { codexProfile } from "../src/codex-worker";
import { opencodeProfile } from "../src/opencode-worker";

const REPO = join(import.meta.dir, "../../..");
const flat = (path: string) => readFileSync(join(REPO, path), "utf8").replace(/\s+/g, " ");

describe("lsok the docs and the agents", () => {
  test("lsok_docs_state_the_accepted_risk", () => {
    const daemon = flat("docs/daemon.md");
    expect(daemon).toContain("## Local sign-in: the node's unix socket");
    expect(daemon).toContain("<state base>/run/node.sock");
    expect(daemon).toContain("on by default");
    // The risk is in "Accepted risks", with who gets the rights and what they can do.
    const risks = daemon.slice(daemon.indexOf("## Accepted risks"));
    expect(risks).toContain(
      "Any process of your OS user that opens `node.sock` acts with your rights",
    );
    expect(risks).toContain("an agent with a shell included");
    for (const act of [
      "Approving a gate",
      "resuming a pause",
      "cancelling a run",
      "without `kodel task approve`",
      "writing to another agent",
    ]) {
      expect(risks).toContain(act);
    }
    // What is open, what is closed, and what is written down.
    for (const closed of [
      "`POST /v1/pair` answers 404",
      "(`/v1/node/mcp`) answers 401",
      "`local`",
      "no switch for it yet",
      "Do not forward this socket",
    ]) {
      expect(daemon).toContain(closed);
    }
    const web = flat("docs/web.md");
    expect(web).toContain("The same API over the node's unix socket");
    expect(web).toContain("`<state base>/run/node.sock`");
    const agents = flat("AGENTS.md");
    const principle6 = agents.slice(agents.indexOf("6. **Humans decide trust.**"));
    expect(principle6.slice(0, principle6.indexOf("7. **"))).toContain(
      "the node's local socket (`node.sock`",
    );
    expect(principle6.slice(0, principle6.indexOf("7. **"))).toContain(
      "an agent with a shell included",
    );
    expect(principle6.slice(0, principle6.indexOf("7. **"))).toContain("accepted risk");
    const formats = flat("docs/run-formats.md");
    expect(formats).toContain('`decided_via: "local"`');
    expect(formats).toContain("`decisionSource`");
    expect(formats).toContain("fixtures/formats/v3-local/");
  });

  test("lsok_agents_are_told_not_to_use_the_socket", () => {
    // The rule an agent reads: in AGENTS.md and in the instructions of every server it is served by.
    expect(flat("AGENTS.md")).toContain("Never connect to it, never send it a request");
    for (const text of [
      serverInstructions({}),
      serverInstructions({ role: "worker" }),
      serverInstructions({ role: "manager" }),
    ]) {
      expect(text).toContain("`node.sock`");
      expect(text).toContain("never connect to it");
    }
    // The deny lists that exist refuse a command that names the socket.
    expect(workerDenylist("/proj", "/state")).toContain(`Bash(${NODE_SOCKET_PATTERN})`);
    expect(workerDenylist("/proj", "/state", { terminal: true })).toContain(
      `Bash(${NODE_SOCKET_PATTERN})`,
    );
    expect(claudeProfile.denylist("/proj", "/state")).toContain(`Bash(${NODE_SOCKET_PATTERN})`);
    expect(opencodeProfile.denylist("/proj", "/state")).toContain(`shell ${NODE_SOCKET_PATTERN}`);
    expect(NODE_SOCKET_PATTERN).toBe("*node.sock*");
    // codex has no list its flags reach: the exception is named in the docs, so that nobody reads a wall into it.
    expect(codexProfile.denylist("/proj", "/state")).toEqual([]);
    expect(flat("AGENTS.md")).toContain("codex has no deny list");
    expect(flat("docs/daemon.md")).toContain("codex has no deny list");
  });
});
