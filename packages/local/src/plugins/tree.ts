/**
 * The code of a plugin as a tree of files (TASK-PC62): its hash, which trust pins, and the checks that
 * keep it self-contained. A plugin folder holds plain files only (no symbolic link, no `node_modules`),
 * and its modules import only each other and `node:` modules, so the bytes that are hashed are all the
 * code that runs.
 */
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join, posix, relative, sep } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import { MANIFEST_FILE, type PluginManifest, parseManifest } from "@kodel-ai/pipeline-core/plugins";

export const TREE_LIMITS = { files: 2_000, bytes: 50 * 1024 * 1024 } as const;

/** Folders that are never part of a plugin's code. */
const SKIPPED = new Set([".git"]);
const CODE_FILE = /\.(m?js|cjs|ts|mts|cts)$/;

export interface TreeFile {
  /** Relative, with `/`. */
  path: string;
  size: number;
  sha256: string;
}

export interface PluginTree {
  hash: string;
  files: TreeFile[];
  bytes: number;
}

const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

const invalid = (plugin: string | undefined, issues: string[]) =>
  new KodelError(
    "PLUGIN_INVALID",
    `the plugin${plugin ? ` "${plugin}"` : ""} cannot be used: ${issues.join("; ")}`,
    issues,
    {
      plugin: plugin ?? null,
      issues,
    },
  );

/** Every file of the tree, sorted, with its hash; refuses links, `node_modules` and a tree too large. */
export async function hashTree(root: string, plugin?: string): Promise<PluginTree> {
  const files: TreeFile[] = [];
  let bytes = 0;
  const issues: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (SKIPPED.has(e.name) && dir === root) continue;
      const full = join(dir, e.name);
      const rel = relative(root, full).split(sep).join(posix.sep);
      if (e.name === "node_modules") {
        issues.push(`${rel}: a plugin bundles what it uses; node_modules is not allowed`);
        continue;
      }
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        issues.push(`${rel}: a symbolic link is not allowed in a plugin`);
      } else if (st.isDirectory()) {
        await walk(full);
      } else if (st.isFile()) {
        if (files.length >= TREE_LIMITS.files) {
          issues.push(`more than ${TREE_LIMITS.files} files`);
          return;
        }
        bytes += st.size;
        if (bytes > TREE_LIMITS.bytes) {
          issues.push(`larger than ${TREE_LIMITS.bytes / 1024 / 1024} MB`);
          return;
        }
        files.push({ path: rel, size: st.size, sha256: sha256(await readFile(full)) });
      }
    }
  };
  try {
    await walk(root);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw new KodelError(
        "PLUGIN_NOT_FOUND",
        `the plugin folder ${root} does not exist`,
        undefined,
        {
          plugin: plugin ?? null,
          from: root,
        },
      );
    }
    throw e;
  }
  if (issues.length > 0) throw invalid(plugin, issues);
  const hash = sha256(files.map((f) => `${f.path}\0${f.sha256}\n`).join(""));
  return { hash, files, bytes };
}

// Names, braces, commas and `* as` only, and never a second `import` or `export` inside: so a type import
// cannot swallow a real one that follows it.
const TYPE_ONLY =
  /\b(?:import|export)\s+type\s+(?:(?!\b(?:import|export|from)\b)[\w\s{},*$])*\bfrom\s*["'][^"']+["']/g;

// A specifier never spans a line: without that, the text of a string such as `"...made from");` up to the
// next quote on a later line would read as an import.
const SPECIFIERS = [
  /\bfrom\s*["']([^"'\n]+)["']/g,
  /\bimport\s*["']([^"'\n]+)["']/g,
  /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
  /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
];

/**
 * The imports of the code files that leave the folder: a bare name (a package) or a relative path out
 * of it. A plugin bundles what it uses. This reads the text, so an import built at run time is not
 * seen; the permission model of the plugin process is the fence for that one.
 */
export async function importsLeavingTree(root: string, tree: PluginTree): Promise<string[]> {
  const out: string[] = [];
  for (const f of tree.files) {
    if (!CODE_FILE.test(f.path)) continue;
    // A type-only import or export is erased before the code runs (Node's type stripping): it loads nothing.
    const text = (await readFile(join(root, f.path), "utf8")).replace(TYPE_ONLY, "");
    for (const re of SPECIFIERS) {
      for (const m of text.matchAll(re)) {
        const spec = m[1] as string;
        if (spec.startsWith("node:")) continue;
        if (spec.startsWith("./") || spec.startsWith("../")) {
          const target = posix.normalize(posix.join(posix.dirname(f.path), spec));
          if (target.startsWith("../") || target === "..")
            out.push(`${f.path}: ${spec} is outside the plugin's folder`);
          continue;
        }
        out.push(`${f.path}: ${spec} is a package; bundle it into the plugin`);
      }
    }
  }
  return [...new Set(out)];
}

export interface InspectedPlugin {
  root: string;
  manifest: PluginManifest;
  manifestText: string;
  tree: PluginTree;
}

/** Read a plugin folder as data (no code runs): its manifest, its tree, the self-contained checks. */
export async function inspectPlugin(root: string, expectedId?: string): Promise<InspectedPlugin> {
  let manifestText: string;
  try {
    manifestText = await readFile(join(root, MANIFEST_FILE), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw new KodelError("PLUGIN_NOT_FOUND", `no ${MANIFEST_FILE} in ${root}`, undefined, {
        plugin: expectedId ?? null,
        from: root,
      });
    }
    throw e;
  }
  const manifest = parseManifest(manifestText);
  if (expectedId !== undefined && manifest.id !== expectedId) {
    throw invalid(expectedId, [
      `the manifest's id is "${manifest.id}", the source names "${expectedId}"`,
    ]);
  }
  const tree = await hashTree(root, manifest.id);
  if (!tree.files.some((f) => f.path === manifest.entry)) {
    throw invalid(manifest.id, [`the entry ${manifest.entry} is not in the folder`]);
  }
  const leaving = await importsLeavingTree(root, tree);
  if (leaving.length > 0) throw invalid(manifest.id, leaving);
  return { root, manifest, manifestText, tree };
}

/** Copy the files of a tree to `dest` (written beside it, then renamed in place). */
export async function copyTree(root: string, tree: PluginTree, dest: string): Promise<void> {
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
  await rm(tmp, { recursive: true, force: true });
  for (const f of tree.files) {
    const to = join(tmp, ...f.path.split("/"));
    await mkdir(dirname(to), { recursive: true });
    await copyFile(join(root, ...f.path.split("/")), to);
  }
  await mkdir(dirname(dest), { recursive: true });
  await rm(dest, { recursive: true, force: true });
  await rename(tmp, dest);
}
