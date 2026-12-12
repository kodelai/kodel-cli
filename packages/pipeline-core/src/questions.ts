/**
 * Questions to the person (TASK-F8Y4): an agent asks at any step (`pipeline_ask`), and the engine asks when
 * a check judged in rounds failed its last round. The run waits until the person (or, when the project lets
 * it, a manager) answers; the answer goes back to the same step. Pure: shapes and their checks only.
 */
import { KodelError } from "./errors";

export const QUESTION_LIMITS = {
  message: 4_000,
  question: 1_000,
  context: 2_000,
  label: 200,
  leads_to: 1_000,
  reply: 4_000,
  other: 2_000,
  questions: 10,
  minOptions: 2,
  maxOptions: 5,
} as const;

/** The id of a question inside one ask: `Q-1` … `Q-10`. Never a free name: ids become record keys elsewhere. */
export const QUESTION_ID = /^Q-(10|[1-9])$/;
/** The id of an option: a letter or a short lowercase word. */
export const OPTION_ID = /^([A-E]|[a-z][a-z_]{0,15})$/;

export interface QuestionOption {
  id: string;
  label: string;
  /** What follows from choosing it. */
  leads_to?: string;
}

export interface Question {
  id: string;
  question: string;
  /** What part of the project the question is about and where it comes from, readable without the code. */
  context?: string;
  options: QuestionOption[];
  /** The option the asker would choose; taken when the person does not answer this question. */
  recommendation: string;
}

/** A question as the run's state keeps it: ids only, never its text (the text is in the journal). */
export interface QuestionShape {
  id: string;
  options: string[];
  recommendation: string;
}

export const shapeOf = (q: Question): QuestionShape => ({
  id: q.id,
  options: q.options.map((o) => o.id),
  recommendation: q.recommendation,
});

/**
 * The answer to one question: one of its options, or the person's own words instead (`other`, as "Other" in Claude
 * Code). Exactly one of the two.
 */
export interface QuestionAnswer {
  question: string;
  option?: string;
  /** The person's own answer, in place of every option. */
  other?: string;
  /** `default`: the person left this question unanswered and the recommendation was taken. */
  by: "person" | "agent" | "default";
}

/** Who opened a question: the agent of the step, or the engine when a check's rounds ran out. */
export type QuestionFrom = "agent" | "engine";

/** The options of the engine's question when a check judged in rounds failed its last round (D-11). */
export const ENGINE_OPTIONS = {
  /** The check counts as passed; its findings go on to the gate. A person's choice only. */
  accept: "accept",
  /** One more round: the step goes back to its author with the findings. */
  round: "round",
  /** One more round, with the person's words for the author (the answer's `reply`). */
  back: "back",
} as const;

export const ENGINE_QUESTION_ID = "Q-1";

/** The question the engine asks when the rounds of a check ran out. */
export function engineQuestion(checkId: string, round: number): Question {
  return {
    id: ENGINE_QUESTION_ID,
    question: `The check ${checkId} still fails after round ${round}. What now?`,
    context:
      "The message above has the findings of the last round; the author's replies to them are in the step's history, and the gate after the step shows the ones the author rejected.",
    options: [
      {
        id: ENGINE_OPTIONS.accept,
        label: "Accept as it is",
        leads_to: "the check counts as passed and its findings go on to the gate",
      },
      {
        id: ENGINE_OPTIONS.round,
        label: "One more round",
        leads_to: "the author gets the findings again and the reviewer looks once more",
      },
      {
        id: ENGINE_OPTIONS.back,
        label: "Back to the step with your words",
        leads_to: "as one more round, with what you write below for the author",
      },
    ],
    recommendation: ENGINE_OPTIONS.round,
  };
}

const bad = (message: string) => new KodelError("INVALID_ASK", message);

const text = (
  value: unknown,
  field: string,
  max: number,
  required: boolean,
): string | undefined => {
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw bad(`${field} must be a non-empty text`);
  }
  if (value.length > max) throw bad(`${field} is longer than ${max} characters`);
  return value;
};

