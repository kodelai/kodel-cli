/**
 * The code of a plugin as a tree of files (TASK-PC62): its hash, which trust pins, and the checks that
 * keep it self-contained. A plugin folder holds plain files only (no symbolic link, no `node_modules`),
 * and its modules import only each other and `node:` modules, so the bytes that are hashed are all the
 * code that runs.
 */
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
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

/** How a file of a tree is opened: never through a link in its place, never waiting on a pipe. */
const PLAIN_FILE = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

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
        // Opened as what `lstat` saw: a file swapped for a link meanwhile is not followed, nor a pipe waited on.
        const handle = await open(full, PLAIN_FILE).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ELOOP" || error.code === "EMLINK") return undefined;
          throw error;
        });
        if (handle === undefined) {
          issues.push(`${rel}: a symbolic link is not allowed in a plugin`);
          continue;
        }
        try {
          const now = await handle.stat();
          if (!now.isFile()) {
            issues.push(`${rel}: a plugin holds plain files only`);
            continue;
          }
          bytes += now.size;
          if (bytes > TREE_LIMITS.bytes) {
            issues.push(`larger than ${TREE_LIMITS.bytes / 1024 / 1024} MB`);
            return;
          }
          const data = await handle.readFile();
          files.push({ path: rel, size: data.length, sha256: sha256(data) });
        } finally {
          await handle.close();
        }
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
    // The text checked is the text hashed (`readHashed`): a file swapped back and forth around the check is refused.
    // A type-only import or export is erased before the code runs (Node's type stripping): it loads nothing.
    const text = (await readHashed(root, f)).toString("utf8").replace(TYPE_ONLY, "");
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

/**
 * The bytes of a folder's manifest, a plain file of its own. A link is never followed: the folder may be an agent's,
 * and what a manifest that does not parse holds is said back in the error.
 */
async function readManifest(root: string, expectedId: string | undefined): Promise<Buffer> {
  const handle = await open(join(root, MANIFEST_FILE), PLAIN_FILE).catch(
    (e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") {
        throw new KodelError("PLUGIN_NOT_FOUND", `no ${MANIFEST_FILE} in ${root}`, undefined, {
          plugin: expectedId ?? null,
          from: root,
        });
      }
      if (e.code === "ELOOP" || e.code === "EMLINK") {
        throw invalid(expectedId, [`${MANIFEST_FILE}: a symbolic link is not allowed in a plugin`]);
      }
      throw e;
    },
  );
  try {
    if (!(await handle.stat()).isFile()) {
      throw invalid(expectedId, [`${MANIFEST_FILE} is not a file`]);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** Read a plugin folder as data (no code runs): its manifest, its tree, the self-contained checks. */
export async function inspectPlugin(root: string, expectedId?: string): Promise<InspectedPlugin> {
  const manifestBytes = await readManifest(root, expectedId);
  const manifestText = manifestBytes.toString("utf8");
  const manifest = parseManifest(manifestText);
  if (expectedId !== undefined && manifest.id !== expectedId) {
    throw invalid(expectedId, [
      `the manifest's id is "${manifest.id}", the source names "${expectedId}"`,
    ]);
  }
  const tree = await hashTree(root, manifest.id);
  // The manifest read above and the one hashed into the tree must be the same bytes: a manifest changed in between
  // would pin one and describe another.
  if (tree.files.find((f) => f.path === MANIFEST_FILE)?.sha256 !== sha256(manifestBytes)) {
    throw new KodelError(
      "PLUGIN_UNTRUSTED",
      `the plugin "${manifest.id}" changed while it was read; read it again`,
      undefined,
      { plugin: manifest.id },
    );
  }
  if (!tree.files.some((f) => f.path === manifest.entry)) {
    throw invalid(manifest.id, [`the entry ${manifest.entry} is not in the folder`]);
  }
  const leaving = await importsLeavingTree(root, tree);
  if (leaving.length > 0) throw invalid(manifest.id, leaving);
  return { root, manifest, manifestText, tree };
}

const changedWhileRead = (path: string) =>
  new KodelError(
    "PLUGIN_UNTRUSTED",
    `the plugin changed while it was read (${path} is not what was hashed); read it again`,
    undefined,
    { file: path },
  );

/**
 * The bytes of one file of a tree as they were hashed: a file that is no longer a plain file (a link put in its place
 * is not followed, a pipe is not waited on) or whose bytes differ from its hash is refused.
 */
async function readHashed(root: string, f: TreeFile): Promise<Buffer> {
  const handle = await open(join(root, ...f.path.split("/")), PLAIN_FILE).catch(() => {
    throw changedWhileRead(f.path);
  });
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size !== f.size) throw changedWhileRead(f.path);
    const data = await handle.readFile();
    if (sha256(data) !== f.sha256) throw changedWhileRead(f.path);
    return data;
  } finally {
    await handle.close();
  }
}

const unique = () => `${process.pid}-${randomBytes(6).toString("hex")}`;

/**
 * Copy the files of a tree to `dest`: exactly the bytes that were hashed (a file changed or swapped for a link since
 * is refused, `PLUGIN_UNTRUSTED`), written beside `dest`, hashed again, then renamed in place. A `dest` that already
 * holds the tree is kept (another copy got there first, or a plugin runs from it); one that holds something else is
 * moved aside and removed.
 */
export async function copyTree(root: string, tree: PluginTree, dest: string): Promise<void> {
  const tmp = `${dest}.tmp-${unique()}`;
  try {
    await mkdir(tmp, { recursive: true });
    for (const f of tree.files) {
      const to = join(tmp, ...f.path.split("/"));
      await mkdir(dirname(to), { recursive: true });
      await writeFile(to, await readHashed(root, f), { flag: "wx" });
    }
    if ((await hashTree(tmp)).hash !== tree.hash) throw changedWhileRead(".");
    await mkdir(dirname(dest), { recursive: true });
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, dest);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "ENOTDIR") throw error;
        if (attempt >= 5) throw error;
      }
      const there = await hashTree(dest).catch(() => undefined);
      if (there?.hash === tree.hash) return;
      const aside = `${dest}.old-${unique()}`;
      await rename(dest, aside).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      await rm(aside, { recursive: true, force: true });
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
