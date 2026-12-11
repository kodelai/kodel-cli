/** @jsxImportSource preact */
/**
 * The comments of a gate and the confirmation of its decision. The list shows every comment of the gate (the ones the
 * node recorded, among them the person's answers the agent recorded, and this page's drafts) with its place, the text
 * it quotes and what it says, each opening its file at its place. Send back and Approve on the gate's pin open the
 * confirmation: the comments, each with a × that takes it out, a field for a comment on the whole gate, an overall
 * comment and "Are you sure?". An Approve with comments says what becomes of them there (sent to the agent of the next step, or
 * deleted): the node refuses an approval that does not say (`GATE_COMMENTS_UNDECIDED`), so nothing chooses for the
 * person.
 */
import type { CommentsChoice } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { PLAIN_TEXT } from "./prompt";
import { type GateComment, isWholeGate, placeLabel, removalOf, shortQuote } from "./review-model";

/**
 * The gate's comments, each with its place, quote and text; a press on one opens its file at its place (a comment on
 * the whole gate opens nothing). With `onRemove`, each one that can be taken out has a × beside it.
 */
export function CommentList(props: {
  comments: GateComment[];
  onOpen: (c: GateComment) => void;
  /** The list's id, for a screen and a test that look for it. */
  id?: string;
  /** A mark at the top of a comment, beside its place. */
  mark?: (c: GateComment) => ComponentChildren;
  /** Takes a comment out; only those `removalOf` can take out get the ×. */
  onRemove?: (c: GateComment) => void;
  busy?: boolean;
}) {
  return (
    <div class="tf-gclist" {...(props.id === undefined ? {} : { id: props.id })}>
      {props.comments.map((c) => {
        const item = (
          <button
            type="button"
            key={c.key}
            class={`tf-gcomment${c.draft ? " draft" : ""}${isWholeGate(c) ? " whole" : ""}`}
            data-comment={c.key}
            data-at={placeLabel(c)}
            title={isWholeGate(c) ? undefined : `Show it in ${placeLabel(c)}`}
            onClick={() => {
              if (!isWholeGate(c)) props.onOpen(c);
            }}
          >
            <span class="tf-gc-top">
              <span class="tf-gc-at">{placeLabel(c)}</span>
              {c.draft ? <span class="tf-gc-draft">draft</span> : null}
              {props.mark?.(c)}
            </span>
            {c.quote ? <span class="tf-gc-quote">“{shortQuote(c.quote)}”</span> : null}
            <span class="tf-gc-text">{c.text}</span>
          </button>
        );
        const { onRemove } = props;
        if (onRemove === undefined || removalOf(c) === undefined) return item;
        return (
          <div class="tf-gcrow" key={c.key}>
            {item}
            <button
              type="button"
              class="tf-gc-x"
              data-remove={c.key}
              aria-label="Delete the comment"
              title="Delete the comment"
              disabled={props.busy}
              onClick={() => onRemove(c)}
            >
              ×
            </button>
          </div>
        );
      })}
    </div>
  );
}

/** The ids of a gate's confirmation: `tf-gate-…` alone (the gate pin), or ended by `suffix`. */
export const gateIds =
  (suffix: string | undefined) =>
  (base: string): string =>
    suffix === undefined ? base : `${base}-${suffix}`;

/** What the person confirms: a Send back, or an Approve. */
export type GateDecision = "reject" | "approve";

/**
 * The confirmation of a gate's decision, opened from its pin: every comment of the gate, an overall comment (the
 * reason of a Send back, which needs it when no file has a comment; a note with an Approve) and the question.
 */
