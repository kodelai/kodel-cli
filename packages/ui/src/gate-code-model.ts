/**
 * What the PR/CI block of a gate shows, worked out without drawing: the pull request, every check of its head with
 * its state and whether it is required (red first), and a line when the commit being approved is not the one the
 * pull request is at. Read from the gate's detail (`GateDetail.code`, `head`), which the node takes from the run's
 * journal; nothing here asks the code host.
 */
import type { CodeCheckView, GateCode } from "@kodel-ai/node-client";

export type CheckState = "failed" | "running" | "passed" | "skipped";

export interface CheckLineView {
  name: string;
  state: CheckState;
  /** The host's word for it: its conclusion, or its status while it runs. */
  word: string;
  required: boolean;
  url?: string;
}

export interface GateCodeView {
  pr?: { label: string; url?: string; draft: boolean; conflicts: boolean };
  /** One line about the checks: how many passed, failed, run; the `ci` step's label in words. */
  summary?: string;
  checks: CheckLineView[];
  /** Said when the commit being approved is not the commit the pull request is at. */
  moved?: string;
}

const short = (sha: string) => sha.slice(0, 7);

/**
 * An address the block may link to: http or https only. The journal it comes from is written by a step, and a
 * `javascript:` or `data:` address would run in the page.
 */
export function webUrlOf(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  try {
    const { protocol } = new URL(url);
    return protocol === "https:" || protocol === "http:" ? url : undefined;
  } catch {
    return undefined;
  }
}

export function checkStateOf(c: CodeCheckView): CheckState {
  if (c.status !== "completed") return "running";
  if (c.conclusion === "skipped" || c.conclusion === "neutral") return "skipped";
  if (c.conclusion === "success") return "passed";
  // `failure`, `cancelled`, `timed_out`, `action_required`, `stale`, and a conclusion the host did not give.
  return "failed";
}

const ORDER: Record<CheckState, number> = { failed: 0, running: 1, passed: 2, skipped: 3 };

const OUTCOME_WORDS: Record<string, string> = {
  all_passed: "every check passed",
  required_passed: "the required checks passed, others did not",
  no_ci: "no check ran",
  required_failed: "required checks failed",
  failed: "the checks could not be read",
};

export function gateCodeOf(
  code: GateCode | undefined,
  head: string | undefined,
): GateCodeView | undefined {
  if (code === undefined) return undefined;
  const checks = (code.ci?.checks ?? [])
    .map((c): CheckLineView => {
      const state = checkStateOf(c);
      const url = webUrlOf(c.url);
      return {
        name: c.name,
        state,
        word: c.status === "completed" ? (c.conclusion ?? "unknown") : c.status.replace("_", " "),
        required: c.required,
        ...(url === undefined ? {} : { url }),
      };
    })
    .sort(
      (a, b) =>
        ORDER[a.state] - ORDER[b.state] ||
        Number(b.required) - Number(a.required) ||
        a.name.localeCompare(b.name),
    );
  const count = (state: CheckState) => checks.filter((c) => c.state === state).length;
  let summary: string | undefined;
  if (code.ci) {
    const parts = [
      count("failed") > 0 ? `${count("failed")} failed` : undefined,
      count("running") > 0 ? `${count("running")} running` : undefined,
      count("passed") > 0 ? `${count("passed")} passed` : undefined,
      count("skipped") > 0 ? `${count("skipped")} skipped` : undefined,
    ].filter((p): p is string => p !== undefined);
    const said = OUTCOME_WORDS[code.ci.outcome] ?? code.ci.outcome;
    summary =
      `Checks of ${short(code.ci.head_sha)}: ${said}` +
      (parts.length > 0 ? ` (${parts.join(", ")})` : "") +
      (code.ci.reruns > 0
        ? `, after ${code.ci.reruns} rerun${code.ci.reruns === 1 ? "" : "s"}`
        : "");
  }
  const pushed = code.pushed ?? code.ci?.head_sha ?? code.pr?.head_sha;
  const moved =
    head !== undefined && pushed !== undefined && head !== pushed
      ? `You approve ${short(head)}, but the pull request is at ${short(pushed)}: the merge waits for an approval of the commit it is at.`
      : undefined;
  // A pull request whose address is not a web page is named without a link: its state still counts.
  const prUrl = webUrlOf(code.pr?.url);
  return {
    ...(code.pr
      ? {
          pr: {
            label: `#${code.pr.number}`,
            ...(prUrl === undefined ? {} : { url: prUrl }),
            draft: code.pr.draft === true,
            conflicts: code.pr.mergeable === false,
          },
        }
      : {}),
    ...(summary === undefined ? {} : { summary }),
    checks,
    ...(moved === undefined ? {} : { moved }),
  };
}
