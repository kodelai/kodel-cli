/**
 * A person's answer to a question a step of a run asks (TASK-F8Y4), from a page: what `kodel answer` does, in two
 * calls. The check says what will be sent (the recommendation of every question left out) or why not; the write
 * looks at the run again and leaves the last word to the engine, which refuses a question closed meanwhile under
 * the run's lock.
 */

import type { AnswerCheck, DecisionOutcome, QuestionAnswerInput } from "@kodel-ai/node-client";
import {
  completeAnswers,
  type DecidedVia,
  type Decision,
  type RunState,
  type Visit,
} from "@kodel-ai/pipeline-core";
import { plain } from "../plain";

/** A run as an answer needs it. */
export interface AnswerRun {
  readonly runId: string;
  state(): Promise<RunState>;
  answerQuestion(input: {
    node: string;
    question: string;
    reply?: string;
    answers: { question: string; option?: string; other?: string }[];
    source?: DecidedVia;
  }): Promise<Decision>;
}

export interface AnswerSource {
  open(runId: string): Promise<AnswerRun | undefined>;
}

/** An answer as the page sends it; `source` is set by the node's local socket, never by the page. */
export interface AnswerRequest extends QuestionAnswerInput {
  source?: DecidedVia;
}

export interface AnswerTools {
  checkAnswer(runId: string, request: AnswerRequest): Promise<AnswerCheck>;
  answer(runId: string, request: AnswerRequest): Promise<DecisionOutcome>;
}

const reasonOf = (error: unknown) => plain(error instanceof Error ? error.message : String(error));

/** The step whose open question the answer names, or why there is none. */
function askingVisit(
  state: RunState,
  request: AnswerRequest,
): { visit: Visit & { question: NonNullable<Visit["question"]> } } | { refused: string } {
  const asking = state.active.filter(
    (v): v is Visit & { question: NonNullable<Visit["question"]> } =>
      v.phase === "question" && v.question !== undefined,
  );
  if (asking.length === 0) return { refused: "This run waits for no answer now." };
  const visit =
    request.node === undefined
      ? asking.find((v) => v.question.id === request.question)
      : asking.find((v) => v.node === request.node);
  if (visit === undefined) {
    return {
      refused:
        request.node === undefined
          ? "This question is no longer open; look again."
          : `Step «${plain(request.node)}» waits for no answer now.`,
    };
  }
  if (visit.question.id !== request.question) {
    return { refused: `This question of «${plain(visit.node)}» is no longer open; look again.` };
  }
  return { visit };
}

export function createAnswerTools(source: AnswerSource): AnswerTools {
  const look = async (
    runId: string,
    request: AnswerRequest,
  ): Promise<
    | { ok: true; run: AnswerRun; node: string; check: Extract<AnswerCheck, { ok: true }> }
    | { ok: false; message: string }
  > => {
    const run = await source.open(runId);
    if (!run) return { ok: false, message: `Run ${plain(runId)} is gone.` };
    const found = askingVisit(await run.state(), request);
    if ("refused" in found) return { ok: false, message: found.refused };
    const { visit } = found;
    // A page is a person: every answer it gives is the person's, `accept` of the engine's question included.
    const answers = completeAnswers(
      visit.question.questions,
      request.answers,
      "person",
      visit.question.from !== "engine",
    ).map((a) => ({
      question: a.question,
      ...(a.option === undefined ? {} : { option: a.option }),
      ...(a.other === undefined ? {} : { other: a.other }),
      by: a.by === "default" ? ("default" as const) : ("person" as const),
    }));
    return { ok: true, run, node: visit.node, check: { ok: true, node: visit.node, answers } };
  };

  const checkAnswer = async (runId: string, request: AnswerRequest): Promise<AnswerCheck> => {
    try {
      const looked = await look(runId, request);
      return looked.ok ? looked.check : { ok: false, message: looked.message };
    } catch (error) {
      return { ok: false, message: reasonOf(error) };
    }
  };

  const answer = async (runId: string, request: AnswerRequest): Promise<DecisionOutcome> => {
    try {
      // The question may have stood on the page for hours: the run is looked at again before the write.
      const looked = await look(runId, request);
      if (!looked.ok) return { ok: false, message: looked.message };
      const reply = request.reply?.trim() ? request.reply : undefined;
      const done = await looked.run.answerQuestion({
        node: looked.node,
        question: request.question,
        ...(reply === undefined ? {} : { reply }),
        answers: request.answers,
        ...(request.source === undefined ? {} : { source: request.source }),
      });
      if (!done.ok) {
        return { ok: false, message: `${done.error.code}: ${plain(done.error.message)}` };
      }
      return { ok: true, message: `Answer sent to «${plain(looked.node)}».` };
    } catch (error) {
      return { ok: false, message: `Not written: ${reasonOf(error)}` };
    }
  };

  return { checkAnswer, answer };
}
