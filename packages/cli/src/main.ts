import { createInterface } from "node:readline/promises";
import type { Choice } from "./init";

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
  process.exit(await holderMain({ loadPty: async () => (await import("./pty-loader")).loadPty() }));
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
  });
  process.exit(code);
}
