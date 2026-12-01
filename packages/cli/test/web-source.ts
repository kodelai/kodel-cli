/**
 * A node's projects for the web tests (TASK-JEGN): each fake project as the node would serve it, from the
 * same fake APIs the tests built for the one project of `kodel web`.
 */
import { insideSessionOf, resolveBase } from "@kodel-ai/local";
import { redactText } from "@kodel-ai/pipeline-core";
import type { WebApi } from "../src/web/handler";
import {
  fixedSource,
  type NodeInboxEntry,
  type NodeProjectView,
  type NodeWebProject,
  type NodeWebSource,
} from "../src/web/node-web";

/**
 * Why a test that starts `kodel daemon run` as a child cannot run here, if it cannot: the node is a person's
 * command and refuses inside a kodel agent session (this repository's pipeline runs its checks in one), by
 * the process table, which no environment changes.
 */
export const daemonRunRefused: string | undefined =
  insideSessionOf(resolveBase(process.env)) === "inside"
    ? "this test runs inside a kodel agent session, where kodel daemon run is refused"
    : undefined;
if (daemonRunRefused !== undefined) {
  console.log(`skipped: the tests that start kodel daemon run: ${daemonRunRefused}`);
}

export interface FakeProject {
  api: WebApi;
  /** The id in the addresses; the API's project name when absent. */
  id?: string;
  redact?: (text: string) => string;
  inbox?: NodeInboxEntry[];
  mcp?: NodeWebProject["mcp"];
}

export function projectOf(p: FakeProject): NodeWebProject {
  return {
    id: p.id ?? p.api.project,
    api: p.api,
    redact: p.redact ?? ((text) => redactText(text)),
    inbox: async () => p.inbox ?? [],
    ...(p.mcp === undefined ? {} : { mcp: p.mcp }),
  };
}

/** The projects, in this order, all served; `views` lists more (an error, a missing one) when given. */
export function sourceOf(projects: FakeProject[], views?: () => NodeProjectView[]): NodeWebSource {
  return fixedSource(projects.map(projectOf), {}, views);
}

/** The address of a project's route. */
export const at = (project: string, rest: string) =>
  `/v1/projects/${encodeURIComponent(project)}${rest}`;
