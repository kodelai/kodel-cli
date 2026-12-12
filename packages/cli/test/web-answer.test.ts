/**
 * The person answers a question a step asks from a page or the desktop app (TASK-F8Y4): the run's view carries the
 * question, `answers/check` then `answers` write it as `kodel answer` does, and the routes stay a device's, apart
 * from `ask` (a person's question to the agent).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPipelineHost, type LocalRun } from "@kodel-ai/local";
import type { JournalRecord, RunState } from "@kodel-ai/pipeline-core";
import {
  answerOf,
  answerShown,
  emptyForm,
  go,
  next,
  OTHER,
  pick,
  questionOfRun,
  questionTitle,
  writeOther,
} from "@kodel-ai/ui/question-model";
import { createDecisionTools } from "../src/tui/decide";
import { openQuestionsOf } from "../src/tui/load";
import type { OpenQuestion, Session } from "../src/tui/session";
import { createAnswerTools } from "../src/web/answer";
import { projectApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { COOKIE, createHandler, type WebRequest, type WebResponse } from "../src/web/handler";
import { at, sourceOf } from "./web-source";

const HOST = "127.0.0.1:4317";
const ASSETS = { html: "<html></html>", js: "app()", css: "body{}" };

const PIPELINE = [
  "name: asks",
  "nodes:",
  "  - { slug: impl, kind: agent, prompt: do it }",
  "  - { slug: gate, kind: human, prompt: fine? }",
  "edges:",
  "  - { from: impl, to: gate }",
  "  - { from: gate, to: impl, when: rejected }",
  "",
].join("\n");

const QUESTIONS = [
  {
    id: "Q-1",
    question: "Journal or state?",
    context: "Where the findings are kept.",
    options: [
      { id: "A", label: "Journal", leads_to: "no new format" },
      { id: "B", label: "State" },
    ],
    recommendation: "A",
  },
  {
    id: "Q-2",
    question: "One round or two?",
    options: [
      { id: "A", label: "One" },
      { id: "B", label: "Two" },
    ],
    recommendation: "B",
  },
];

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-web-answer-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  git("commit", "-q", "--allow-empty", "-m", "initial");
  await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
  await writeFile(join(dir, ".kodel", "pipelines", "asks.yaml"), PIPELINE);
  await writeFile(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function request(
  method: string,
  path: string,
  options: { cookie?: string; bearer?: string; body?: unknown; local?: boolean } = {},
): WebRequest {
  const url = new URL(path, `http://${HOST}`);
  const headers: WebRequest["headers"] = { host: HOST };
  if (options.cookie !== undefined) headers.cookie = `${COOKIE}=${options.cookie}`;
  if (options.bearer !== undefined) headers.authorization = `Bearer ${options.bearer}`;
  if (method !== "GET") {
    if (options.local !== true && options.bearer === undefined) headers.origin = `http://${HOST}`;
    headers["content-type"] = "application/json";
  }
  return {
    method,
    path: url.pathname,
    query: url.searchParams,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    ip: options.local === true ? "" : "10.0.0.1",
    ...(options.local === true ? { local: true as const } : {}),
  };
}

const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

async function asking() {
  const h = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
  const run = (await h.start({ pipeline: "asks", task: "t", restart: false })).run as LocalRun;
  const asked = await run.ask({ message: "Two ways to keep it.", questions: QUESTIONS });
  if (!asked.ok) throw asked.error;
  const api = { ...projectApi(h, dir, createDecisionTools(h)), ...createAnswerTools(h) };
  const devices = new DeviceStore(join(dir, "web-devices"));
  const audit: string[] = [];
  const web = createHandler({
    source: sourceOf([{ api, id: "p" }]),
    devices,
    assets: ASSETS,
    secureCookie: false,
    audit: (line) => audit.push(line),
  });
  const pair = async (name = "phone") => {
    const { code } = await devices.createPairing();
    const answer = await web.handle(request("POST", "/v1/pair", { body: { code, name } }));
    const found = new RegExp(`${COOKIE}=([^;]*)`).exec(answer.headers["set-cookie"] ?? "");
    if (!found?.[1]) throw new Error("not paired");
    return found[1];
  };
  return { run, web, pair, audit };
}

const answered = async (run: LocalRun) =>
  (await run.journal()).find((r) => r.event === "question_answered");

describe("TASK-F8Y4 answering from a page", () => {
  test("f8y4_the_run_view_carries_the_question_and_its_texts", async () => {
    const { run, web, pair } = await asking();
    const cookie = await pair();
    const runs = bodyOf(await web.handle(request("GET", at("p", "/runs"), { cookie })));
    const session = (runs.sessions as Session[]).find((s) => s.id === run.runId);
    expect(session).toMatchObject({ status: "waiting", need: "answer" });
    expect(session?.decisions?.[0]).toMatchObject({
      kind: "question",
      node: "impl",
      attempt: 1,
      question: "q-1-1-1",
    });
    expect(session?.questions).toEqual([
      {
        id: "q-1-1-1",
        node: "impl",
        attempt: 1,
        from: "agent",
        message: "Two ways to keep it.",
        questions: [
          {
            id: "Q-1",
            question: "Journal or state?",
            context: "Where the findings are kept.",
            options: [
              { id: "A", label: "Journal", leadsTo: "no new format" },
              { id: "B", label: "State" },
            ],
            recommendation: "A",
          },
          {
            id: "Q-2",
            question: "One round or two?",
            options: [
              { id: "A", label: "One" },
              { id: "B", label: "Two" },
            ],
            recommendation: "B",
          },
        ],
      },
    ]);
  });

  test("f8y4_a_person_answers_in_two_calls_and_the_step_goes_on", async () => {
    const { run, web, pair, audit } = await asking();
    const cookie = await pair();
    const checked = bodyOf(
      await web.handle(
        request("POST", at("p", `/runs/${run.runId}/answers/check`), {
          cookie,
          body: {
            question: "q-1-1-1",
            reply: "go on",
            answers: [
              { question: "Q-1", option: "B" },
              { question: "Q-2", other: "two, in order" },
            ],
          },
        }),
      ),
    );
    expect(checked.result).toEqual({
      ok: true,
      node: "impl",
      answers: [
        { question: "Q-1", option: "B", by: "person" },
        { question: "Q-2", other: "two, in order", by: "person" },
      ],
    });
    // Nothing is written by the check.
    expect(await answered(run)).toBeUndefined();
    const sent = bodyOf(
      await web.handle(
        request("POST", at("p", `/runs/${run.runId}/answers`), {
          cookie,
          body: { flow: checked.flow },
        }),
      ),
    );
    expect(sent.outcome).toMatchObject({ ok: true });
    expect(await answered(run)).toMatchObject({
      node: "impl",
      question: "q-1-1-1",
      reply: "go on",
      answers: [
        { question: "Q-1", option: "B", by: "person" },
        { question: "Q-2", other: "two, in order", by: "person" },
      ],
    });
    // A person's answer from a page: no agent's mark, and no mark of the local socket.
    expect((await answered(run))?.decided_by).toBeUndefined();
    expect((await answered(run))?.decided_via).toBeUndefined();
    const state = await run.state();
    expect(state.active.find((v) => v.node === "impl")?.phase).toBe("agent");
    expect(audit.some((l) => l.includes(`answered q-1-1-1 of ${run.runId}`))).toBe(true);
    // The same check is not used twice, and the run waits for no answer any more.
    const again = await web.handle(
      request("POST", at("p", `/runs/${run.runId}/answers`), {
        cookie,
        body: { flow: checked.flow },
      }),
    );
    expect(again.status).toBe(409);
    const late = bodyOf(
      await web.handle(
        request("POST", at("p", `/runs/${run.runId}/answers/check`), {
          cookie,
          body: { question: "q-1-1-1", answers: [] },
        }),
      ),
    );
    expect(late.result).toMatchObject({ ok: false });
  });

  test("f8y4_the_local_socket_marks_the_answer", async () => {
    const { run, web } = await asking();
    const checked = bodyOf(
      await web.handle(
        request("POST", at("p", `/runs/${run.runId}/answers/check`), {
          local: true,
          body: { question: "q-1-1-1", answers: [] },
        }),
      ),
    );
    expect(checked.result).toMatchObject({ ok: true });
    await web.handle(
      request("POST", at("p", `/runs/${run.runId}/answers`), {
        local: true,
        body: { flow: checked.flow },
      }),
    );
    expect(await answered(run)).toMatchObject({ decided_via: "local" });
  });

  test("f8y4_a_wrong_or_closed_answer_is_refused_and_nothing_is_written", async () => {
    const { run, web, pair } = await asking();
    const cookie = await pair();
    const check = async (body: unknown) =>
      bodyOf(
        await web.handle(
          request("POST", at("p", `/runs/${run.runId}/answers/check`), { cookie, body }),
        ),
      );
    expect(
      (await check({ question: "q-1-1-1", answers: [{ question: "Q-1", option: "C" }] })).result,
    ).toMatchObject({ ok: false, message: expect.stringContaining("no option C") });
    expect(
      (await check({ question: "q-1-1-1", answers: [{ question: "Q-9", option: "A" }] })).result,
    ).toMatchObject({ ok: false });
    expect((await check({ question: "q-9-9-9", answers: [] })).result).toMatchObject({
      ok: false,
      message: expect.stringContaining("no longer open"),
    });
    expect((await check({ question: "q-1-1-1", node: "gate", answers: [] })).result).toMatchObject({
      ok: false,
    });
    expect(await answered(run)).toBeUndefined();
  });

  test("f8y4_a_check_is_the_devices_own", async () => {
    const { run, web, pair } = await asking();
    const mine = await pair("mine");
    const other = await pair("other");
    const checked = bodyOf(
      await web.handle(
        request("POST", at("p", `/runs/${run.runId}/answers/check`), {
          cookie: mine,
          body: { question: "q-1-1-1", answers: [] },
        }),
      ),
    );
    const stolen = await web.handle(
      request("POST", at("p", `/runs/${run.runId}/answers`), {
        cookie: other,
        body: { flow: checked.flow },
      }),
    );
    expect(stolen.status).toBe(409);
    expect(await answered(run)).toBeUndefined();
  });

  test("f8y4_an_mcp_token_opens_the_answer_routes_no_more_than_the_decision_routes", async () => {
    const { run, web } = await asking();
    const token = "kodel_abc_def";
    for (const path of ["answers/check", "answers", "decisions/check", "decisions"]) {
      const answer = await web.handle(
        request("POST", at("p", `/runs/${run.runId}/${path}`), {
          bearer: token,
          body: { question: "q-1-1-1", answers: [], flow: 1 },
        }),
      );
      expect(answer.status).toBe(401);
      expect(bodyOf(answer).code).toBe("not_paired");
    }
    // No device at all is refused the same way.
    const bare = await web.handle(
      request("POST", at("p", `/runs/${run.runId}/answers/check`), {
        body: { question: "q-1-1-1", answers: [] },
      }),
    );
    expect(bare.status).toBe(401);
    expect(await answered(run)).toBeUndefined();
  });

  test("f8y4_answers_are_not_the_ask_route", async () => {
    const { run, web, pair } = await asking();
    const cookie = await pair();
    // `ask` is the person's question to the agent, off here: an answer sent there writes nothing.
    const asked = await web.handle(
      request("POST", at("p", `/runs/${run.runId}/ask`), {
        cookie,
        body: { question: "q-1-1-1", answers: [{ question: "Q-1", option: "B" }] },
      }),
    );
    expect(asked.status).toBe(403);
    // And a question to the agent is no answer.
    const wrong = await web.handle(
      request("POST", at("p", `/runs/${run.runId}/answers/check`), {
        cookie,
        body: { question: "why is it red?", refs: [] },
      }),
    );
    expect(wrong.status).toBe(400);
    expect(await answered(run)).toBeUndefined();
    expect((await run.state()).active.find((v) => v.node === "impl")?.phase).toBe("question");
  });
});

describe("TASK-F8Y4 the question in a run's view", () => {
  test("f8y4_the_engines_question_marks_accept_as_a_persons_choice", () => {
    const state = {
      active: [
        {
          node: "impl",
          attempt: 2,
          phase: "question",
          question: {
            id: "q-1-2-1",
            from: "engine",
            resume: "checks",
            check: 0,
            questions: [
              { id: "Q-1", options: ["accept", "round", "back"], recommendation: "round" },
            ],
          },
        },
      ],
    } as unknown as RunState;
    const journal = [
      {
        event: "question_opened",
        question: "q-1-2-1",
        check_id: "impl/review",
        questions: [
          {
            id: "Q-1",
            question: "The check impl/review still fails after round 2. What now?",
            options: [
              { id: "accept", label: "Accept as it is" },
              { id: "round", label: "One more round" },
              { id: "back", label: "Back to the step with a comment" },
            ],
            recommendation: "round",
          },
        ],
      },
    ] as unknown as JournalRecord[];
    const [q] = openQuestionsOf(state, journal);
    expect(q).toMatchObject({ from: "engine", check: "impl/review", node: "impl", attempt: 2 });
    expect(q?.questions[0]?.options).toEqual([
      { id: "accept", label: "Accept as it is", personOnly: true },
      { id: "round", label: "One more round" },
      { id: "back", label: "Back to the step with a comment" },
    ]);
  });
});

describe("TASK-F8Y4 the form of a question", () => {
  const Q: OpenQuestion = {
    id: "q-1-1-1",
    node: "impl",
    attempt: 1,
    from: "agent",
    message: "Two ways.",
    questions: [
      {
        id: "Q-1",
        question: "Journal or state?",
        options: [
          { id: "A", label: "Journal" },
          { id: "B", label: "State" },
        ],
        recommendation: "A",
      },
      {
        id: "Q-2",
        question: "One or two?",
        options: [
          { id: "A", label: "One" },
          { id: "B", label: "Two" },
        ],
        recommendation: "B",
      },
    ],
  };

  test("f8y4_the_recommendation_is_picked_and_sent_as_left", () => {
    const form = emptyForm(Q);
    expect(form.picked).toEqual({ "Q-1": "A", "Q-2": "B" });
    expect(answerOf(Q, form)).toEqual({
      node: "impl",
      question: "q-1-1-1",
      answers: [{ question: "Q-1" }, { question: "Q-2" }],
    });
  });

  test("f8y4_a_pick_own_words_and_a_reply_are_sent", () => {
    let form = pick(emptyForm(Q), "Q-2", "A");
    // "Other" with nothing written is no answer: the recommendation stands
    form = writeOther(form, "Q-1", "  ");
    form = { ...form, reply: "thanks" };
    expect(answerOf(Q, form)).toEqual({
      node: "impl",
      question: "q-1-1-1",
      reply: "thanks",
      answers: [{ question: "Q-1" }, { question: "Q-2", option: "A" }],
    });
    form = writeOther(form, "Q-1", "both, the journal first");
    expect(form.picked["Q-1"]).toBe(OTHER);
    expect(answerOf(Q, form).answers[0]).toEqual({
      question: "Q-1",
      other: "both, the journal first",
    });
    expect(answerShown(Q, form, "Q-1")).toEqual({ text: "both, the journal first", by: "you" });
    expect(answerShown(Q, emptyForm(Q), "Q-2")).toEqual({ text: "Two", by: "recommended" });
    // picking an option again drops the own words from what is sent
    expect(answerOf(Q, pick(form, "Q-1", "B")).answers[0]).toEqual({
      question: "Q-1",
      option: "B",
    });
  });

  test("f8y4_the_form_steps_through_the_questions_to_a_summary", () => {
    let form = emptyForm(Q);
    expect(form.at).toBe(0);
    form = next(Q, pick(form, "Q-1", "B"));
    expect(form.at).toBe(1);
    form = next(Q, form);
    // one past the last is the summary; never further
    expect(form.at).toBe(2);
    expect(next(Q, form).at).toBe(2);
    expect(go(Q, form, -3).at).toBe(0);
  });

  test("f8y4_the_pin_offers_the_question_the_engine_names_first", () => {
    const other: OpenQuestion = { ...Q, id: "q-2-1-1", node: "docs" };
    const s = {
      questions: [Q, other],
      decisions: [
        { kind: "gate", node: "gate", prompt: "", command: "" },
        { kind: "question", node: "docs", prompt: "", command: "" },
      ],
    } as unknown as Session;
    expect(questionOfRun(s)?.id).toBe("q-2-1-1");
    expect(questionOfRun(undefined)).toBeUndefined();
    expect(questionTitle(Q)).toBe("«impl» asks you");
    expect(questionTitle({ ...Q, from: "engine" })).toContain("still fails");
  });
});
