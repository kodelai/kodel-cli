/**
 * `kodel agent attach` on a background agent of `worker: sdk` (TASK-FHXB, AC-10), as a person runs it in a real
 * terminal: the built artifact on Node, a live sdk session held by the built holder with the fake `claude` of
 * stream-json, and a shell in a terminal of the test's own. There is no terminal to connect: the command prints how
 * to take the conversation over and leaves the person's terminal as it was.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentProfile } from "../../packages/cli/src/agent-profiles";
import { insideSessionOf } from "../../packages/local/src";
import {
  writeFakeClaudeStream,
  writeFakeCodexServer,
  writeFakeOpencodeServer,
} from "../../packages/testkit/src";
import { Host, KODEL, realPtyTests, type Term, until, type World, world } from "./harness";

const real = realPtyTests();
// A person's `agent attach` is refused inside a kodel agent session (a pipeline worked by a background agent runs
// its checks there): what a person sees cannot be shown from in there.
const insideAgent = insideSessionOf(tmpdir()) === "inside";
const ptyTest: typeof real.test = insideAgent
  ? (name, body) => {
      console.log(
        `skipped ${name}: this test runs inside a kodel agent session, where agent attach is refused`,
      );
      test.skip(name, body);
    }
  : real.test;

const UUID = "0b9f2a9c-1d4e-4f6a-9b8c-0d1e2f3a4b5c";
const RUN = "r_0mx0abcde_q1w2";

const worlds: World[] = [];
const hosts: Host[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) host.close();
  for (const w of worlds.splice(0)) await w.dispose();
});

const settings = async (term: Term): Promise<string> => {
  const { shown } = await term.sh('echo "S<$(stty -g)>"');
  const found = /S<([^$>][^>]*)>/.exec(shown)?.[1];
  if (!found) throw new Error(`stty gave nothing: ${JSON.stringify(shown)}`);
  return found;
};

describe("fhxb kodel agent attach on an sdk agent", () => {
  ptyTest("fhxb_attach_on_sdk_prints_the_handover_and_leaves_the_terminal", async () => {
    const w = world();
    worlds.push(w);
    const bin = join(w.state, "bin");
    mkdirSync(bin, { recursive: true });
    // Its one turn calls nothing for real (no server): the session stays alive and idle after it.
    const fake = writeFakeClaudeStream({ dir: bin, turns: [{ steps: [{ say: "ready" }] }] });
    const name = `kw-${RUN}`;
    const started = await w.adapter().start({
      argv: [
        "claude",
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--session-id",
        UUID,
      ],
      cwd: w.root,
      mode: "sdk",
      name,
      timeoutMs: 120_000,
      env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: w.state },
      agent: { engine: "claude", session: UUID },
      sdk: { engine: "claude", permissions: "dontAsk", prompt: "say ready", session: UUID },
    });
    await until(
      () => (fake.events().some((e) => e.event === "turn") ? true : undefined),
      "the fake claude's first turn",
    );
    expect((await w.adapter().status(started.id)).state).toBe("running");

    const host = new Host();
    hosts.push(host);
    const term = await host.shell(w);
    const before = await settings(term);
    const attached = await term.sh(`${KODEL} agent attach ${name}`);
    expect(attached.code).toBe(1);
    expect(attached.shown.replace(/\r?\n/g, " ")).toContain(
      `${name} is driven by kodel over claude's own protocol (worker: sdk): it has no terminal to connect. To take the conversation over: kodel agent stop ${name}, then claude --resume ${UUID} in ${w.root}. kodel agent logs ${name} shows what it does`,
    );
    // Nothing of the terminal changed, and the agent goes on.
    expect(await settings(term)).toBe(before);
    expect((await term.sh("echo shell-is-clean")).shown).toContain("shell-is-clean");
    expect((await w.adapter().status(started.id)).state).toBe("running");
  });

  // codex's native TUI is not opened beside the holder (the spike: it would need the server's token in its
  // environment, which a sandboxed command can read): `nativeAttach` is sequential, and attach says how to take over.
  // opencode's is (`nativeAttach: live`).
  ptyTest("fhxb_attach_on_codex_and_opencode_follows_the_spike", async () => {
    const w = world();
    worlds.push(w);
    const bin = join(w.state, "bin");
    mkdirSync(bin, { recursive: true });
    const thread = "019a0000-0000-7000-8000-0000000000cc";
    const fake = writeFakeCodexServer({
      dir: bin,
      threadId: thread,
      turns: [{ steps: [{ say: "ready" }] }],
    });
    const profile = agentProfile("codex");
    if (profile === undefined) throw new Error("no codex profile");
    const argv = profile.workerArgv({
      mechanism: "sdk",
      prompt: "",
      mcpConfig: profile.mcpConfig({ exec: "node", args: ["kodel.js"], root: w.root }),
      allowed: [],
      denied: [],
    });
    const name = `kw-${RUN}`;
    const started = await w.adapter().start({
      argv,
      cwd: w.root,
      mode: "sdk",
      name,
      timeoutMs: 120_000,
      env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: w.state },
      agent: { engine: "codex" },
      sdk: { engine: "codex", permissions: "dontAsk", prompt: "say ready" },
    });
    await until(
      () => (fake.events().some((e) => e.event === "turn") ? true : undefined),
      "the fake codex's first turn",
    );
    expect((await w.adapter().status(started.id)).state).toBe("running");

    const host = new Host();
    hosts.push(host);
    const term = await host.shell(w);
    const before = await settings(term);
    const attached = await term.sh(`${KODEL} agent attach ${name}`);
    expect(attached.code).toBe(1);
    expect(attached.shown.replace(/\r?\n/g, " ")).toContain(
      `${name} is driven by kodel over codex's own protocol (worker: sdk): it has no terminal to connect. To take the conversation over: kodel agent stop ${name}, then codex resume ${thread} in ${w.root}. kodel agent logs ${name} shows what it does`,
    );
    // No second program was started beside the holder, nothing of the terminal changed, and the agent goes on.
    expect(fake.starts()).toHaveLength(1);
    expect(await settings(term)).toBe(before);
    expect((await w.adapter().status(started.id)).state).toBe("running");

    // opencode's own TUI joins a live session beside the holder (the spike: the agent reads the password of its server
    // anyway, TASK-3BXC): the fake TUI is started with the server's address and the session, the password in its
    // environment only, in the person's terminal; when it ends the terminal is as it was and the agent goes on.
    const ocBin = join(w.state, "oc-bin");
    const oc = writeFakeOpencodeServer({ dir: ocBin, turns: [{ steps: [{ say: "ready" }] }] });
    const opencode = agentProfile("opencode");
    if (opencode === undefined) throw new Error("no opencode profile");
    const ocArgv = opencode.workerArgv({
      mechanism: "sdk",
      prompt: "",
      mcpConfig: opencode.mcpConfig({ exec: "node", args: ["kodel.js"], root: w.root }),
      allowed: opencode.allowlist(["pipeline_next_step"]),
      denied: opencode.denylist(w.root, w.state),
    });
    ocArgv[0] = oc.program;
    const ocName = "kw-r_0mx0abcde_oc01";
    const ocSession = "ses_0000000000004000800000000000oc01";
    const ocStarted = await w.adapter().start({
      argv: ocArgv,
      cwd: w.root,
      mode: "sdk",
      name: ocName,
      timeoutMs: 120_000,
      env: { PATH: `${ocBin}:${process.env.PATH ?? ""}`, HOME: w.state },
      agent: { engine: "opencode", session: ocSession },
      sdk: { engine: "opencode", permissions: "dontAsk", prompt: "say ready", session: ocSession },
    });
    await until(
      () => (oc.events().some((e) => e.event === "turn") ? true : undefined),
      "the fake opencode's first turn",
    );
    const joined = await term.sh(`PATH=${ocBin}:$PATH ${KODEL} agent attach ${ocName}`);
    expect(joined.code).toBe(0);
    expect(joined.shown).toContain(`fake opencode TUI joined ${ocSession} (200)`);
    const tui = oc.events().filter((e) => e.event === "tui");
    expect(tui).toHaveLength(1);
    const server = oc.starts()[0] as { passwordHash: string; configDir: string };
    expect(tui[0]).toMatchObject({
      argv: [
        "--server",
        expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
        "--session",
        ocSession,
      ],
      passwordHash: server.passwordHash,
      configDir: server.configDir,
      disableProject: "1",
      cwd: w.root,
      status: 200,
    });
    // The password is in no argv of the TUI and was never shown on the screen.
    expect(JSON.stringify(tui[0]?.argv)).not.toMatch(/[A-Za-z0-9_-]{43}/);
    expect(oc.starts()).toHaveLength(1);
    expect(await settings(term)).toBe(before);
    expect((await w.adapter().status(ocStarted.id)).state).toBe("running");
  });
});
