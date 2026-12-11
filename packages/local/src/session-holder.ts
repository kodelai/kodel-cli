import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  constants,
  createReadStream,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  AGENT_ENGINE_PATTERN,
  AGENT_SESSION_PATTERN,
  effortSchema,
  encodeRecord,
  IDLE_STOP_LIMITS,
  MAX_SESSION_TIMEOUT_MS,
  type RedactRule,
  redactCutPrivateKey,
  redactText,
  SANDBOX_MODES,
  SESSION_FORMAT_VERSION,
} from "@kodel-ai/pipeline-core";
import { z } from "zod";
import { killTree } from "./command";
import { processIdentity } from "./process-table";
import { type PtyHolderParts, type PtyLoader, runPtyHolder } from "./session-pty";
import {
  createExclusive,
  readStatus,
  replaceRecord,
  STATUS_FILE,
  STOP_FILE,
  type StatusRecord,
} from "./session-records";
import {
  type EngineAdapters,
  type McpBridgeStarter,
  runSdkHolder,
  type SdkHolderParts,
} from "./session-sdk";

/** A redaction rule that can cross to the holder: a pattern, no function. */
export interface WireRule {
  name: string;
  source: string;
  flags: string;
}

const holderInputSchema = z.object({
  v: z.number().int(),
  dir: z.string().min(1),
  command: z.string().optional(),
  argv: z.array(z.string()).optional(),
  cwd: z.string().min(1),
  env: z.record(z.string()),
  timeoutMs: z.number().positive().max(MAX_SESSION_TIMEOUT_MS).optional(),
  input: z.boolean().optional(),
  mode: z.enum(["pipes", "pty", "sdk"]).optional(),
  /** `mode: sdk`: what drives the engine. The prompt and the watcher come only this way, never in a file. */
  sdk: z
    .object({
      engine: z.string().regex(AGENT_ENGINE_PATTERN),
      permissions: z.enum(["dontAsk", "auto"]),
      model: z.string().min(1).max(256).optional(),
      effort: effortSchema.optional(),
      readOnly: z.literal(true).optional(),
      prompt: z.string(),
      /** What the person said in the first turn, when the prompt holds more (a manager's rules and recap). */
      personText: z.string().optional(),
      /** Kodel's words that come first in the prompt (notes of a manager's cards): shown as kodel's. */
      kodelText: z.string().optional(),
      session: z.string().regex(AGENT_SESSION_PATTERN).optional(),
      resume: z.string().regex(AGENT_SESSION_PATTERN).optional(),
      wake: z
        .object({
          argv: z.array(z.string()).min(1),
          env: z.record(z.string()),
          kind: z.literal("children").optional(),
          name: z.string().max(64).optional(),
        })
        .strict()
        .optional(),
      /** The prompt is a person's own words: shown in the feed as their message. */
      person_first: z.boolean().optional(),
      /** Ends the session after this long without a turn (`SessionSdk.idle_stop_ms`). */
      idle_stop_ms: z.number().int().min(IDLE_STOP_LIMITS.min).max(IDLE_STOP_LIMITS.max).optional(),
      /** The worker's MCP server the holder runs and serves over HTTP (TASK-M4CA). */
      mcp: z
        .object({ argv: z.array(z.string()).min(1), env: z.record(z.string()) })
        .strict()
        .optional(),
    })
    .strict()
    .optional(),
  /** The sandbox of the engine (TASK-M4CA, `mode: sdk`). */
  sandbox: z
    .object({
      settings: z
        .object({
          mode: z.enum(SANDBOX_MODES),
          read_paths: z.array(z.string()),
          write_paths: z.array(z.string()),
          docker: z
            .object({
              image: z.string(),
              memory: z.string(),
              pids: z.number().int(),
              cpus: z.number(),
            })
            .strict()
            .optional(),
        })
        .strict(),
      stateBase: z.string().min(1),
      area: z.string().min(1),
      homeDir: z.string().min(1).optional(),
    })
    .strict()
    .optional(),
  /** The first size of the terminal (`mode: pty`); it is not in any record. */
  size: z
    .object({ cols: z.number().int().positive(), rows: z.number().int().positive() })
    .optional(),
  /** What the socket of a terminal session is named from; the holder derives the paths itself. */
  socket: z
    .object({
      runDir: z.string().min(1),
      uid: z.number().int(),
      checkoutKey: z.string(),
      id: z.string(),
    })
    .optional(),
  graceMs: z.number().nonnegative(),
  started: z.number(),
  build: z.string().optional(),
  tailBytes: z.number().positive().optional(),
  rules: z.array(z.object({ name: z.string(), source: z.string(), flags: z.string() })).optional(),
  /** A project rule with a function cannot cross: the session ends `killed/rules_unknown` without a child. */
  rulesUnknown: z.boolean().optional(),
});

