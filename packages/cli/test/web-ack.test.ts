/**
 * A run whose state was changed outside kodel, accepted from the web UI (e2e UX item 17): the state as it reads
 * now is shown first, and only the second request, with the flow that look handed to that very device for that
 * very run, accepts it, as `kodel ack` does. A paired device is the person; the audit names it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DecidedVia, Decision, RunState } from "@kodel-ai/pipeline-core";
import { type AckSource, handEditApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import {
  COOKIE,
  createHandler,
  type WebApi,
  type WebRequest,
  type WebResponse,
} from "../src/web/handler";
import { at, sourceOf } from "./web-source";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-web-ack-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const HOST = "127.0.0.1:4317";

function request(method: string, path: string, cookie: string, body?: unknown): WebRequest {
  const url = new URL(path, `http://${HOST}`);
  return {
    method,
    path: url.pathname,
    query: url.searchParams,
    headers: {
      host: HOST,
      cookie: `${COOKIE}=${cookie}`,
      origin: `http://${HOST}`,
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ip: "10.0.0.1",
  };
}

const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

/** Runs as `kodel ack` reads them: their state, whether it is as kodel wrote it, and what accepting it wrote. */
function fakeRuns() {
  const accepted: { runId: string; note?: string; source?: DecidedVia }[] = [];
  const runs = new Map<
    string,
    { status: RunState["status"]; modified: boolean; note?: string; unreadable?: boolean }
  >([
    ["r_hand", { status: "running", modified: true }],
    ["r_ok", { status: "running", modified: false }],
    ["r_done", { status: "completed", modified: true }],
  ]);
  const host: AckSource = {
    open: async (runId) => {
      const run = runs.get(runId);
      if (!run) return undefined;
      return {
        state: async () => {
          if (run.unreadable) throw new Error("state.json: not JSON");
          return {
            status: run.status,
            active: [{ node: "impl", attempt: 2 }],
            note: run.note ?? "token sk-abcdefghijklmnop",
          } as unknown as RunState;
        },
        integrityStatus: async () => (run.modified ? "modified" : "ok"),
        acknowledge: async (note?: string, source?: DecidedVia): Promise<Decision> => {
          accepted.push({
            runId,
            ...(note === undefined ? {} : { note }),
            ...(source === undefined ? {} : { source }),
          });
          run.modified = false;
          return { ok: true } as Decision;
        },
      };
    },
  };
  return { host, accepted, runs };
}

async function setup(withAck = true) {
  const { host, accepted, runs } = fakeRuns();
  const api: WebApi = {
    source: "project",
    project: "p",
    sessions: async () => ({ sessions: [], proposals: 0 }),
    detail: async () => undefined,
    diff: async () => ({ kind: "missing" }),
    ...(withAck ? { handEdit: handEditApi(host) } : {}),
  };
  const devices = new DeviceStore(join(dir, "web"));
  const audit: string[] = [];
  const handler = createHandler({
    source: sourceOf([
      { api, redact: (text) => text.replace(/sk-[A-Za-z0-9]{10,}/g, "[REDACTED]") },
    ]),
    devices,
    assets: { html: "", js: "", css: "" },
    secureCookie: false,
    audit: (line) => audit.push(line),
  });
  const pair = async (name = "phone") => {
    const paired = await devices.redeemPairing((await devices.createPairing()).code, name);
    if (!paired) throw new Error("no pairing");
    return paired.credential;
  };
  const look = (cookie: string, runId: string) =>
    handler.handle(request("POST", at("p", `/runs/${runId}/ack/check`), cookie, {}));
  const ack = (cookie: string, runId: string, flow: unknown, note?: string) =>
    handler.handle(
      request("POST", at("p", `/runs/${runId}/ack`), cookie, {
        flow,
        ...(note === undefined ? {} : { note }),
      }),
    );
  return { handler, audit, accepted, runs, pair, look, ack };
}

