/**
 * The form of a question a step asks the person (TASK-F8Y4), without the screen: what is picked, what is written,
 * which question is shown and what the node is sent. Pure, so the tests read it without a page.
 */
import type {
  DecisionRef,
  OpenQuestion,
  QuestionAnswerInput,
  Session,
} from "@kodel-ai/node-client";

/** The pick of a question answered in the person's own words, in place of its options ("Other"). */
export const OTHER = "__other__";

export interface QuestionForm {
  /** The option picked for each question (or `OTHER`): the recommendation until the person picks one. */
  picked: Record<string, string>;
  /** The questions the person answered: the others are sent without an answer and take the recommendation. */
  touched: Record<string, true>;
  /** The person's own answer to a question, kept while they look at the options again. */
  others: Record<string, string>;
  reply: string;
  /** The question shown, by its index; one past the last is the summary with Send. */
  at: number;
}

export const emptyForm = (q: OpenQuestion): QuestionForm => ({
  picked: Object.fromEntries(q.questions.map((item) => [item.id, item.recommendation])),
  touched: {},
  others: {},
  reply: "",
  at: 0,
});

/** Whether a question may be answered in the person's own words: the engine's takes one of its options. */
export const takesOther = (q: OpenQuestion): boolean => q.from !== "engine";

/** Whether the form shows one question at a time with a summary at the end: when there is more than one. */
export const stepped = (q: OpenQuestion): boolean => q.questions.length > 1;

export const pick = (form: QuestionForm, question: string, option: string): QuestionForm => ({
  ...form,
  picked: { ...form.picked, [question]: option },
  touched: { ...form.touched, [question]: true },
});

/** The person's own answer to a question: picks "Other" and keeps the words. */
export const writeOther = (form: QuestionForm, question: string, text: string): QuestionForm => ({
  ...pick(form, question, OTHER),
  others: { ...form.others, [question]: text },
});

/** Show another question, or the summary (one past the last); kept inside the range. */
export const go = (q: OpenQuestion, form: QuestionForm, at: number): QuestionForm => ({
  ...form,
  at: Math.max(0, Math.min(at, q.questions.length)),
});

/** After a pick, the next question, or the summary after the last: as in Claude Code, a pick moves on. */
export const next = (q: OpenQuestion, form: QuestionForm): QuestionForm => go(q, form, form.at + 1);

/** What a question gets as the form stands: the option or the person's words, and who gave it. */
export function answerShown(
  q: OpenQuestion,
  form: QuestionForm,
  id: string,
): { text: string; by: "you" | "recommended" } {
  const item = q.questions.find((i) => i.id === id);
  const picked = form.picked[id];
  if (form.touched[id] === true && picked === OTHER) {
    const own = form.others[id]?.trim() ?? "";
    if (own !== "") return { text: own, by: "you" };
  }
  const touched = form.touched[id] === true && picked !== OTHER;
  const option = touched ? picked : item?.recommendation;
  const label = item?.options.find((o) => o.id === option)?.label ?? option ?? "";
  return { text: label, by: touched ? "you" : "recommended" };
}

/**
 * What the node is sent: for every question the person answered, its option or their own words (a question left as
 * it was, or "Other" with nothing written, takes the recommendation, as Enter does at `kodel answer`), and the reply.
 */
export function answerOf(q: OpenQuestion, form: QuestionForm): QuestionAnswerInput {
  const reply = form.reply.trim();
  return {
    node: q.node,
    question: q.id,
    ...(reply === "" ? {} : { reply: form.reply }),
    answers: q.questions.map((item) => {
      const picked = form.picked[item.id];
      if (form.touched[item.id] !== true || picked === undefined) return { question: item.id };
      if (picked === OTHER) {
        const own = form.others[item.id] ?? "";
        return own.trim() === "" ? { question: item.id } : { question: item.id, other: own };
      }
      return { question: item.id, option: picked };
    }),
  };
}

/**
 * The question a run's pin offers: the one of the first question among the run's decisions (the order the engine
 * names them), else the first the run asks.
 */
export function questionOfRun(s: Session | undefined): OpenQuestion | undefined {
  const all = s?.questions ?? [];
  const first = s?.decisions?.find((d: DecisionRef) => d.kind === "question");
  return (first === undefined ? undefined : all.find((q) => q.node === first.node)) ?? all[0];
}

/** The words of the pin's head: who asks, and where. */
export function questionTitle(q: OpenQuestion): string {
  return q.from === "engine"
    ? `The check of «${q.node}» still fails after its last round`
    : `«${q.node}» asks you`;
}

/** The label of the free answer: to the agent's message, or the words for the author at the engine's question. */
export const replyLabel = (q: OpenQuestion): string =>
  q.from === "engine"
    ? "Your words for the author (optional)"
    : q.questions.length === 0
      ? "Your answer"
      : "Anything else to say (optional)";