/** What the starter sends on the holder's stdin: secrets travel here and never touch a file. */
export type HolderInput = z.infer<typeof holderInputSchema>;

export const INPUT_FIFO = "in.fifo";
export const HOLDER_MARKER = "--kodel-session-holder";
const END = Buffer.from("KEND");
const DEFAULT_TAIL_BYTES = 256 * 1024;
/** Read this much more than is kept: redaction runs before the final cut (the same rule as `runCommand`). */
const REDACT_MARGIN_BYTES = 1024;
/** How long output that is still in the pipes is read after the child has exited. */
const PIPE_DRAIN_MS = 300;
/** The most a clock of the starter may be ahead of the holder's. */
const MAX_CLOCK_SKEW_MS = 5 * 60_000;
/** The running record is rewritten while output arrives, but not more often than this. */
const STATUS_MIN_INTERVAL_MS = 5_000;

export const frameInput = (input: HolderInput): Buffer => {
  const body = Buffer.from(JSON.stringify(input));
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body, END]);
};

/** Reads one framed input with an explicit end; EOF before the end means the starter died mid-write. */
export const readInput = (stream: NodeJS.ReadableStream): Promise<unknown | undefined> =>
  new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    const done = (value: unknown | undefined) => {
      stream.removeAllListeners("data");
      stream.removeAllListeners("end");
      resolve(value);
    };
    stream.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk as Buffer]);
      if (buf.length < 4) return;
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len + END.length) return;
      if (!buf.subarray(4 + len, 4 + len + END.length).equals(END)) return done(undefined);
      try {
        done(JSON.parse(buf.subarray(4, 4 + len).toString("utf8")) as unknown);
      } catch {
        done(undefined);
      }
    });
    stream.on("end", () => done(undefined));
  });

export interface HolderDeps {
  input: HolderInput;
  /** One line to the starter: `ready` or `HOLDER_BOOT_FAILED:<why>`. */
  boot: (line: string) => void;
  now?: () => number;
  /** For `mode: pty`: the module loader (without one the session ends `holder_error`), and what a test replaces. */
  pty?: PtyHolderParts;
  /** For `mode: sdk`: the engine adapters (without the session's engine it ends `holder_error`), and what a test replaces. */
  sdk?: SdkHolderParts;
}

const toRules = (wire: WireRule[] | undefined): RedactRule[] =>
  (wire ?? []).map((r) => ({ name: r.name, pattern: new RegExp(r.source, r.flags) }));

/** The last `bytes` bytes of a text, cut at a character boundary (a cut inside a UTF-8 sequence leaves U+FFFD at the start). */
const lastBytes = (text: string, bytes: number): string => {
  const buf = Buffer.from(text);
  if (buf.length <= bytes) return text;
  return buf
    .subarray(buf.length - bytes)
    .toString("utf8")
    .replace(/^�+/, "");
};

