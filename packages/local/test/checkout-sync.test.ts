// The node keeps a checkout up to date with origin only when nothing of the person's can be lost.
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CheckoutSync,
  createCheckoutSyncer,
  describeCheckoutSync,
  syncCheckout,
} from "../src/checkout-sync";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const commit = (dir: string, file: string) => {
  writeFileSync(join(dir, file), `${file}\n`);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", file);
  return git(dir, "rev-parse", "HEAD");
};

/** origin with one commit on main, a checkout of it, and a second clone that pushes. */
function fixture() {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "kodel-sync-")));
  dirs.push(top);
  const origin = join(top, "origin.git");
  const pusher = join(top, "pusher");
  const repo = join(top, "repo");
  git(top, "init", "-q", "--bare", "-b", "main", origin);
  git(top, "clone", "-q", origin, pusher);
  commit(pusher, "a.txt");
  git(pusher, "push", "-q", "origin", "HEAD:main");
  git(top, "clone", "-q", origin, repo);
  const push = (file: string) => {
    const sha = commit(pusher, file);
    git(pusher, "push", "-q", "origin", "HEAD:main");
    return sha;
  };
  return { top, origin, repo, push };
}

describe("keeping the checkout up to date", () => {
  test("sync_checkout_moves_forward_to_origin", async () => {
    const f = fixture();
    const from = git(f.repo, "rev-parse", "HEAD");
    const to = f.push("b.txt");
    expect(await syncCheckout(f.repo, "main")).toEqual({ kind: "moved", from, to });
    expect(git(f.repo, "rev-parse", "HEAD")).toBe(to);
    expect(existsSync(join(f.repo, "b.txt"))).toBe(true);
    expect(await syncCheckout(f.repo, "main")).toEqual({ kind: "up_to_date" });
  });

  test("sync_checkout_on_another_branch_is_fetched_not_moved", async () => {
    const f = fixture();
    git(f.repo, "switch", "-q", "-c", "mine");
    const to = f.push("b.txt");
    expect(await syncCheckout(f.repo, "main")).toEqual({ kind: "other_branch", branch: "mine" });
    expect(git(f.repo, "rev-parse", "refs/remotes/origin/main")).toBe(to);
    expect(existsSync(join(f.repo, "b.txt"))).toBe(false);
  });

  test("sync_checkout_with_changes_of_its_own_is_left_alone", async () => {
    const f = fixture();
    writeFileSync(join(f.repo, "a.txt"), "edited\n");
    f.push("b.txt");
    expect(await syncCheckout(f.repo, "main")).toEqual({ kind: "changes" });
    expect(existsSync(join(f.repo, "b.txt"))).toBe(false);
  });

  test("sync_checkout_with_commits_of_its_own_is_never_rewritten", async () => {
    const f = fixture();
    const own = commit(f.repo, "mine.txt");
    f.push("b.txt");
    expect(await syncCheckout(f.repo, "main")).toEqual({ kind: "diverged" });
    expect(git(f.repo, "rev-parse", "HEAD")).toBe(own);
  });

  test("sync_checkout_with_origin_gone_says_so_in_kodels_words", async () => {
    const f = fixture();
    git(f.repo, "remote", "set-url", "origin", join(f.top, "nowhere.git"));
    const result = await syncCheckout(f.repo, "main");
    expect(result).toEqual({ kind: "unreachable" });
    expect(describeCheckoutSync("main", result)).toBe(
      "origin could not be fetched: the checkout is not brought up to date with origin/main",
    );
  });

  test("sync_checkout_runs_no_hook_of_the_repository", async () => {
    const f = fixture();
    const mark = join(f.top, "hook-ran");
    writeFileSync(join(f.repo, ".git", "hooks", "post-merge"), `#!/bin/sh\ntouch '${mark}'\n`, {
      mode: 0o755,
    });
    f.push("b.txt");
    expect((await syncCheckout(f.repo, "main")).kind).toBe("moved");
    expect(existsSync(mark)).toBe(false);
  });
});

describe("the node's look", () => {
  const syncer = (settings: { enabled: boolean; interval_s: number; branch?: string }) => {
    let t = 0;
    const log: string[] = [];
    const results: CheckoutSync[] = [];
    let calls = 0;
    const run = createCheckoutSyncer({
      read: async () => settings,
      log: (line) => log.push(line),
      now: () => t,
      sync: async () => {
        calls++;
        return results.shift() ?? { kind: "up_to_date" };
      },
    });
    return {
      run,
      log,
      results,
      calls: () => calls,
      advance: (ms: number) => {
        t += ms;
      },
    };
  };

  test("sync_off_never_touches_the_checkout", async () => {
    const s = syncer({ enabled: false, interval_s: 60, branch: "main" });
    await s.run();
    expect(s.calls()).toBe(0);
  });

  test("sync_looks_at_most_every_interval_and_says_a_state_once", async () => {
    const s = syncer({ enabled: true, interval_s: 60, branch: "main" });
    s.results.push({ kind: "changes" }, { kind: "changes" });
    await s.run();
    s.advance(30_000);
    await s.run();
    expect(s.calls()).toBe(1);
    s.advance(30_000);
    await s.run();
    expect(s.calls()).toBe(2);
    expect(s.log).toEqual([
      "the checkout has changes of its own: it is not brought up to date with origin/main",
    ]);
  });

  test("sync_says_each_move", async () => {
    const s = syncer({ enabled: true, interval_s: 10, branch: "main" });
    s.results.push(
      { kind: "moved", from: "a".repeat(40), to: "b".repeat(40) },
      { kind: "moved", from: "b".repeat(40), to: "c".repeat(40) },
    );
    await s.run();
    s.advance(10_000);
    await s.run();
    s.advance(10_000);
    await s.run();
    expect(s.log).toEqual([
      "the checkout is brought up to date with origin/main (aaaaaaa..bbbbbbb)",
      "the checkout is brought up to date with origin/main (bbbbbbb..ccccccc)",
    ]);
  });

  test("sync_of_a_project_with_no_one_branch_does_nothing", async () => {
    const s = syncer({ enabled: true, interval_s: 60 });
    await s.run();
    expect(s.calls()).toBe(0);
  });
});
