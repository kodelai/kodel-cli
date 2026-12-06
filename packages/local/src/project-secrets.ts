/**
 * The secrets of a project (TASK-PSBC): `<base>/secrets/projects/<project>.json`, mode 0600, outside the history
 * base and every repository. Written by the person (the window's Secrets screen, `kodel secret set`); a secret is
 * one project's and is used by name, never copied:
 *
 * - a plugin of the project reads the names of its manifest's `env` from here (else the node's environment);
 * - the project's agents and the command steps of its runs get the secrets marked `agents` (`session-env.ts`);
 * - the node redacts every value it keeps, as a literal, from everything it writes.
 *
 * Nothing here returns a value to a caller that shows it: `list` gives the names and what is known about them.
 */
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import { ENV_NAME } from "@kodel-ai/pipeline-core/plugins";

export const SECRETS_VERSION = 1;
const MAX_VALUE = 16 * 1024;
const MAX_SECRETS = 200;

interface StoredSecret {
  value: string;
  /** Who set it: `local` (the socket or a terminal) or `device <id>`. */
  set_by: string;
  /** When, in milliseconds since the epoch. */
  set_at: number;
  /** When it stops working, where the person said so; milliseconds since the epoch. */
  expires_at?: number;
  /** Given to the project's agents and to the command steps of its runs. */
  agents: boolean;
}

interface SecretsFile {
  v: 1;
  secrets: Record<string, StoredSecret>;
}

/** A secret as it may be shown: everything but its value. */
export interface SecretView {
  name: string;
  set_by: string;
  set_at: number;
  expires_at?: number;
  agents: boolean;
}

export interface SecretChange {
  /** A new value; absent keeps the one there is (a change of `expires_at` or `agents` only). */
  value?: string;
  /** `null` takes the expiry away. */
  expires_at?: number | null;
  agents?: boolean;
  by: string;
  at: number;
}

/** A secret's name: a variable name, not one of kodel's own. */
export function secretNameProblem(name: string): string | undefined {
  if (!ENV_NAME.test(name)) return `${name} is not the name of a variable (A-Z, 0-9 and _)`;
  if (name.startsWith("KODEL_")) return "a name that starts with KODEL_ is kodel's own";
  return undefined;
}

export class ProjectSecrets {
  /** `project`: the project's folder relative to the base, the key of its trust records. */
  constructor(
    readonly base: string,
    readonly project: string,
  ) {}

  get file(): string {
    return join(this.base, "secrets", "projects", `${encodeURIComponent(this.project)}.json`);
  }

  private async read(): Promise<SecretsFile> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { v: 1, secrets: {} };
      throw e;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new KodelError("UNSUPPORTED_FORMAT", "the secrets of the project are not JSON");
    }
    const r = raw as Partial<SecretsFile> | null;
    if (typeof r?.v === "number" && r.v > SECRETS_VERSION) {
      throw new KodelError(
        "UNSUPPORTED_FORMAT",
        `the secrets of the project are of version ${r.v}: upgrade kodel`,
      );
    }
    if (r?.v !== 1 || typeof r.secrets !== "object" || r.secrets === null) {
      throw new KodelError("UNSUPPORTED_FORMAT", "the secrets of the project cannot be read");
    }
    const secrets: Record<string, StoredSecret> = {};
    for (const [name, s] of Object.entries(r.secrets)) {
      const e = s as Partial<StoredSecret> | null;
      if (typeof e?.value !== "string" || typeof e.set_by !== "string") continue;
      if (typeof e.set_at !== "number") continue;
      secrets[name] = {
        value: e.value,
        set_by: e.set_by,
        set_at: e.set_at,
        ...(typeof e.expires_at === "number" ? { expires_at: e.expires_at } : {}),
        agents: e.agents === true,
      };
    }
    return { v: 1, secrets };
  }

  private async write(data: SecretsFile): Promise<void> {
    const file = this.file;
    await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}`;
    await writeFile(tmp, `${JSON.stringify(data)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, file);
  }

  /** Every secret, without its value, by name. */
  async list(): Promise<SecretView[]> {
    const { secrets } = await this.read();
    return Object.entries(secrets)
      .map(([name, { value: _, ...rest }]) => ({ name, ...rest }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Set a secret or change what is known about it. A new one needs a value. */
  async set(name: string, change: SecretChange): Promise<SecretView> {
    const problem = secretNameProblem(name);
    if (problem !== undefined) throw new KodelError("INVALID_ARGUMENTS", problem);
    const { value } = change;
    if (
      value !== undefined &&
      (value === "" || value.length > MAX_VALUE || /[\r\n\0]/.test(value))
    ) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `the value of ${name} must be one line of at most ${MAX_VALUE} characters`,
      );
    }
    const data = await this.read();
    const before = data.secrets[name];
    if (before === undefined && value === undefined) {
      throw new KodelError("INVALID_ARGUMENTS", `${name} is not set: give its value`);
    }
    if (before === undefined && Object.keys(data.secrets).length >= MAX_SECRETS) {
      throw new KodelError("INVALID_ARGUMENTS", `a project keeps at most ${MAX_SECRETS} secrets`);
    }
    const expires =
      change.expires_at === undefined ? before?.expires_at : (change.expires_at ?? undefined);
    const next: StoredSecret = {
      value: value ?? before?.value ?? "",
      // A new value is a new secret: who set it and when; a change of the rest keeps them.
      set_by: value === undefined && before ? before.set_by : change.by,
      set_at: value === undefined && before ? before.set_at : change.at,
      ...(expires === undefined ? {} : { expires_at: expires }),
      agents: change.agents ?? before?.agents ?? false,
    };
    data.secrets[name] = next;
    await this.write(data);
    const { value: _, ...shown } = next;
    return { name, ...shown };
  }

  /** Whether there was one. */
  async remove(name: string): Promise<boolean> {
    const data = await this.read();
    if (data.secrets[name] === undefined) return false;
    delete data.secrets[name];
    await this.write(data);
    return true;
  }

  /** Which of the names are set here; never the values. */
  async status(names: readonly string[]): Promise<Record<string, boolean>> {
    const { secrets } = await this.read();
    return Object.fromEntries(names.map((n) => [n, secrets[n] !== undefined]));
  }

  /** For each name, the value kept here, else the node's environment: what a plugin's process starts with. */
  async valuesFor(
    names: readonly string[],
    env: Record<string, string | undefined> = process.env,
  ): Promise<Record<string, string>> {
    const { secrets } = await this.read();
    const out: Record<string, string> = {};
    for (const n of names) {
      const v = secrets[n]?.value ?? env[n];
      if (v !== undefined && v !== "") out[n] = v;
    }
    return out;
  }

  /** The secrets the project's agents get, by name. */
  async forAgents(): Promise<Record<string, string>> {
    const { secrets } = await this.read();
    return Object.fromEntries(
      Object.entries(secrets)
        .filter(([, s]) => s.agents)
        .map(([n, s]) => [n, s.value]),
    );
  }

  /** Every value kept here: what the node redacts. */
  async values(): Promise<string[]> {
    const { secrets } = await this.read();
    return Object.values(secrets).map((s) => s.value);
  }
}
