/** @jsxImportSource preact */
/**
 * A question a step of a run asks the person (TASK-F8Y4), pinned above the composer where a gate is decided. With
 * several questions it shows one at a time, as Claude Code does: a row of tabs to move between them (‹ › and the
 * arrow keys), each with its options (the recommendation picked and marked) and "Your own answer"; a pick moves on,
 * and the last tab sums up the answers, takes a reply in the person's words and sends. Send is there on every tab:
 * what is left takes its recommendation. The form is the person's confirmation: Send asks the node what it will write
 * (`answers/check`) and writes it (`answers`), the same answer as `kodel answer`.
 */
import { ApiError, type OpenQuestion, type QuestionItemView } from "@kodel-ai/node-client";
import { useState } from "preact/hooks";
import { useClient } from "./context";
import { Markdown } from "./md";
import { PLAIN_TEXT } from "./prompt";
import {
  answerOf,
  answerShown,
  emptyForm,
  go,
  next,
  OTHER,
  pick,
  type QuestionForm,
  questionTitle,
  replyLabel,
  stepped,
  takesOther,
  writeOther,
} from "./question-model";

/** Why the form is off: `me()` says this device may not decide. */
export const CANNOT_ANSWER = "This device may not answer questions of a run";

export function QuestionPin(props: {
  /** The run's project; absent: the project the page has open. */
  project?: string;
  runId: string;
  question: OpenQuestion;
  canDecide: boolean;
  notify: (text: string, ok: boolean) => void;
  onAnswered: () => void;
}) {
  const api = useClient();
  const q = props.question;
  const [form, setForm] = useState<QuestionForm>(() => emptyForm(q));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const off = !props.canDecide || busy;
  const many = stepped(q);
  const total = q.questions.length;
  const onSummary = !many || form.at >= total;
  // A message with no options is answered in words: an empty reply would tell the agent nothing.
  const empty = total === 0 && form.reply.trim() === "";
  const send = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const answer = answerOf(q, form);
      const { flow, result } = await api.checkAnswer(props.runId, answer, props.project);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      const outcome = await api.answer(props.runId, flow, props.project);
      props.notify(outcome.message, outcome.ok);
      if (outcome.ok) props.onAnswered();
      else setError(outcome.message);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const idOf = (what: string) => `tf-q-${what}`;
  // ← and → move between the questions, unless the person is typing.
  const onKey = (e: KeyboardEvent) => {
    if (!many) return;
    const target = e.target as HTMLElement | null;
    if (target?.tagName === "TEXTAREA" || target?.tagName === "INPUT") {
      if ((target as HTMLInputElement).type !== "radio") return;
    }
    if (e.key === "ArrowRight") {
      e.preventDefault();
      setForm((f) => go(q, f, f.at + 1));
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      setForm((f) => go(q, f, f.at - 1));
    }
  };
  const shown = many ? q.questions[form.at] : q.questions[0];
  return (
    <section
      class="tf-pin tf-question"
      id="tf-pin-question"
      aria-label="The question to answer"
      data-question={q.id}
      onKeyDown={onKey}
      tabIndex={-1}
    >
      <div class="tf-pin-top">
        <span class="tf-st waiting">?</span>
        <b>{questionTitle(q)}</b>
      </div>
      {q.message ? (
        <div class="tf-q-message">
          <Markdown text={q.message} />
        </div>
      ) : null}
      {many ? (
        <QuestionTabs q={q} form={form} off={busy} onGo={(at) => setForm((f) => go(q, f, at))} />
      ) : null}
      {shown !== undefined && (!many || form.at < total) ? (
        <QuestionItem
          q={q}
          item={shown}
          form={form}
          off={off}
          idOf={idOf}
          onPick={(option) =>
            setForm((f) => (many ? next(q, pick(f, shown.id, option)) : pick(f, shown.id, option)))
          }
          onOther={(text) => setForm((f) => writeOther(f, shown.id, text))}
        />
      ) : null}
      {many && onSummary ? (
        <ol class="tf-q-summary" id="tf-q-summary">
          {q.questions.map((item, i) => {
            const a = answerShown(q, form, item.id);
            return (
              <li key={item.id}>
                <button
                  type="button"
                  class="tf-q-sumrow"
                  disabled={busy}
                  onClick={() => setForm((f) => go(q, f, i))}
                  title="Change this answer"
                >
                  <span class="tf-q-sumq">{item.question}</span>
                  <span class={`tf-q-suma ${a.by}`}>
                    {a.text}
                    {a.by === "recommended" ? <span class="tf-q-rec">Recommended</span> : null}
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      ) : null}
      {onSummary ? (
        <>
          <label class="tf-pin-label" for={idOf("reply")}>
            {replyLabel(q)}
          </label>
          <textarea
            {...PLAIN_TEXT}
            id={idOf("reply")}
            class="tf-pin-text"
            rows={2}
            disabled={off}
            value={form.reply}
            onInput={(e) => {
              const reply = (e.target as HTMLTextAreaElement).value;
              setForm((f) => ({ ...f, reply }));
            }}
          />
        </>
      ) : null}
      {error ? (
        <div class="tf-q-error" id="tf-q-error" role="alert">
          {error}
        </div>
      ) : null}
      <div class="tf-pin-acts">
        {props.canDecide ? null : <span class="tf-note">{CANNOT_ANSWER}.</span>}
        {many && !onSummary ? (
          <>
            <span class="tf-note">Questions left unanswered take the recommendation.</span>
            <button
              type="button"
              class="ws-btn"
              id="tf-q-next"
              disabled={busy}
              onClick={() => setForm((f) => next(q, f))}
            >
              {form.at === total - 1 ? "Review" : "Next ›"}
            </button>
          </>
        ) : null}
        <button
          type="button"
          class={`ws-btn ${onSummary ? "primary" : ""}`}
          id="tf-q-send"
          disabled={off || empty}
          title={
            !props.canDecide
              ? CANNOT_ANSWER
              : empty
                ? "Write your answer first"
                : "Send the answer; the step goes on from it"
          }
          onClick={() => void send()}
        >
          {onSummary ? "Send answer" : "Send now"}
        </button>
      </div>
    </section>
  );
}

/** The row of tabs over the questions: ‹, one tab per question (marked once answered), the summary, ›. */
function QuestionTabs(props: {
  q: OpenQuestion;
  form: QuestionForm;
  off: boolean;
  onGo: (at: number) => void;
}) {
  const { q, form } = props;
  const total = q.questions.length;
  return (
    <div class="tf-q-tabs" role="tablist" aria-label="Questions">
      <button
        type="button"
        class="tf-q-arrow"
        aria-label="Previous question"
        disabled={props.off || form.at === 0}
        onClick={() => props.onGo(form.at - 1)}
      >
        ‹
      </button>
      {q.questions.map((item, i) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          aria-selected={form.at === i}
          class={`tf-q-tab${form.at === i ? " on" : ""}${form.touched[item.id] === true ? " done" : ""}`}
          title={item.question}
          disabled={props.off}
          onClick={() => props.onGo(i)}
        >
          {i + 1}
        </button>
      ))}
      <button
        type="button"
        role="tab"
        aria-selected={form.at >= total}
        class={`tf-q-tab review${form.at >= total ? " on" : ""}`}
        disabled={props.off}
        onClick={() => props.onGo(total)}
      >
        Review
      </button>
      <button
        type="button"
        class="tf-q-arrow"
        aria-label="Next question"
        disabled={props.off || form.at >= total}
        onClick={() => props.onGo(form.at + 1)}
      >
        ›
      </button>
      <span class="tf-q-count">
        {form.at < total ? `${form.at + 1} of ${total}` : `${total} questions`}
      </span>
    </div>
  );
}

/** One question: its text, its options, and (where allowed) the person's own answer in place of them. */
function QuestionItem(props: {
  q: OpenQuestion;
  item: QuestionItemView;
  form: QuestionForm;
  off: boolean;
  idOf: (what: string) => string;
  onPick: (option: string) => void;
  onOther: (text: string) => void;
}) {
  const { q, item, form } = props;
  const own = form.picked[item.id] === OTHER;
  return (
    <fieldset key={item.id} class="tf-q-item" id={props.idOf(item.id)} disabled={props.off}>
      <legend class="tf-q-text">{item.question}</legend>
      {item.context ? <div class="tf-pin-why">{item.context}</div> : null}
      <div class="tf-q-options" role="radiogroup">
        {item.options.map((o) => {
          const on = form.picked[item.id] === o.id;
          return (
            <label key={o.id} class={`tf-q-option ${on ? "on" : ""}`}>
              <input
                type="radio"
                name={`tf-q-${q.id}-${item.id}`}
                value={o.id}
                checked={on}
                onClick={() => props.onPick(o.id)}
              />
              <span>
                <span class="tf-q-label">
                  {o.label}
                  {o.id === item.recommendation ? <span class="tf-q-rec">Recommended</span> : null}
                </span>
                {o.leadsTo ? <span class="tf-q-leads">{o.leadsTo}</span> : null}
              </span>
            </label>
          );
        })}
        {takesOther(q) ? (
          <label class={`tf-q-option other ${own ? "on" : ""}`}>
            <input
              type="radio"
              name={`tf-q-${q.id}-${item.id}`}
              value={OTHER}
              checked={own}
              onChange={() => props.onOther(form.others[item.id] ?? "")}
            />
            <span>
              <span class="tf-q-label">Your own answer</span>
              {own ? (
                <textarea
                  {...PLAIN_TEXT}
                  id={props.idOf(`${item.id}-other`)}
                  class="tf-pin-text"
                  rows={2}
                  aria-label={`Your own answer to: ${item.question}`}
                  placeholder="In place of the options above"
                  value={form.others[item.id] ?? ""}
                  ref={(el) => {
                    if (el && document.activeElement?.tagName !== "TEXTAREA") el.focus();
                  }}
                  onInput={(e) => props.onOther((e.target as HTMLTextAreaElement).value)}
                />
              ) : (
                <span class="tf-q-leads">In your words, in place of the options</span>
              )}
            </span>
          </label>
        ) : null}
      </div>
    </fieldset>
  );
}