/** The last bytes of a stream, kept with a margin so redaction sees a secret whole before the end is cut. */
class Ring {
  private data = Buffer.alloc(0);
  cut = false;
  dirty = false;
  constructor(private readonly keep: number) {}
  add(chunk: Buffer): void {
    this.data = Buffer.concat([this.data, chunk]);
    if (this.data.length > this.keep) {
      this.data = this.data.subarray(this.data.length - this.keep);
      this.cut = true;
    }
    this.dirty = true;
  }
  text(): string {
    return this.data.toString("utf8").replace(/^\uFFFD+/, "");
  }
}

/** The redacted tail files: `both` is the interleaved output, the others one stream each. */
export const TAIL_FILES = { both: "tail.txt", stdout: "stdout.txt", stderr: "stderr.txt" } as const;

/** Runs one session to its end. Returns the holder's exit code. */
export async function runHolder(deps: HolderDeps): Promise<number> {
  const { input, boot } = deps;
  const now = deps.now ?? Date.now;
  const statusPath = join(input.dir, STATUS_FILE);
  const identity = processIdentity(process.pid);
  const holder = identity ? { pid: process.pid, identity } : { pid: process.pid };
  const rules = toRules(input.rules);
  const safe = (text: string) => redactText(text, rules);

  if (input.v !== SESSION_FORMAT_VERSION) {
    boot(
      `HOLDER_BOOT_FAILED:the input has version ${input.v}, this holder reads ${SESSION_FORMAT_VERSION}`,
    );
    return 1;
  }
  // Handshake: a start that is late creates nothing; else the first status.json is created exclusively, so a
  // reader's `lost` tombstone (which makes the session final) wins or loses cleanly.
  if (now() - input.started >= input.graceMs) {
    boot("HOLDER_BOOT_FAILED:start_late");
    return 1;
  }
  if (input.started - now() > MAX_CLOCK_SKEW_MS) {
    boot("HOLDER_BOOT_FAILED:the start time is in the future");
    return 1;
  }
  const first: StatusRecord = {
    v: SESSION_FORMAT_VERSION,
    state: "starting",
    by: "holder",
    holder,
    since: now(),
    ...(input.build ? { build: input.build } : {}),
  };
  if (!createExclusive(statusPath, encodeRecord("status", first))) {
    boot("HOLDER_BOOT_FAILED:tombstone");
    return 1;
  }
  const failBoot = (reason: "holder_error" | "rules_unknown", text: string) => {
    try {
      replaceRecord(
        statusPath,
        encodeRecord("status", { ...first, state: "killed", reason, since: now() }),
      );
    } catch {
      // the folder was removed
    }
    boot(`HOLDER_BOOT_FAILED:${safe(text)}`);
    return 1;
  };
  if (input.rulesUnknown) {
    return failBoot("rules_unknown", "a project redaction rule cannot be given to the holder");
  }

  if (input.mode === "pty") {
    return runPtyHolder({
      input,
      boot,
      now,
      first,
      rules,
      safe,
      failBoot,
      tailBytes: input.tailBytes ?? DEFAULT_TAIL_BYTES,
      marginBytes: REDACT_MARGIN_BYTES,
      statusEveryMs: STATUS_MIN_INTERVAL_MS,
      lastBytes,
      parts: deps.pty ?? {},
    });
  }
  if (input.mode === "sdk") {
    return runSdkHolder({
      input,
      boot,
      now,
      first,
      rules,
      safe,
      failBoot,
      tailBytes: input.tailBytes ?? DEFAULT_TAIL_BYTES,
      statusEveryMs: STATUS_MIN_INTERVAL_MS,
      lastBytes,
      parts: deps.sdk ?? {},
    });
  }

  // The input channel exists before the child does: a failure here means nothing ran, so the starter may roll back.
  let fifoFd: number | undefined;
  if (input.input) {
    const fifo = join(input.dir, INPUT_FIFO);
    try {
      if (spawnSync("mkfifo", [fifo]).status !== 0) throw new Error("mkfifo failed");
      // Opened for reading and writing, the FIFO never reports end of file; `send` writes into it.
      fifoFd = openSync(fifo, constants.O_RDWR);
    } catch {
      return failBoot("holder_error", "could not make the input channel");
    }
  }

  let child: ChildProcess;
  try {
    // The mark is forced here too: a starter that did not use `sessionEnv` still gets a marked child.
    const env = { ...input.env, KODEL_ENGINE: "1" };
    const options = {
      cwd: input.cwd,
      env,
      detached: true,
      stdio: [input.input ? "pipe" : "ignore", "pipe", "pipe"] as [
        "pipe" | "ignore",
        "pipe",
        "pipe",
      ],
    };
    child =
      input.command !== undefined
        ? spawn(input.command, { ...options, shell: true })
        : spawn((input.argv ?? [])[0] as string, (input.argv ?? []).slice(1), options);
  } catch (error) {
    return failBoot("holder_error", (error as Error).message);
  }

  // Listen for the exit at once: a child that ends before the holder has recorded it as running would be missed.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    // `exit`, not `close`: a descendant in another session may keep the pipes open long after the child is gone.
    child.once("exit", (c, sig) => {
      if (timer) clearTimeout(timer); // a timeout must not fire during the drain of a normal end
      setTimeout(() => resolve({ code: c, signal: sig }), PIPE_DRAIN_MS);
    });
  });
  let timedOut = false;

  const tailBytes = input.tailBytes ?? DEFAULT_TAIL_BYTES;
  const keepBytes = tailBytes + REDACT_MARGIN_BYTES;
  // Three views of one output: as it came (both streams), and each stream alone. Each keeps its own margin.
  const rings = {
    both: new Ring(keepBytes),
    stdout: new Ring(keepBytes),
    stderr: new Ring(keepBytes),
  };
  let lastOutputAt: number | undefined;
  const collect = (own: "stdout" | "stderr") => (chunk: Buffer) => {
    rings.both.add(chunk);
    rings[own].add(chunk);
    lastOutputAt = now();
  };
  child.stdout?.on("data", collect("stdout"));
  child.stderr?.on("data", collect("stderr"));
  // Redaction runs on the text with its margin, then the end is cut; a cut start loses a private key's header.
  const flush = () => {
    for (const [stream, ring] of Object.entries(rings) as [keyof typeof rings, Ring][]) {
      const file = TAIL_FILES[stream];
      if (!ring.dirty && existsSync(join(input.dir, file))) continue;
      ring.dirty = false;
      const text = ring.text();
      try {
        const target = join(input.dir, file);
        writeFileSync(
          `${target}.tmp`,
          lastBytes(safe(ring.cut ? redactCutPrivateKey(text) : text), tailBytes),
          { mode: 0o600 },
        );
        renameSync(`${target}.tmp`, target);
      } catch {
        // the directory may be gone; the watcher below handles that
      }
    }
  };

  if (fifoFd !== undefined && child.stdin) {
    createReadStream("", { fd: fifoFd, autoClose: false }).pipe(child.stdin);
    child.stdin.on("error", () => {});
  }

  const spawnFailure = await new Promise<Error | undefined>((resolve) => {
    child.once("spawn", () => resolve(undefined));
    child.once("error", (error) => resolve(error));
  });
  if (spawnFailure) return failBoot("holder_error", spawnFailure.message);

  const childId = processIdentity(child.pid as number);
  const running: StatusRecord = {
    ...first,
    state: "running",
    child: childId ? { pid: child.pid as number, identity: childId } : { pid: child.pid as number },
    since: now(),
  };
  const current = readStatus(input.dir);
  if (typeof current === "string" || current.by !== "holder") {
    killNow(child);
    boot("HOLDER_BOOT_FAILED:tombstone");
    return 1;
  }
  try {
    replaceRecord(statusPath, encodeRecord("status", running));
  } catch {
    // The folder was removed under us (the starter gave up): the child must not run on with no record.
    killNow(child);
    return 1;
  }
  boot("ready");

  if (input.timeoutMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, input.timeoutMs);
  }
  let lastWritten = now();
  const watcher = setInterval(() => {
    flush();
    if (!existsSync(input.dir)) {
      killTree(child); // the directory was removed under a live child
      return;
    }
    if (lastOutputAt !== undefined && now() - lastWritten >= STATUS_MIN_INTERVAL_MS) {
      lastWritten = now();
      try {
        replaceRecord(statusPath, encodeRecord("status", { ...running, lastOutputAt }));
      } catch {
        // gone
      }
    }
  }, 1_000);

  const code = await exited;
  clearInterval(watcher);
  flush();

  const stopped = existsSync(join(input.dir, STOP_FILE));
  const final: StatusRecord = {
    ...running,
    since: now(),
    ...(lastOutputAt !== undefined ? { lastOutputAt } : {}),
    ...(timedOut
      ? { state: "killed", reason: "timeout" }
      : stopped
        ? { state: "killed", reason: "stopped" }
        : code.signal
          ? { state: "killed", signal: code.signal }
          : { state: "exited", exitCode: code.code ?? 0 }),
  };
  if (existsSync(input.dir)) {
    const check = readStatus(input.dir);
    if (typeof check !== "string" && check.by === "holder") {
      replaceRecord(statusPath, encodeRecord("status", final));
    }
  }
  return 0;
}

