/**
 * The plugins that ship inside kodel (`from: builtin:<name>`) and what a plugin is told of its project. A bundled
 * plugin is beside the built `kodel.js` (`dist/plugins/<name>/`), or in `plugins/<name>/` of this repository during
 * development; `KODEL_BUNDLED_PLUGINS` names another folder of them (tests).
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProjectRepo } from "@kodel-ai/pipeline-core/plugins";

/** The variable that points the bundled GitHub plugin at another API (a fake one in tests). */
export const GITHUB_API_ENV = "KODEL_GITHUB_API";

export function bundledPluginsDir(env: Record<string, string | undefined> = process.env): string {
  const given = env.KODEL_BUNDLED_PLUGINS;
  if (given) return given;
  const here = dirname(fileURLToPath(import.meta.url));
  const built = join(here, "plugins");
  if (existsSync(join(built, "github"))) return built;
  return fileURLToPath(new URL("../../../../plugins", import.meta.url));
}

/**
 * The git remotes of a checkout, `origin` first: what `host.project.repos` gives a plugin. Empty when the folder is
 * not a git checkout or has no remote.
 */
export function projectRepos(root: string): Promise<ProjectRepo[]> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", root, "config", "--get-regexp", "^remote\\..*\\.url$"],
      { encoding: "utf8", timeout: 5_000 },
      (error, stdout) => {
        if (error) {
          resolve([]);
          return;
        }
        const repos: ProjectRepo[] = [];
        for (const line of stdout.split("\n")) {
          const m = /^remote\.(.+)\.url\s+(.+)$/.exec(line.trim());
          // A token kept in a url is the checkout's, never the plugin's.
          if (m)
            repos.push({
              remote: m[1] as string,
              url: (m[2] as string).replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, "$1"),
            });
        }
        repos.sort((a, b) =>
          a.remote === "origin" ? -1 : b.remote === "origin" ? 1 : a.remote.localeCompare(b.remote),
        );
        resolve(repos);
      },
    );
  });
}
