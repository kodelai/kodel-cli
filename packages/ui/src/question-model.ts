/**
 * The form of a question a step asks the person (TASK-F8Y4), without the screen: what is picked, what is written and
 * what the node is sent. Pure, so the tests read it without a page.
 */
import type {
  DecisionRef,
  OpenQuestion,
  QuestionAnswerInput,
  Session,
} from "@kodel-ai/node-client";

export interface QuestionForm {
  /** The option picked for each question: the recommendation until the person picks one. */
  picked: Record<string, string>;
  /** The questions whose option the person picked: the others are sent without one and take the recommendation. */
  touched: Record<string, true>;
  comments: Record<string, string>;
  reply: string;
}

export const emptyForm = (q: OpenQuestion): QuestionForm => ({
  picked: Object.fromEntries(q.questions.map((item) => [item.id, item.recommendation])),
  touched: {},
  comments: {},
  reply: "",
});

export const pick = (form: QuestionForm, question: string, option: string): QuestionForm => ({
  ...form,
  picked: { ...form.picked, [question]: option },
  touched: { ...form.touched, [question]: true },
});

export const comment = (form: QuestionForm, question: string, text: string): QuestionForm => ({
  ...form,
  comments: { ...form.comments, [question]: text },
});

/**
 * What the node is sent: the option of every question the person picked one for (one left as it was takes the
 * recommendation, as Enter does at `kodel answer`), the comments written and the reply.
 */
export function answerOf(q: OpenQuestion, form: QuestionForm): QuestionAnswerInput {
  const reply = form.reply.trim();
  return {
    node: q.node,
    question: q.id,
    ...(reply === "" ? {} : { reply: form.reply }),
    answers: q.questions.map((item) => {
      const option = form.picked[item.id];
      const text = form.comments[item.id]?.trim() ?? "";
      return {
        question: item.id,
        ...(form.touched[item.id] === true && option !== undefined ? { option } : {}),
        ...(text === "" ? {} : { comment: form.comments[item.id] }),
      };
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

/** The label of a question's comment: for the engine's question it goes to the author of the step. */
export const commentLabel = (q: OpenQuestion): string =>
  q.from === "engine" ? "Comment for the author (optional)" : "Comment (optional)";
