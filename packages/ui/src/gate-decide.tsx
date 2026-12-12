/** @jsxImportSource preact */
/**
 * Deciding a gate from a page: the gate pin of a run's feed and the gate card of a manager's conversation do it the same
 * way, so they share this. Send back and Approve open a confirmation (`GateDecisionPanel`: every comment of the gate, an
 * overall comment, "Are you sure?"); the drafts are recorded at the gate only when the person confirms; an Approve with
 * comments says whether they go to the agent or are deleted, and nothing chooses that for the person
 * (`GATE_COMMENTS_UNDECIDED` asks again when the node knows of comments this page did not). Every call acts on the live
 * gate through the node, never on what a card was shown.
 */
import { ApiError, type CommentsChoice, type DecisionRef } from "@kodel-ai/node-client";
import { useState } from "preact/hooks";
import { useClient } from "./context";
import { type GateDecision, GateDecisionPanel, gateIds } from "./gate-comments";
import { readGateDraft, type SetGateDraft, useGateDraft, writeGateDraft } from "./gate-draft";
import {
  addComment,
  dropComment,
  type GateComment,
  markSent,
  outgoingOf,
  type ReviewDraft,
  reasonWith,
  removalOf,
  SendDraftedError,
  sendDrafted,
  wholeGateComment,
} from "./review-model";

type Notify = (text: string, ok: boolean) => void;

/** Why a gate's buttons are off: `me()` says this device may not decide. */
export const CANNOT_DECIDE = "This device may not decide gates";

/** What a confirmed decision did, for a screen that says so afterwards. */
export interface GateDone {
  decision: GateDecision;
  /** What became of the comments of an Approve that had some. */
  choice?: CommentsChoice;
  /** The gate's comments that went to the agent with it. */
  sent: number;
  /** When the node took it (milliseconds). */
  at: number;
}

export interface GateDecideInput {
  /** The run's project: the calls go to it, whichever project the page has open. */
  project: string;
  runId: string;
  /** The gate's slug and the attempt the person looks at. */
  slug: string;
  decision: DecisionRef;
  /** Where the gate's draft is kept (`reviewDraftKey`). */
  draftKey: string;
  /** Every comment of the gate: the ones the node recorded and this page's drafts. */
  comments: GateComment[];
  notify: Notify;
  /** After every write the node answered: `done` when it decided the gate. */
  onDecided: (done: GateDone | undefined) => void;
  /** After a comment the node recorded was taken out: the screen reads the gate's comments again. */
  onCommentsChanged?: () => void;
  /** `card:<ui.show event id>` when a manager's card decides: the node tells that manager. The gate pin has none. */
  via?: string;
  /**
   * The commit the person was shown (`GateDetail.head`): an approval names it, so a `merge` merges only what they saw,
   * and the node refuses it when the run moved on since.
   */
  head?: string;
  /**
   * Whether the gate's detail is read at the attempt decided (`decision.attempt`): only then is `head` what the person
   * was shown. An Approve waits for it, so a `merge` is never approved without the commit it stands on.
   */
  shown: boolean;
}

/** Why Approve is off while the gate's detail is still being read. */
export const NOT_SHOWN_YET = "The gate is still being read";

export interface GateDecideFlow {
  busy: boolean;
  /** The decision being confirmed, while its panel is open. */
  opening: GateDecision | undefined;
  open: (decision: GateDecision) => void;
  close: () => void;
  /** Comments the node recorded that this page did not know of when the person approved. */
  unseen: number;
  /** What the node warns of about a confirmed decision, asked before it is written: none, most of the time. */
  confirm: { decision: GateDecision; flow: number; questions: string[] } | undefined;
  /** Back from the questions to the panel. */
  back: () => void;
  /** The decision as the panel confirmed it. */
  decide: (decision: GateDecision, comments?: CommentsChoice) => Promise<void>;
  /** The decision again, past the node's questions. */
  anyway: () => void;
  draft: ReviewDraft;
  setDraft: SetGateDraft;
  /** Takes a comment out of the gate: a draft at once, one the node recorded on the node. */
  remove: (c: GateComment) => Promise<void>;
  /** A comment on the whole gate, kept as a draft until a decision sends it. */
  add: (text: string) => void;
}

