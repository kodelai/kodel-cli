/** @jsxImportSource preact */
/**
 * A question a step of a run asks the person (TASK-F8Y4), pinned above the composer where a gate is decided: the
 * message, each question with its options (the recommendation picked and marked), a comment per question, a reply in
 * the person's words, and Send. The form is the person's confirmation: Send asks the node what it will write
 * (`answers/check`) and writes it (`answers`), the same answer as `kodel answer`.
 */
import { ApiError, type OpenQuestion } from "@kodel-ai/node-client";
import { useState } from "preact/hooks";
import { useClient } from "./context";
import { Markdown } from "./md";
import { PLAIN_TEXT } from "./prompt";
import {
  answerOf,
  comment,
  commentLabel,
  emptyForm,
  pick,
  type QuestionForm,
  questionTitle,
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
  // A message with no options is answered in words: an empty reply would tell the agent nothing.
  const empty = q.questions.length === 0 && form.reply.trim() === "";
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
  return (
    <div class="tf-pin tf-question" id="tf-pin-question" data-question={q.id}>
      <div class="tf-pin-top">
        <span class="tf-st waiting">?</span>
        <b>{questionTitle(q)}</b>
      </div>
      {q.message ? (
        <div class="tf-q-message">
          <Markdown text={q.message} />
        </div>
      ) : null}
      <div class="tf-q-list">
        {q.questions.map((item) => (
          <fieldset key={item.id} class="tf-q-item" id={idOf(item.id)} disabled={off}>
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
                      onChange={() => setForm((f) => pick(f, item.id, o.id))}
                    />
                    <span>
                      <span class="tf-q-label">
                        {o.label}
                        {o.id === item.recommendation ? (
                          <span class="tf-q-rec">Recommended</span>
                        ) : null}
                      </span>
                      {o.leadsTo ? <span class="tf-q-leads">{o.leadsTo}</span> : null}
                    </span>
                  </label>
                );
              })}
            </div>
            <label class="tf-pin-label" for={idOf(`${item.id}-comment`)}>
              {commentLabel(q)}
            </label>
            <textarea
              {...PLAIN_TEXT}
              id={idOf(`${item.id}-comment`)}
              class="tf-pin-text"
              rows={1}
              value={form.comments[item.id] ?? ""}
              onInput={(e) => {
                const text = (e.target as HTMLTextAreaElement).value;
                setForm((f) => comment(f, item.id, text));
              }}
            />
          </fieldset>
        ))}
      </div>
      <label class="tf-pin-label" for={idOf("reply")}>
        {q.questions.length === 0 ? "Your answer" : "Anything else to say (optional)"}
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
      {error ? (
        <div class="tf-q-error" id="tf-q-error" role="alert">
          {error}
        </div>
      ) : null}
      <div class="tf-pin-acts">
        {props.canDecide ? null : <span class="tf-note">{CANNOT_ANSWER}.</span>}
        <button
          type="button"
          class="ws-btn primary"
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
          Send answer
        </button>
      </div>
    </div>
  );
}
