/**
 * The words of where a run or a session works (RWSP), as the line under a feed's header and the Workspace window show
 * them: a folder short enough for one line, the branch and its base, what is not committed, whose copy a session uses.
 */
import { expect, test } from "bun:test";
import type { WorkspacePlace } from "@kodel-ai/node-client";
import {
  agoWords,
  aheadWords,
  branchWords,
  homeShort,
  sharedWords,
  shortRoot,
  sizeWords,
  uncommittedWords,
  wfileRefOf,
  wfileWinId,
  workspaceTitle,
} from "@kodel-ai/ui/where-model";

const place = (over: Partial<WorkspacePlace>): WorkspacePlace => ({
  id: "session:wabcd1234",
  kind: "session",
  machine: { kind: "worktree", host: "kodel-box" },
  root: "/home/kodel/.kodel/projects/shop/work/r_0my3abcde_k2p9",
  repos: [],
  capabilities: { files: false, git: false, terminal: false },
  ...over,
});

test("rwsp_a_folder_is_shown_from_home_and_cut_to_its_last_two_parts", () => {
  expect(homeShort("/Users/ann/code/shop")).toBe("~/code/shop");
  expect(homeShort("/home/kodel")).toBe("~");
  expect(homeShort("/root/x")).toBe("~/x");
  expect(homeShort("/srv/shop")).toBe("/srv/shop");
  // Not a home: a folder whose name only starts like one.
  expect(homeShort("/Users")).toBe("/Users");
  expect(shortRoot("/home/kodel/.kodel/projects/shop/work/r_0my3abcde_k2p9", 32)).toBe(
    "…/work/r_0my3abcde_k2p9",
  );
  expect(shortRoot("/Users/ann/shop", 32)).toBe("~/shop");
});

test("rwsp_the_branch_its_base_and_how_far_it_went_in_words", () => {
  expect(
    branchWords({
      name: "shop",
      path: "",
      branch: "kodel/GH-12",
      base: { ref: "main" },
      uncommitted: 0,
    }),
  ).toEqual({
    branch: "kodel/GH-12",
    base: "main",
  });
  expect(
    branchWords({ name: "shop", path: "", branch: null, head: "9c04e7b", uncommitted: 0 }).branch,
  ).toBe("detached @ 9c04e7b");
  expect(
    aheadWords({ name: "s", path: "", branch: "b", ahead: 1, behind: 2, uncommitted: 0 }),
  ).toBe("1 commit ahead · 2 behind");
  expect(
    aheadWords({ name: "s", path: "", branch: "b", ahead: 0, behind: 0, uncommitted: 0 }),
  ).toBeUndefined();
  expect(uncommittedWords(0)).toBeUndefined();
  expect(uncommittedWords(2)).toBe("2 uncommitted");
  expect(uncommittedWords(1, true)).toBe("1 file not committed");
});

test("rwsp_a_session_in_a_runs_copy_says_whose_and_a_window_is_titled_by_its_workspace", () => {
  expect(sharedWords(place({ shared: "run:r_0my3abcde_k2p9" }))).toBe(
    "in the worktree of run r_0my3abcde_k2p9",
  );
  expect(sharedWords(place({ shared: "main" }))).toBe("in the project's checkout itself");
  expect(sharedWords(place({}))).toBeUndefined();
  expect(workspaceTitle("run:r_0my3abcde_k2p9")).toBe("run r_0my3abcde_k2p9");
  expect(workspaceTitle("session:wabcd1234")).toBe("session wabcd1234");
});

test("rwsp_a_file_window_is_named_by_its_workspace_path_and_commit", () => {
  const now = { ws: "run:r_0my3abcde_k2p9", path: "pricing/coupon.go" };
  const then = { ...now, sha: "9c04e7b1" };
  expect(wfileRefOf(wfileWinId(now))).toEqual(now);
  expect(wfileRefOf(wfileWinId(then))).toEqual(then);
  expect(wfileWinId(now)).not.toBe(wfileWinId(then));
  expect(wfileRefOf("run:x")).toBeUndefined();
});

test("rwsp_sizes_and_times_in_a_few_characters", () => {
  expect(sizeWords(812)).toBe("812 B");
  expect(sizeWords(14 * 1024)).toBe("14 KB");
  expect(sizeWords(3.2 * 1024 * 1024)).toBe("3.2 MB");
  const now = Date.UTC(2026, 11, 6, 12);
  expect(agoWords(now - 20_000, now)).toBe("now");
  expect(agoWords(now - 4 * 60_000, now)).toBe("4 min");
  expect(agoWords(now - 2 * 3_600_000, now)).toBe("2 h");
  expect(agoWords(now - 86_400_000, now)).toBe("1 day");
  expect(agoWords(now - 40 * 86_400_000, now)).toBe("2026-10-27");
});
