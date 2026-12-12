/** @jsxImportSource preact */
/**
 * The PR/CI block of a gate: the pull request of the run (a link, draft or not, conflicts), every check of the commit
 * its `ci` step looked at (red first, the required ones marked), and a line when the commit being approved is not the
 * one the pull request is at. What it shows is `gateCodeOf` of the gate's detail.
 */
import type { GateCode } from "@kodel-ai/node-client";
import { gateCodeOf } from "./gate-code-model";

export function GateCodeBlock(props: { code: GateCode | undefined; head: string | undefined }) {
  const view = gateCodeOf(props.code, props.head);
  if (view === undefined) return null;
  return (
    <div class="tf-code" data-code="gate">
      <div class="tf-rh">Pull request and checks</div>
      {view.pr ? (
        <div class="tf-code-pr">
          {view.pr.url ? (
            <a href={view.pr.url} target="_blank" rel="noopener noreferrer">
              Pull request {view.pr.label}
            </a>
          ) : (
            <span>Pull request {view.pr.label}</span>
          )}
          {view.pr.draft ? <span class="tf-code-tag">draft</span> : null}
          {view.pr.conflicts ? <span class="tf-code-tag bad">conflicts</span> : null}
        </div>
      ) : null}
      {view.moved ? <p class="tf-code-moved">{view.moved}</p> : null}
      {view.summary ? <p class="ws-faint tf-small">{view.summary}</p> : null}
      {view.checks.length > 0 ? (
        <ul class="tf-code-checks">
          {view.checks.map((c) => (
            <li key={c.name} class={`tf-code-check ${c.state}`} data-check={c.name}>
              <span class="tf-code-dot" aria-hidden="true" />
              {c.url ? (
                <a href={c.url} target="_blank" rel="noopener noreferrer">
                  {c.name}
                </a>
              ) : (
                <span>{c.name}</span>
              )}
              <span class="ws-faint">{c.word}</span>
              {c.required ? <span class="tf-code-tag">required</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