export function useGateDecide(input: GateDecideInput): GateDecideFlow {
  const api = useClient();
  const { project, runId, draftKey, notify } = input;
  const [draft, setDraft] = useGateDraft(draftKey);
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState<GateDecision | undefined>();
  const [unseen, setUnseen] = useState(0);
  const [confirm, setConfirm] = useState<GateDecideFlow["confirm"]>();
  const [choice, setChoice] = useState<CommentsChoice | undefined>();
  // The attempt the person looks at: a decision that names none is not guessed (an older attempt's comments).
  const attempt = input.decision.attempt;
  const close = () => {
    setOpening(undefined);
    setUnseen(0);
    setConfirm(undefined);
  };
  const finish = async (decision: GateDecision, flow: number, comments?: CommentsChoice) => {
    const head = decision === "approve" ? input.head : undefined;
    const outcome = await api.decide(runId, flow, project, input.via, head);
    notify(outcome.message, outcome.ok);
    if (outcome.ok) {
      writeGateDraft(draftKey, undefined);
      close();
    } else setConfirm(undefined);
    const carried = decision === "reject" || comments === "carry";
    input.onDecided(
      outcome.ok
        ? {
            decision,
            ...(comments === undefined ? {} : { choice: comments }),
            sent: carried ? input.comments.length + unseen : 0,
            at: Date.now(),
          }
        : undefined,
    );
  };
  /**
   * The confirmed decision. A Send back records the drafts first; an Approve records them only when they go to the
   * agent (`carry`), and deletes them with the recorded ones (`drop`).
   */
  const decide = async (decision: GateDecision, comments?: CommentsChoice) => {
    if (attempt === undefined) {
      notify("The gate's attempt is not known yet: try again once it shows", false);
      return;
    }
    if (decision === "approve" && !input.shown) {
      notify(`${NOT_SHOWN_YET}: approve it once it shows`, false);
      return;
    }
    setBusy(true);
    try {
      const now = readGateDraft(draftKey);
      let reason = outgoingOf(now).reason;
      if (decision === "reject" || comments === "carry") {
        const out = await sendDrafted(
          { addComment: (id, node, at, c) => api.addComment(id, node, at, c, project) },
          runId,
          input.slug,
          attempt,
          now,
        );
        if (out.sent.length > 0) {
          writeGateDraft(draftKey, markSent(readGateDraft(draftKey), out.sent));
        }
        // A gate that records no comments refuses them: they go in the decision's reason instead.
        reason = reasonWith(out.reason, out.folded);
      }
      const { flow, result } = await api.check(
        runId,
        input.decision,
        decision,
        reason,
        comments,
        project,
        input.via,
        decision === "approve" ? input.head : undefined,
      );
      if (!result.ok) {
        if (result.code === "GATE_COMMENTS_UNDECIDED") {
          // The node knows of comments this page had not read: the person says what becomes of them.
          setUnseen(Math.max(1, (result.comments ?? 0) - input.comments.length));
          return;
        }
        notify(result.message, false);
        return;
      }
      setChoice(comments);
      // The panel was the person's confirmation: the node asks again only of what the panel did not show.
      const warnings = result.warnings ?? result.questions;
      if (warnings.length > 0) setConfirm({ decision, flow, questions: warnings });
      else await finish(decision, flow, comments);
    } catch (e) {
      // What the node recorded before it failed is marked, so the decision tried again does not record it twice.
      if (e instanceof SendDraftedError && e.sent.length > 0) {
        writeGateDraft(draftKey, markSent(readGateDraft(draftKey), e.sent));
      }
      notify(e instanceof ApiError ? e.message : String(e), false);
    } finally {
      setBusy(false);
    }
  };
  const remove = async (c: GateComment) => {
    const how = removalOf(c);
    if (how === undefined) return;
    if ("draft" in how) {
      setDraft((d) => dropComment(d, how.draft));
      return;
    }
    if (attempt === undefined) return;
    setBusy(true);
    try {
      await api.deleteComment(runId, input.slug, attempt, how.recorded, project);
      input.onCommentsChanged?.();
    } catch (e) {
      notify(e instanceof ApiError ? e.message : String(e), false);
    } finally {
      setBusy(false);
    }
  };
  const add = (text: string) => {
    if (text.trim() === "") return;
    setDraft((d) => addComment(d, wholeGateComment(text)));
  };
  const anyway = () => {
    if (!confirm) return;
    setBusy(true);
    finish(confirm.decision, confirm.flow, choice)
      .catch((e: unknown) => notify((e as Error).message, false))
      .finally(() => setBusy(false));
  };
  return {
    busy,
    opening,
    open: setOpening,
    close,
    unseen,
    confirm,
    back: () => setConfirm(undefined),
    decide,
    anyway,
    draft,
    setDraft,
    remove,
    add,
  };
}

/** The confirmation of a decision that is open: the node's questions, or the panel. Nothing while none is. */
export function GateConfirm(props: {
  flow: GateDecideFlow;
  comments: GateComment[];
  onOpen: (c: GateComment) => void;
  /** Ends every id, where several confirmations can be open on one page (the cards of a conversation). */
  idSuffix?: string;
}) {
  const { flow } = props;
  const { confirm, opening } = flow;
  const id = gateIds(props.idSuffix);
  if (confirm) {
    return (
      <>
        <ul class="tf-pin-q">
          {confirm.questions.map((q) => (
            <li key={q}>{q}</li>
          ))}
        </ul>
        <div class="tf-pin-acts">
          <button type="button" class="ws-btn" disabled={flow.busy} onClick={flow.back}>
            Back
          </button>
          <button
            type="button"
            class="ws-btn primary"
            id={id("tf-gate-confirm")}
            disabled={flow.busy}
            onClick={flow.anyway}
          >
            {confirm.decision === "approve" ? "Approve anyway" : "Send back anyway"}
          </button>
        </div>
      </>
    );
  }
  if (opening === undefined) return null;
  return (
    <GateDecisionPanel
      decision={opening}
      comments={props.comments}
      overall={flow.draft.overall}
      onOverall={(overall) => flow.setDraft((d) => ({ ...d, overall }))}
      onOpen={props.onOpen}
      busy={flow.busy}
      unseen={flow.unseen}
      onConfirm={(choice) => void flow.decide(opening, choice)}
      onCancel={flow.close}
      onRemove={(c) => void flow.remove(c)}
      onAdd={flow.add}
      {...(props.idSuffix === undefined ? {} : { idSuffix: props.idSuffix })}
    />
  );
}
