/** @jsxImportSource preact */
/**
 * What an Approve asks when the gate has comments, recorded or drafted: send them on to the agent of the next step,
 * or delete them. The node refuses an approval that does not say (`GATE_COMMENTS_UNDECIDED`), so nothing chooses for
 * the person.
 */
import type { CommentsChoice } from "@kodel-ai/node-client";
import { commentsQuestion } from "./review-model";

export function CommentsChoicePanel(props: {
  /** The ids of the buttons start with it (`<prefix>-comments-carry`, `-drop`, `-cancel`). */
  prefix: string;
  count: number;
  busy: boolean;
  onChoose: (choice: CommentsChoice) => void;
  onCancel: () => void;
}) {
  return (
    <div class="tf-pin-comments" id={`${props.prefix}-comments`} data-count={props.count}>
      <div class="tf-pin-top">
        <b>{commentsQuestion(props.count)}</b>
      </div>
      <div class="tf-pin-acts">
        <button
          type="button"
          class="ws-btn"
          id={`${props.prefix}-comments-cancel`}
          disabled={props.busy}
          onClick={props.onCancel}
        >
          Cancel
        </button>
        <button
          type="button"
          class="ws-btn"
          id={`${props.prefix}-comments-drop`}
          disabled={props.busy}
          title="Approve, and the comments go to no one"
          onClick={() => props.onChoose("drop")}
        >
          Delete
        </button>
        <button
          type="button"
          class="ws-btn primary"
          id={`${props.prefix}-comments-carry`}
          disabled={props.busy}
          title="Approve, and the agent of the next step gets the comments"
          onClick={() => props.onChoose("carry")}
        >
          Send to the agent
        </button>
      </div>
    </div>
  );
}
