/**
 * A seam, to be removed: `@kodel-ai/node-client` still calls the routes of a node that serves one project
 * (`/api/me`, `/api/sessions`, `/api/runs/…`, `/api/events`), and a `/v1` node (TASK-JEGN) serves them under a
 * project: `/v1/projects/{id}/…`, with one event stream for the whole node. Until the client speaks `/v1` itself,
 * the desktop gives it a `fetch` that moves each call to its `/v1` place. Every mapping is in `v1Path`; nothing
 * else in the app knows of it.
 *
 * The node's stream sends `event: runs` with `{ project, sessions, proposals }` for every project; the screens of
 * one project listen to `event: sessions` with `{ sessions, proposals }`. The stream is filtered to the project
 * and renamed on the way.
 */
import { EventParser, type Fetch } from "@kodel-ai/node-client";

const API = "/api/";

/** Where a call of the project-level client goes on a `/v1` node; undefined for a path that is not `/api/…`. */
export function v1Path(projectId: string, path: string): string | undefined {
  if (!path.startsWith(API)) return undefined;
  const rest = path.slice(API.length);
  if (rest === "events") return "/v1/events";
  const project = `/v1/projects/${encodeURIComponent(projectId)}`;
  if (rest === "sessions") return `${project}/runs`;
  return `${project}/${rest}`;
}

/** The node's stream, reduced to one project's `runs` events, each sent on as `sessions`. */
export function projectEvents(
  projectId: string,
  body: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const parser = new EventParser();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const forward = (text: string, out: TransformStreamDefaultController<Uint8Array>) => {
    for (const e of parser.push(text)) {
      if (e.event !== "runs") continue;
      let data: { project?: unknown; sessions?: unknown; proposals?: unknown };
      try {
        data = JSON.parse(e.data) as typeof data;
      } catch {
        continue;
      }
      if (data.project !== projectId) continue;
      const kept = JSON.stringify({
        sessions: data.sessions ?? [],
        proposals: data.proposals ?? 0,
      });
      const id = e.id === undefined ? "" : `id: ${e.id}\n`;
      out.enqueue(encoder.encode(`${id}event: sessions\ndata: ${kept}\n\n`));
    }
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, out) {
        forward(decoder.decode(chunk, { stream: true }), out);
      },
      flush(out) {
        forward(`${decoder.decode()}\n\n`, out);
      },
    }),
  );
}

/** The `fetch` of one project's client on a `/v1` node. A call outside `/api/` goes out as it came. */
export function projectFetch(projectId: string, inner: Fetch): Fetch {
  return async (input, init) => {
    const url = new URL(input);
    const path = v1Path(projectId, url.pathname);
    if (path === undefined) return inner(input, init);
    const moved = `${url.origin}${path}${url.search}`;
    const res = await inner(moved, init);
    const isStream = (res.headers.get("content-type") ?? "").startsWith("text/event-stream");
    if (path !== "/v1/events" || !res.ok || !isStream || res.body === null) return res;
    return new Response(projectEvents(projectId, res.body), {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  };
}