/** The questions of an ask as the engine keeps them, or a refusal (`INVALID_ASK`) that names the problem. */
export function validateQuestions(raw: unknown): Question[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw bad("questions must be a list");
  if (raw.length > QUESTION_LIMITS.questions) {
    throw bad(`at most ${QUESTION_LIMITS.questions} questions at once`);
  }
  const ids = new Set<string>();
  return raw.map((item, i) => {
    const at = `questions[${i}]`;
    if (typeof item !== "object" || item === null) throw bad(`${at} must be an object`);
    const q = item as Record<string, unknown>;
    if (typeof q.id !== "string" || !QUESTION_ID.test(q.id)) {
      throw bad(`${at}.id must be Q-1 … Q-10`);
    }
    if (ids.has(q.id)) throw bad(`${at}.id ${q.id} is used twice`);
    ids.add(q.id);
    const question = text(q.question, `${at}.question`, QUESTION_LIMITS.question, true) as string;
    const context = text(q.context, `${at}.context`, QUESTION_LIMITS.context, false);
    if (!Array.isArray(q.options)) throw bad(`${at}.options must be a list`);
    if (
      q.options.length < QUESTION_LIMITS.minOptions ||
      q.options.length > QUESTION_LIMITS.maxOptions
    ) {
      throw bad(
        `${at} needs ${QUESTION_LIMITS.minOptions} to ${QUESTION_LIMITS.maxOptions} options (an open question goes in the message)`,
      );
    }
    const optionIds = new Set<string>();
    const options = q.options.map((raw, j) => {
      const o = raw as Record<string, unknown>;
      const oat = `${at}.options[${j}]`;
      if (typeof o !== "object" || o === null) throw bad(`${oat} must be an object`);
      if (typeof o.id !== "string" || !OPTION_ID.test(o.id)) {
        throw bad(`${oat}.id must be a letter A-E or a short lowercase word`);
      }
      if (optionIds.has(o.id)) throw bad(`${oat}.id ${o.id} is used twice`);
      optionIds.add(o.id);
      const label = text(o.label, `${oat}.label`, QUESTION_LIMITS.label, true) as string;
      const leadsTo = text(o.leads_to, `${oat}.leads_to`, QUESTION_LIMITS.leads_to, false);
      return { id: o.id, label, ...(leadsTo === undefined ? {} : { leads_to: leadsTo }) };
    });
    if (typeof q.recommendation !== "string" || !optionIds.has(q.recommendation)) {
      throw bad(`${at}.recommendation must be the id of one of its options`);
    }
    return {
      id: q.id,
      question,
      ...(context === undefined ? {} : { context }),
      options,
      recommendation: q.recommendation,
    };
  });
}

/** The message of an ask, or a refusal. */
export function validateMessage(raw: unknown): string {
  return text(raw, "message", QUESTION_LIMITS.message, true) as string;
}

/**
 * The answers to a set of questions: every question gets one, the recommendation where the answer is missing
 * (`by: "default"`). An answer names an option or gives the person's own words (`other`), never both; an answer to an
 * unknown question or with an unknown option is refused, and so is `other` where it is not allowed (the engine's
 * question, whose options are all there is).
 */
export function completeAnswers(
  questions: readonly QuestionShape[],
  given: readonly { question: string; option?: string; other?: string }[],
  by: "person" | "agent",
  allowOther = true,
): QuestionAnswer[] {
  const known = new Map(questions.map((q) => [q.id, q]));
  const seen = new Map<string, { option?: string; other?: string }>();
  for (const answer of given) {
    const q = known.get(answer.question);
    if (q === undefined) {
      throw new KodelError("INVALID_ARGUMENTS", `there is no question ${answer.question}`);
    }
    if (seen.has(answer.question)) {
      throw new KodelError("INVALID_ARGUMENTS", `question ${answer.question} is answered twice`);
    }
    const other = answer.other?.trim() ? answer.other : undefined;
    if (answer.option !== undefined && other !== undefined) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `question ${q.id} is answered with an option or with your own words, not both`,
      );
    }
    if (answer.option !== undefined && !q.options.includes(answer.option)) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `question ${q.id} has no option ${answer.option} (it has ${q.options.join(", ")})`,
      );
    }
    if (other !== undefined && !allowOther) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `question ${q.id} takes one of its options (${q.options.join(", ")}); write your words in the reply`,
      );
    }
    if (other !== undefined && other.length > QUESTION_LIMITS.other) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `the answer to ${q.id} is longer than ${QUESTION_LIMITS.other} characters`,
      );
    }
    seen.set(answer.question, {
      ...(answer.option === undefined ? {} : { option: answer.option }),
      ...(other === undefined ? {} : { other }),
    });
  }
  return questions.map((q) => {
    const given = seen.get(q.id);
    if (given?.other !== undefined) return { question: q.id, other: given.other, by };
    return given?.option !== undefined
      ? { question: q.id, option: given.option, by }
      : { question: q.id, option: q.recommendation, by: "default" as const };
  });
}
