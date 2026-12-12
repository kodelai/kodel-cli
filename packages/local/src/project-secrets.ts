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
 *
 * A secret may be a link to the node's GitHub sign-in (`link: "github"`) in place of a value: it is read when it is
 * used, so a person who signs in again is seen by the next plugin, agent and redaction, and a node that signed out
 * gives none.
 */
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import { ENV_NAME } from "@kodel-ai/pipeline-core/plugins";
import { withDirLock } from "./dir-lock";
import { githubToken } from "./github-credential";

export const SECRETS_VERSION = 1;
const MAX_VALUE = 16 * 1024;
const MAX_SECRETS = 200;

/** What a secret may stand for in place of a value: the node's own sign-in of that name. */
export type SecretLink = "github";

interface StoredSecret {
  /** Empty for a link. */
  value: string;
  link?: SecretLink;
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
  /**
   * The entries this kodel cannot read (a shape of a newer one), kept as they are: a write of another secret never
   * drops them, and none of them is ever used.
   */
  unread?: Record<string, unknown>;
}

/** A secret as it may be shown: everything but its value. */
export interface SecretView {
  name: string;
  /** The node's sign-in it stands for, read when it is used. */
  link?: SecretLink;
  set_by: string;
  set_at: number;
  expires_at?: number;
  agents: boolean;
}

export interface SecretChange {
  /** A new value; absent keeps the one there is (a change of `expires_at` or `agents` only). */
  value?: string;
  /** In place of a value: stand for the node's sign-in of that name from now on. */
  link?: SecretLink;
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
    const unread: Record<string, unknown> = {};
    for (const [name, s] of Object.entries(r.secrets)) {
      const e = s as Partial<StoredSecret> | null;
      const link = e?.link === "github" ? e.link : undefined;
      if (
        typeof e?.set_by !== "string" ||
        typeof e.set_at !== "number" ||
        (e.link !== undefined && link === undefined) ||
        (link === undefined && typeof e.value !== "string")
      ) {
        unread[name] = s;
        continue;
      }
      secrets[name] = {
        value: link === undefined ? (e.value as string) : "",
        ...(link === undefined ? {} : { link }),
        set_by: e.set_by,
        set_at: e.set_at,
        ...(typeof e.expires_at === "number" ? { expires_at: e.expires_at } : {}),
        agents: e.agents === true,
      };
    }
    return { v: 1, secrets, ...(Object.keys(unread).length === 0 ? {} : { unread }) };
  }

  private async write(data: SecretsFile): Promise<void> {
    const file = this.file;
    const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    const stored = { v: data.v, secrets: { ...data.unread, ...data.secrets } };
    try {
      await writeFile(tmp, `${JSON.stringify(stored)}\n`, { mode: 0o600, flag: "wx" });
      await chmod(tmp, 0o600);
      await rename(tmp, file);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  }

  /** A change of the file: read, changed and written under one lock, so two changes at once both land. */
  private async change<T>(f: (data: SecretsFile) => Promise<T> | T): Promise<T> {
    const dir = join(this.file, "..");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return withDirLock(`${this.file}.lock`, async () => f(await this.read()), { staleMs: 30_000 });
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
    const { value, link } = change;
    if (value !== undefined && link !== undefined) {
      throw new KodelError("INVALID_ARGUMENTS", `${name}: give a value or a link, not both`);
    }
    if (
      value !== undefined &&
      (value === "" || value.length > MAX_VALUE || /[\r\n\0]/.test(value))
    ) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `the value of ${name} must be one line of at most ${MAX_VALUE} characters`,
      );
    }
    return this.change(async (data) => {
      const before = data.secrets[name];
      if (before === undefined && value === undefined && link === undefined) {
        throw new KodelError("INVALID_ARGUMENTS", `${name} is not set: give its value`);
      }
      if (before === undefined && Object.keys(data.secrets).length >= MAX_SECRETS) {
        throw new KodelError("INVALID_ARGUMENTS", `a project keeps at most ${MAX_SECRETS} secrets`);
      }
      const expires =
        change.expires_at === undefined ? before?.expires_at : (change.expires_at ?? undefined);
      const fresh = value !== undefined || link !== undefined;
      const keptLink = fresh ? link : before?.link;
      const next: StoredSecret = {
        value: fresh ? (value ?? "") : (before?.value ?? ""),
        ...(keptLink === undefined ? {} : { link: keptLink }),
        // A new value is a new secret: who set it and when; a change of the rest keeps them.
        set_by: !fresh && before ? before.set_by : change.by,
        set_at: !fresh && before ? before.set_at : change.at,
        ...(expires === undefined ? {} : { expires_at: expires }),
        agents: change.agents ?? before?.agents ?? false,
      };
      data.secrets[name] = next;
      // A secret set again in a shape this kodel reads replaces the one it could not.
      delete data.unread?.[name];
      await this.write(data);
      const { value: _, ...shown } = next;
      return { name, ...shown };
    });
  }

  /** Whether there was one. */
  async remove(name: string): Promise<boolean> {
    return this.change(async (data) => {
      if (data.secrets[name] === undefined && data.unread?.[name] === undefined) return false;
      delete data.secrets[name];
      delete data.unread?.[name];
      await this.write(data);
      return true;
    });
  }

  /** Which of the names are set here; never the values. */
  async status(names: readonly string[]): Promise<Record<string, boolean>> {
    const { secrets } = await this.read();
    return Object.fromEntries(names.map((n) => [n, secrets[n] !== undefined]));
  }

  /** The value a secret stands for now: its own, or the node's sign-in it links to (none when signed out). */
  private async valueOf(s: StoredSecret): Promise<string | undefined> {
    if (s.link === undefined) return s.value;
    if (s.link === "github") {
      return await githubToken(this.base).catch(() => undefined);
    }
    return undefined;
  }

  /** For each name, the value kept here, else the node's environment: what a plugin's process starts with. */
  async valuesFor(
    names: readonly string[],
    env: Record<string, string | undefined> = process.env,
  ): Promise<Record<string, string>> {
    const { secrets } = await this.read();
    const out: Record<string, string> = {};
    for (const n of names) {
      const kept = secrets[n];
      // A link the node cannot follow (signed out) is not set: the environment does not stand in for it.
      const v = kept !== undefined ? await this.valueOf(kept) : env[n];
      if (v !== undefined && v !== "") out[n] = v;
    }
    return out;
  }

  /** The secrets the project's agents get, by name. */
  async forAgents(): Promise<Record<string, string>> {
    const { secrets } = await this.read();
    const out: Record<string, string> = {};
    for (const [n, s] of Object.entries(secrets)) {
      if (!s.agents) continue;
      const v = await this.valueOf(s);
      if (v !== undefined && v !== "") out[n] = v;
    }
    return out;
  }

  /** Every value kept here: what the node redacts. */
  async values(): Promise<string[]> {
    const { secrets } = await this.read();
    const out: string[] = [];
    for (const s of Object.values(secrets)) {
      const v = await this.valueOf(s);
      if (v !== undefined && v !== "") out.push(v);
    }
    return out;
  }
}