/** For the paths where the holder returns at once: a timer for a later SIGKILL would die with the process. */
const killNow = (child: ChildProcess): void => {
  for (const target of [-(child.pid as number), child.pid as number]) {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // already gone
    }
  }
};

export const BOOT_FILE = "boot.txt";

/** The boot report is a file (written whole, then renamed), not a pipe: an extra stdio pipe is not reliable under Bun and has no equivalent on Windows. */
export const writeBoot = (dir: string, line: string): void => {
  try {
    const tmp = join(dir, `${BOOT_FILE}.tmp`);
    writeFileSync(tmp, `${line}\n`, { mode: 0o600 });
    renameSync(tmp, join(dir, BOOT_FILE));
  } catch {
    // the starter is gone or the folder was removed
  }
};

/** Process entry of the holder: the framed input is stdin; the boot report goes to the session folder. */
export async function holderMain(
  parts: { loadPty?: PtyLoader; engines?: EngineAdapters; mcpBridge?: McpBridgeStarter } = {},
): Promise<number> {
  process.chdir("/");
  const raw = await readInput(process.stdin);
  if (raw === undefined) return 1; // the starter died mid-write: nobody waits for an answer
  const parsed = holderInputSchema.safeParse(raw);
  if (!parsed.success) {
    const dir = (raw as { dir?: unknown } | null)?.dir;
    if (typeof dir === "string" && dir !== "")
      writeBoot(dir, "HOLDER_BOOT_FAILED:the input is not valid");
    return 1;
  }
  const input = parsed.data;
  return runHolder({
    input,
    boot: (line) => writeBoot(input.dir, line),
    ...(parts.loadPty ? { pty: { load: parts.loadPty } } : {}),
    ...(parts.engines || parts.mcpBridge
      ? {
          sdk: {
            ...(parts.engines ? { engines: parts.engines } : {}),
            ...(parts.mcpBridge ? { mcpBridge: parts.mcpBridge } : {}),
          },
        }
      : {}),
  });
}

/** The intermediate process: starts the holder with the same pipe ends and exits at once. */
export function intermediateMain(launch: { exec: string; args: string[] }): void {
  const child = spawn(launch.exec, [...launch.args, HOLDER_MARKER], {
    detached: true,
    stdio: [0, "ignore", "ignore"],
  });
  child.unref();
}

export const readTail = (dir: string, stream: keyof typeof TAIL_FILES = "both"): string => {
  try {
    return readFileSync(join(dir, TAIL_FILES[stream]), "utf8");
  } catch {
    return "";
  }
};