export function GateDecisionPanel(props: {
  decision: GateDecision;
  comments: GateComment[];
  overall: string;
  onOverall: (text: string) => void;
  onOpen: (c: GateComment) => void;
  busy: boolean;
  /** Comments the node recorded that this page did not know of yet (the node said so when asked to approve). */
  unseen?: number;
  /** `comments`: what an Approve does with the gate's comments; absent for a Send back or an Approve with none. */
  onConfirm: (comments?: CommentsChoice) => void;
  onCancel: () => void;
  /** Takes a comment out of the gate: a draft at once, one the node recorded on the node. */
  onRemove?: (c: GateComment) => void;
  /** Adds a comment on the whole gate, as a draft that goes with the decision. */
  onAdd?: (text: string) => void;
  /** Ends every id of the panel, where several can be open on one page (the cards of a conversation). */
  idSuffix?: string;
}) {
  const { decision, comments } = props;
  const id = gateIds(props.idSuffix);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  const [adding, setAdding] = useState("");
  const add = () => {
    if (adding.trim() === "" || props.onAdd === undefined) return;
    props.onAdd(adding);
    setAdding("");
  };
  const back = decision === "reject";
  // A blank draft is not sent (`outgoingOf`): a Send back with only blank ones says nothing and needs the overall text.
  const needsText = back && comments.every((c) => c.text.trim() === "");
  const said = props.overall.trim() !== "";
  const unseen = props.unseen ?? 0;
  const withComments = comments.length > 0 || unseen > 0;
  return (
    <div class="tf-pin-confirm" id={id("tf-gate-confirm-panel")} data-decision={decision}>
      <div class="tf-pin-top">
        <b>{back ? "Send it back" : "Approve"}</b>
        <span class="ws-faint">
          {" "}
          ·{" "}
          {comments.length === 0
            ? "no comments"
            : `${comments.length} ${comments.length === 1 ? "comment" : "comments"}`}
        </span>
      </div>
      {unseen > 0 ? (
        <p class="tf-note">
          {unseen} {unseen === 1 ? "comment was" : "comments were"} recorded at the gate meanwhile.
        </p>
      ) : null}
      {comments.length > 0 ? (
        <CommentList
          comments={comments}
          onOpen={props.onOpen}
          id={id("tf-gate-confirm-comments")}
          {...(props.onRemove === undefined ? {} : { onRemove: props.onRemove })}
          busy={props.busy}
        />
      ) : null}
      {props.onAdd === undefined ? null : (
        <div class="tf-gc-add">
          <textarea
            class="tf-pin-text"
            id={id("tf-gate-add")}
            rows={1}
            value={adding}
            placeholder="A comment on the whole gate"
            aria-label="A comment on the whole gate"
            {...PLAIN_TEXT}
            onInput={(e) => setAdding((e.target as HTMLTextAreaElement).value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                add();
              }
            }}
          />
          <button
            type="button"
            class="ws-btn"
            id={id("tf-gate-add-btn")}
            disabled={props.busy || adding.trim() === ""}
            title={adding.trim() === "" ? "Write the comment first" : undefined}
            onClick={add}
          >
            Add comment
          </button>
        </div>
      )}
      <label class="tf-pin-label" for={id("tf-gate-overall")}>
        Overall comment{needsText ? "" : " (optional)"}
      </label>
      <textarea
        ref={field}
        class="tf-pin-text"
        id={id("tf-gate-overall")}
        rows={2}
        value={props.overall}
        placeholder={
          back
            ? needsText
              ? "What should change? Required: no file has a comment."
              : "What should change, besides the comments"
            : "A note with the approval"
        }
        aria-label="Overall comment"
        {...PLAIN_TEXT}
        onInput={(e) => props.onOverall((e.target as HTMLTextAreaElement).value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") props.onCancel();
        }}
      />
      <div class="tf-pin-acts">
        <span class="tf-pin-sure">Are you sure?</span>
        <button
          type="button"
          class="ws-btn"
          id={id("tf-gate-cancel")}
          disabled={props.busy}
          onClick={props.onCancel}
        >
          Cancel
        </button>
        {back ? (
          <button
            type="button"
            class="ws-btn primary"
            id={id("tf-gate-send-back")}
            disabled={props.busy || (needsText && !said)}
            title={needsText && !said ? "Say what should change" : undefined}
            onClick={() => props.onConfirm()}
          >
            Send back
          </button>
        ) : withComments ? (
          <>
            <button
              type="button"
              class="ws-btn"
              id={id("tf-gate-comments-drop")}
              disabled={props.busy}
              title="Approve, and the comments go to no one"
              onClick={() => props.onConfirm("drop")}
            >
              Approve and delete the comments
            </button>
            <button
              type="button"
              class="ws-btn primary"
              id={id("tf-gate-comments-carry")}
              disabled={props.busy}
              title="Approve, and the agent of the next step gets the comments"
              onClick={() => props.onConfirm("carry")}
            >
              Approve and send the comments to the agent
            </button>
          </>
        ) : (
          <button
            type="button"
            class="ws-btn primary"
            id={id("tf-gate-approve-confirm")}
            disabled={props.busy}
            onClick={() => props.onConfirm()}
          >
            Approve
          </button>
        )}
      </div>
    </div>
  );
}