describe("e2e_ux_17 a state changed outside kodel, accepted from the web UI", () => {
  test("e2e_ux_17_the_state_is_shown_then_accepted_by_the_device_that_looked_and_audited", async () => {
    const { handler, audit, accepted, pair, look, ack } = await setup();
    const cookie = await pair();
    expect(bodyOf(await handler.handle(request("GET", at("p", "/me"), cookie))).canAck).toBe(true);

    const shown = await look(cookie, "r_hand");
    expect(shown.status).toBe(200);
    const { flow, look: what } = bodyOf(shown) as {
      flow: number;
      look: { status: string; at: string[]; state: string; message: string };
    };
    expect(what.status).toBe("running");
    expect(what.at).toEqual(["impl#2"]);
    expect(what.message).toContain("changed outside kodel");
    // What is shown goes through the project's redaction.
    expect(what.state).toContain("[REDACTED]");
    expect(what.state).not.toContain("sk-abcdefghijklmnop");
    // The look writes nothing.
    expect(accepted).toEqual([]);

    // Another device does not take this flow, and it is gone after.
    const other = await pair("laptop");
    expect((await ack(other, "r_hand", flow)).status).toBe(409);
    const flow2 = bodyOf(await look(cookie, "r_hand")).flow;
    expect((await ack(cookie, "r_ok", flow2)).status).toBe(409);
    const flow3 = bodyOf(await look(cookie, "r_hand")).flow;
    const done = await ack(cookie, "r_hand", flow3, "fixed the step by hand");
    expect(done.status).toBe(200);
    expect(accepted).toEqual([{ runId: "r_hand", note: "fixed the step by hand" }]);
    expect(audit.some((l) => l.includes("ack r_hand") && l.includes("written"))).toBe(true);
    const again = await ack(cookie, "r_hand", flow3);
    expect(bodyOf(again).code).toBe("not_checked");
  });

  test("review_ack_a_state_changed_again_after_the_look_is_not_accepted", async () => {
    const { pair, look, ack, accepted, runs, audit } = await setup();
    const cookie = await pair();
    const { flow } = bodyOf(await look(cookie, "r_hand")) as { flow: number };
    // Between the look and the tap, the state is written once more outside kodel: the person never saw this one.
    const run = runs.get("r_hand");
    if (!run) throw new Error("no run");
    run.note = "the agent wrote this after the look";
    const refused = await ack(cookie, "r_hand", flow);
    expect(refused.status).toBe(409);
    expect(bodyOf(refused).code).toBe("state_changed");
    expect(accepted).toEqual([]);
    expect(audit.some((l) => l.includes("ack r_hand") && l.includes("refused"))).toBe(true);
    // Looked at again, the state that is shown now is the one accepted.
    const again = bodyOf(await look(cookie, "r_hand")) as { flow: number; look: { state: string } };
    expect(again.look.state).toContain("after the look");
    expect((await ack(cookie, "r_hand", again.flow)).status).toBe(200);
    expect(accepted).toEqual([{ runId: "r_hand" }]);
  });

  test("review_ack_a_state_that_no_longer_reads_after_the_look_is_not_accepted", async () => {
    const { pair, look, ack, accepted, runs, audit } = await setup();
    const cookie = await pair();
    const { flow } = bodyOf(await look(cookie, "r_hand")) as { flow: number };
    const run = runs.get("r_hand");
    if (!run) throw new Error("no run");
    run.unreadable = true;
    const refused = await ack(cookie, "r_hand", flow);
    expect(refused.status).toBe(409);
    expect(bodyOf(refused).code).toBe("state_changed");
    expect(accepted).toEqual([]);
    expect(audit.some((l) => l.includes("ack r_hand") && l.includes("refused"))).toBe(true);
  });

  test("e2e_ux_17_a_run_as_kodel_wrote_it_a_finished_one_and_a_read_only_server_are_refused", async () => {
    const { pair, look, accepted } = await setup();
    const cookie = await pair();
    expect(bodyOf(await look(cookie, "r_ok")).code).toBe("not_modified");
    const finished = await look(cookie, "r_done");
    expect(bodyOf(finished).code).toBe("run_finished");
    expect(String(bodyOf(finished).message)).toContain("kodel seal r_done");
    expect((await look(cookie, "r_none")).status).toBe(404);
    expect(accepted).toEqual([]);

    const ro = await setup(false);
    const c = await ro.pair();
    expect(bodyOf(await ro.handler.handle(request("GET", at("p", "/me"), c))).canAck).toBe(false);
    for (const answer of [await ro.look(c, "r_hand"), await ro.ack(c, "r_hand", 1)]) {
      expect(answer.status).toBe(403);
      expect(bodyOf(answer).code).toBe("read_only");
    }
  });
});
