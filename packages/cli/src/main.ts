import { createInterface } from "node:readline/promises";
import type { Choice } from "./init";

// A kodel an agent runs (its MCP server, a hook) redacts the secrets the agent's project gave it (TASK-PSBC): the
// node names them in KODEL_SECRET_NAMES, and the values are in this process's own environment.
if (process.env.KODEL_SECRET_NAMES) {
  const { setKnownSecrets } = await import("@kodel-ai/pipeline-core");
  setKnownSecrets(process.env.KODEL_SECRET_NAMES.split(",").map((n) => process.env[n] ?? ""));
}

// `kodel hook` runs on every event of an agent: it must not wait for the rest of the CLI to load.
if (process.argv[2] === "hook") {
  const { runHookEntry } = await import("./hook-main");
  await runHookEntry(process.argv.slice(3));
} else if (process.argv[2] === "session-holder") {
  // The holder processes of `kodel agent`: `session-holder intermediate <json>` and `session-holder holder`.
  const { holderMain, intermediateMain } = await import("@kodel-ai/local");
  if (process.argv[3] === "intermediate") {
    intermediateMain(JSON.parse(process.argv[4] ?? "{}") as { exec: string; args: string[] });
    process.exit(0);
  }
  // The PTY module is loaded here, in the holder, and only for a terminal session; the session code imports none.
  // The engine adapters of sdk sessions are small and have no native part: loaded with the holder, made per session.
  const { sdkEngineAdapters } = await import("./engine-adapters");
  process.exit(
    await holderMain({
      loadPty: async () => (await import("./pty-loader")).loadPty(),
      engines: sdkEngineAdapters(),
      // The worker's MCP server, served by the holder outside the engine's sandbox (TASK-M4CA).
      mcpBridge: async (input) => (await import("./mcp-bridge")).startMcpBridge(input),
    }),
  );
} else if (process.argv[2] === "ws-check") {
  // Not a command of the CLI: the packaging checks ask the built file whether its WebSocket client, the one codex's
  // adapter uses, reaches a server that wants a token (the token comes in the environment, never in the argv).
  const { wsCheckMain } = await import("./codex-worker");
  process.exit(
    await wsCheckMain(process.argv[3] ?? "", process.env.KODEL_WS_CHECK_TOKEN ?? "", (text) =>
      process.stdout.write(text),
    ),
  );
} else if (process.argv[2] === "sse-check") {
  // Not a command of the CLI: the packaging checks ask the built file whether its client of server-sent events, the
  // one opencode's adapter uses, reaches a server that wants a password (in the environment, never in the argv).
  const { sseCheckMain } = await import("./opencode-worker");
  process.exit(
    await sseCheckMain(process.argv[3] ?? "", process.env.KODEL_SSE_CHECK_PASSWORD ?? "", (text) =>
      process.stdout.write(text),
    ),
  );
} else if (process.argv[2] === "pty-check") {
  // Not a command of the CLI: the packaging checks ask an installed kodel whether its PTY module works.
  const { ptyCheckMain } = await import("./pty-loader");
  process.exit(await ptyCheckMain(process.argv.slice(3), (text) => process.stdout.write(text)));
} else {
  await runKodel();
}

async function confirm(question: string, defaultYes = false): Promise<boolean> {
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await lines.question(`${question} [${defaultYes ? "Y/n" : "y/N"}] `)).trim();
    if (answer === "") return defaultYes;
    return /^y(es)?$/i.test(answer);
  } finally {
    lines.close();
  }
}

async function select(question: string, choices: Choice[]): Promise<string[]> {
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const defaults = choices.flatMap((c, i) => (c.checked ? [i + 1] : []));
    process.stdout.write(`${question}\n`);
    for (const [i, c] of choices.entries()) process.stdout.write(`  ${i + 1}) ${c.label}\n`);
    for (;;) {
      const answer = await lines.question(
        `Numbers separated by commas, "none" for nothing [${defaults.join(",") || "none"}]: `,
      );
      const text = answer.trim().toLowerCase();
      if (text === "") return defaults.flatMap((n) => choices[n - 1]?.value ?? []);
      if (text === "none") return [];
      const numbers = text.split(/[\s,]+/).map(Number);
      if (numbers.every((n) => Number.isInteger(n) && n >= 1 && n <= choices.length)) {
        return [...new Set(numbers)].flatMap((n) => choices[n - 1]?.value ?? []);
      }
      process.stdout.write("Not understood, try again.\n");
    }
  } finally {
    lines.close();
  }
}

async function readLine(question: string): Promise<string> {
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await lines.question(question);
  } finally {
    lines.close();
  }
}

async function runKodel() {
  const { runCli } = await import("./cli");
  const { insideSessionOf, resolveBase } = await import("@kodel-ai/local");
  const code = await runCli(process.argv.slice(2), {
    cwd: process.cwd(),
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    // Awaited by a command that must not lose its last lines to the exit below. A closed output is the
    // writer's to handle: without a listener the stream's own `error` event would end the process.
    write: (text) =>
      new Promise<void>((done, failed) => {
        if (process.stdout.listenerCount("error") === 0) process.stdout.on("error", () => {});
        process.stdout.write(text, (error) => (error ? failed(error) : done()));
      }),
    interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    outIsTerminal: process.stdout.isTTY === true,
    confirm,
    select,
    readLine,
    environment: process.env,
    // Asked only by a person's command, so a read of the process table costs the other commands nothing.
    insideSession: () => {
      try {
        return insideSessionOf(resolveBase(process.env));
      } catch {
        return "unknown";
      }
    },
    readStdin: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString("utf8");
    },
    ...(process.stdin.isTTY === true
      ? {
          readSecretLine: async (question: string) =>
            (await import("./secret-prompt")).readHiddenLine(
              process.stdin,
              process.stderr,
              question,
            ),
        }
      : {}),
  });
  // Not `process.exit(code)` at once: on a pipe that would drop the end of what the command wrote.
  const { exitWhenFlushed } = await import("./exit");
  await exitWhenFlushed(code);
}
