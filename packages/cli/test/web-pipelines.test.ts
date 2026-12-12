/**
 * The pipelines in the window (pe1): read, checked by the engine's own validator, saved by the person, and the
 * agent's proposals accepted or dropped, through the node's API.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPipelineHost } from "@kodel-ai/local";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebApi, type WebResponse } from "../src/web/handler";
import { stripOf, webPipelines } from "../src/web/pipelines";
import { at, sourceOf } from "./web-source";

const HOST = "127.0.0.1:4317";

const pipeline = (name: string, prompt = "write it") =>
  [
    "version: 1",
    `name: ${name}`,
    "description: Write and look.",
    "nodes:",
    "  - slug: write",
    "    kind: agent",
    `    prompt: ${prompt}`,
    "  - slug: look",
    "    kind: human",
    "    prompt: Look at it.",
    "edges:",
    "  - { from: write, to: look }",
    "  - { from: look, to: write, when: rejected }",
    "",
  ].join("\n");

let dir: string;
let state: string;
let host: LocalPipelineHost;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "kodel-web-pe1-")));
  state = await realpath(await mkdtemp(join(tmpdir(), "kodel-web-pe1-state-")));
  await mkdir(join(dir, ".kodel"), { recursive: true });
  await writeFile(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
  host = new LocalPipelineHost({
    root: dir,
    heartbeatMs: 0,
    environment: { ...process.env, KODEL_STATE_DIR: state },
  });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(state, { recursive: true, force: true });
});

async function paired(api: WebApi) {
  const devices = new DeviceStore(join(dir, "web"));
  const audit: string[] = [];
  const web = createHandler({
    source: sourceOf([{ api }]),
    devices,
    assets: { html: "", js: "", css: "" },
    secureCookie: false,
    audit: (line) => audit.push(line),
  });
  const { code } = await devices.createPairing();
  const answer = await web.handle({
    method: "POST",
    path: "/v1/pair",
    query: new URLSearchParams(),
    headers: { host: HOST, origin: `http://${HOST}`, "content-type": "application/json" },
    body: JSON.stringify({ code, name: "laptop" }),
    ip: "127.0.0.1",
  });
  const cookie = (answer.headers["set-cookie"] ?? "").split(";")[0] ?? "";
  const call = (method: string, path: string, body?: unknown): Promise<WebResponse> =>
    web.handle({
      method,
      path: at(api.project, path),
      query: new URLSearchParams(),
      headers: {
        host: HOST,
        origin: `http://${HOST}`,
        cookie,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? "" : JSON.stringify(body),
      ip: "127.0.0.1",
    });
  return { call, audit };
}

const json = (r: WebResponse) => JSON.parse(String(r.body));

const withPipelines = async (): Promise<WebApi> => ({
  ...(await demoApi(Date.now())),
  pipelines: webPipelines(host),
});

describe("pe1 the pipelines through the node's API", () => {
  test("pe1_a_saved_pipeline_is_listed_and_read_with_its_steps_and_version", async () => {
    const { call, audit } = await paired(await withPipelines());
    expect(json(await call("GET", "/pipelines"))).toMatchObject({
      ok: true,
      place: { store: "home", chosen: false },
      pipelines: [],
    });
    const saved = json(await call("POST", "/pipelines", { yaml: pipeline("review") }));
    expect(saved).toMatchObject({ ok: true, saved: { name: "review", kind: "new" } });
    expect(audit.some((line) => line.includes("saved the pipeline review"))).toBe(true);
    const list = json(await call("GET", "/pipelines"));
    expect(list.pipelines).toMatchObject([
      { name: "review", steps: 2, gates: 1, forks: 0, strip: ["agent", "human"], going: 0 },
    ]);
    const one = json(await call("GET", "/pipelines/review")).pipeline;
    expect(one.spec.nodes.map((n: { slug: string }) => n.slug)).toEqual(["write", "look"]);
    expect(one.spec.nodes[1].emits).toEqual({ success: ["approved"], failure: ["rejected"] });
    expect(one.versions).toMatchObject([{ n: 1, by: "person" }]);
    expect(json(await call("GET", "/pipelines/review/versions/1")).yaml).toBe(pipeline("review"));
  });

  test("pe1_the_check_is_the_engines_own_with_the_line_of_each_problem", async () => {
    const { call } = await paired(await withPipelines());
    const bad = pipeline("review").replace("when: rejected", "when: rejcted");
    const check = json(await call("POST", "/pipelines/check", { yaml: bad })).check;
    expect(check.ok).toBe(false);
    const issue = check.issues.find((i: { message: string }) => i.message.includes("rejcted"));
    expect(issue?.line).toBe(13);
    await call("POST", "/pipelines", { yaml: pipeline("review") });
    const changed = json(
      await call("POST", "/pipelines/check", {
        yaml: pipeline("review", "write it well"),
        base: "review",
      }),
    ).check;
    expect(changed).toMatchObject({ ok: true, changes: [{ slug: "write", changes: ["work"] }] });
  });

  test("pe1_a_save_over_a_text_that_changed_is_refused_and_a_secret_is_never_written", async () => {
    const { call } = await paired(await withPipelines());
    await call("POST", "/pipelines", { yaml: pipeline("review") });
    const opened = json(await call("GET", "/pipelines/review")).pipeline;
    const ok = await call("POST", "/pipelines", {
      yaml: pipeline("review", "write it well"),
      base_hash: opened.hash,
    });
    expect(ok.status).toBe(200);
    const stale = await call("POST", "/pipelines", {
      yaml: pipeline("review", "mine"),
      base_hash: opened.hash,
    });
    expect(stale.status).toBe(409);
    expect(json(stale).code).toBe("conflict");
    const secret = await call("POST", "/pipelines", {
      yaml: pipeline("leaky", `use AKIA${"C".repeat(16)}`),
    });
    expect(secret.status).toBe(422);
    expect(
      json(await call("GET", "/pipelines")).pipelines.map((p: { name: string }) => p.name),
    ).toEqual(["review"]);
  });

  test("review_a_proposal_shown_redacted_is_not_accepted_through_the_node", async () => {
    const real = webPipelines(host);
    const accepted: string[] = [];
    const leaky = pipeline("leaky", `use AKIA${"C".repeat(16)}`);
    const api: WebApi = {
      ...(await demoApi(Date.now())),
      pipelines: {
        ...real,
        proposal: async (name) =>
          ({
            name,
            kind: "new",
            summary: "",
            yaml: leaky,
            hash: "h",
          }) as unknown as Awaited<ReturnType<typeof real.proposal>>,
        accept: async (name) => {
          accepted.push(name);
          return { ok: true };
        },
      },
    };
    const { call } = await paired(api);
    expect(json(await call("GET", "/proposals/leaky")).proposal.redacted).toBe(true);
    const refused = await call("POST", "/proposals/leaky/accept", { hash: "h" });
    expect(refused.status).toBe(409);
    expect(json(refused).code).toBe("redacted");
    expect(json(refused).message).toContain("kodel pipeline proposals apply leaky");
    expect(accepted).toEqual([]);
  });

  test("pe1_the_person_accepts_an_agents_proposal_from_the_window", async () => {
    const { call, audit } = await paired(await withPipelines());
    await host.proposePipeline({ yaml: pipeline("review"), summary: "a review pipeline" });
    const list = json(await call("GET", "/pipelines"));
    expect(list.proposals).toEqual([{ name: "review", kind: "new", summary: "a review pipeline" }]);
    const proposal = json(await call("GET", "/proposals/review")).proposal;
    expect(proposal).toMatchObject({ name: "review", kind: "new", yaml: pipeline("review") });
    expect((await call("POST", "/proposals/review/accept", { hash: "nope" })).status).toBe(409);
    expect((await call("POST", "/proposals/review/accept", { hash: proposal.hash })).status).toBe(
      200,
    );
    expect(audit.some((line) => line.includes("accepted the proposed pipeline review"))).toBe(true);
    const place = await host.pipelinePlace();
    expect(await readFile(join(place.dir, "review.yaml"), "utf8")).toBe(pipeline("review"));
    expect(json(await call("GET", "/pipelines/review")).pipeline.versions).toMatchObject([
      { n: 1, by: "agent", summary: "a review pipeline" },
    ]);
    expect((await call("POST", "/proposals/review/discard", {})).status).toBe(404);
  });

  test("pe1_a_server_without_pipelines_says_so", async () => {
    const { call } = await paired(await demoApi(Date.now()));
    expect((await call("GET", "/pipelines")).status).toBe(404);
    expect(json(await call("GET", "/me")).canPipelines).toBe(false);
  });

  test("pe1_the_strip_shows_the_heads_of_a_fork_side_by_side", async () => {
    const spec = (await host.savePipeline({
      yaml: [
        "name: fork",
        "nodes:",
        "  - { slug: a, kind: agent, prompt: a }",
        "  - { slug: b, kind: agent, prompt: b }",
        "  - { slug: c, kind: agent, prompt: c }",
        "  - { slug: d, kind: agent, prompt: d, join: all }",
        "edges:",
        "  - { from: a, to: b }",
        "  - { from: a, to: c }",
        "  - { from: b, to: d }",
        "  - { from: c, to: d }",
        "",
      ].join("\n"),
    })) as { ok: boolean };
    expect(spec.ok).toBe(true);
    const found = await host.pipelineFile("fork");
    expect(found && stripOf(found.spec)).toEqual(["agent", ["agent", "agent"], "agent"]);
  });
});
