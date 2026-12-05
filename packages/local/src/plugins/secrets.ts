/**
 * The node's secret store for plugins (TASK-PC62, docs/plans/plugin_design.md, "The node's secret
 * store"): `<base>/secrets/plugins/<id>.json`, mode 0600, outside the history base. Written by the
 * person (the window, `kodel plugin secret set`); read only to start the plugin's process. Nothing here
 * ever returns a value to a caller that shows it: `status` says which names are set.
 */
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import { ENV_NAME } from "@kodel-ai/pipeline-core/plugins";

export const SECRETS_VERSION = 1;
const MAX_VALUE = 16 * 1024;

interface SecretsFile {
  v: 1;
  values: Record<string, string>;
}

export class PluginSecrets {
  constructor(readonly base: string) {}

  file(id: string): string {
    return join(this.base, "secrets", "plugins", `${id}.json`);
  }

  private async read(id: string): Promise<SecretsFile> {
    let text: string;
    try {
      text = await readFile(this.file(id), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { v: 1, values: {} };
      throw e;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new KodelError("UNSUPPORTED_FORMAT", `the secrets of plugin "${id}" are not JSON`);
    }
    const r = raw as Partial<SecretsFile> | null;
    if (typeof r?.v === "number" && r.v > SECRETS_VERSION) {
      throw new KodelError(
        "UNSUPPORTED_FORMAT",
        `the secrets of plugin "${id}" are of version ${r.v}: upgrade kodel`,
      );
    }
    if (r?.v !== 1 || typeof r.values !== "object" || r.values === null) {
      throw new KodelError("UNSUPPORTED_FORMAT", `the secrets of plugin "${id}" cannot be read`);
    }
    const values: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.values)) if (typeof v === "string") values[k] = v;
    return { v: 1, values };
  }

  /** Set one value, or clear it with `undefined`. */
  async set(id: string, name: string, value: string | undefined): Promise<void> {
    if (!ENV_NAME.test(name)) {
      throw new KodelError("INVALID_ARGUMENTS", `${name} is not the name of a variable`);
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
    const current = await this.read(id);
    if (value === undefined) delete current.values[name];
    else current.values[name] = value;
    const file = this.file(id);
    await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}`;
    await writeFile(tmp, `${JSON.stringify(current)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, file);
  }

  /** Which of the names are set; never the values. */
  async status(id: string, names: readonly string[]): Promise<Record<string, boolean>> {
    const { values } = await this.read(id);
    return Object.fromEntries(names.map((n) => [n, values[n] !== undefined]));
  }

  /**
   * The values to start the plugin with: for each declared name, the store's value, else the node's
   * environment. Only the plugin's process gets them.
   */
  async valuesFor(
    id: string,
    names: readonly string[],
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<Record<string, string>> {
    const { values } = await this.read(id);
    const out: Record<string, string> = {};
    for (const n of names) {
      const v = values[n] ?? env[n];
      if (v !== undefined && v !== "") out[n] = v;
    }
    return out;
  }

  async remove(id: string): Promise<void> {
    await rm(this.file(id), { force: true });
  }
}
