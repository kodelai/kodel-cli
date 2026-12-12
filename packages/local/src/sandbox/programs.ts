/**
 * The folders of the programs a sandboxed process runs (TASK-M4CA): the `PATH` of the node holds folders in the
 * person's home (`~/.local/bin`, `~/.bun/bin`, an nvm node), which `disk` closes with the home. They are opened
 * read-only, and so is what their links point to (claude's `~/.local/bin/claude` is a link into
 * `~/.local/share/claude/versions`), so the engine and the toolchains still start. Only program folders are opened:
 * `~/.local` as a whole holds the sign-in of other programs.
 */
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, sep } from "node:path";
import { isSameOrInside, LINUX_SYSTEM_READ_PATHS } from "./policy";

/** A folder the sandbox would not show without opening it. */
const hiddenOn = (platform: "darwin" | "linux", home: string, dir: string): boolean =>
  platform === "linux"
    ? !LINUX_SYSTEM_READ_PATHS.some((root) => isSameOrInside(root, dir))
    : isSameOrInside(home, dir);

/** The root of an npm package a path is in (`…/node_modules/<pkg>` or `…/node_modules/@scope/<pkg>`). */
export function packageRootOf(path: string): string | undefined {
  const parts = path.split(sep);
  const at = parts.lastIndexOf("node_modules");
  if (at < 0 || at + 1 >= parts.length) return undefined;
  const scoped = parts[at + 1]?.startsWith("@") === true;
  const end = at + (scoped ? 3 : 2);
  if (end > parts.length) return undefined;
  return parts.slice(0, end).join(sep) || undefined;
}

const realOrUndefined = (path: string): string | undefined => {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
};

/**
 * The folders to open for the programs on `PATH`: each hidden folder of `PATH`, the folder (or package root) of
 * every link in it that points elsewhere, and the `lib/node_modules` beside a node's `bin` (npm, npx).
 */
export function programFolders(input: {
  pathEnv: string | undefined;
  home: string;
  platform: "darwin" | "linux";
}): string[] {
  const out = new Set<string>();
  const home = realOrUndefined(input.home) ?? input.home;
  for (const raw of (input.pathEnv ?? "").split(delimiter)) {
    if (raw === "" || !isAbsolute(raw)) continue;
    const dir = realOrUndefined(raw);
    if (dir === undefined || dir === home || !hiddenOn(input.platform, home, dir)) continue;
    out.add(dir);
    if (basename(dir) === "bin") {
      const modules = join(dirname(dir), "lib", "node_modules");
      if (existsSync(modules)) out.add(modules);
    }
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names.slice(0, 2_000)) {
      const entry = join(dir, name);
      try {
        if (!lstatSync(entry).isSymbolicLink()) continue;
      } catch {
        continue;
      }
      const target = realOrUndefined(entry);
      if (target === undefined || !hiddenOn(input.platform, home, target)) continue;
      out.add(packageRootOf(target) ?? dirname(target));
    }
  }
  // Never the home folder itself or a folder holding it.
  return [...out].filter((dir) => !isSameOrInside(dir, home));
}
