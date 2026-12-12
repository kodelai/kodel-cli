/** @jsxImportSource preact */
/**
 * The field a person writes to an agent in, one for every place that has one: the start of a session, a session of a
 * manager or a worker, the run's feed. What it holds and what a send does stay with the place (its draft, its call);
 * the box, its height, the keys and the send button are the same everywhere.
 */
import type { ComponentChildren, RefObject } from "preact";
import { useRef } from "preact/hooks";
import { PLAIN_TEXT, SEND_KEYS, sendOnEnter, useAutoGrow } from "./prompt";

export function PromptBox(props: {
  /** The id of the field; the send button's is `sendId`. */
  id: string;
  sendId: string;
  value: string;
  onInput: (text: string) => void;
  onSend: () => void;
  canSend: boolean;
  placeholder: string;
  /** What the field is, for a screen reader. */
  label: string;
  /** What the send button does, for a screen reader. */
  sendLabel?: string;
  /** More classes of the box (`m-manager`, `tf-cbox gate`). */
  boxClass?: string;
  rows?: number;
  maxLength?: number;
  disabled?: boolean;
  /** The words under the field, left of the button. */
  hint?: ComponentChildren;
  hintId?: string;
  /** What stands in the box above the field (the tasks picked for a manager). */
  above?: ComponentChildren;
  /** The field itself, for a place that focuses it. */
  field?: RefObject<HTMLTextAreaElement>;
  /** More buttons before Send: the voice's microphone. */
  tools?: ComponentChildren;
  /** What the message goes with, at the left of the bar under the field: a manager's engine, model and effort. */
  options?: ComponentChildren;
}) {
  const own = useRef<HTMLTextAreaElement>(null);
  const field = props.field ?? own;
  useAutoGrow(field, props.value);
  const send = () => {
    if (props.canSend) props.onSend();
  };
  return (
    <div class={`ws-cbox${props.boxClass ? ` ${props.boxClass}` : ""}`}>
      {props.above}
      <textarea
        ref={field}
        id={props.id}
        rows={props.rows ?? 2}
        {...(props.maxLength === undefined ? {} : { maxLength: props.maxLength })}
        value={props.value}
        disabled={props.disabled}
        placeholder={props.placeholder}
        aria-label={props.label}
        {...PLAIN_TEXT}
        onInput={(e) => props.onInput((e.target as HTMLTextAreaElement).value)}
        onKeyDown={sendOnEnter(send)}
      />
      <div class="ws-cbar">
        {props.options}
        {props.hint === undefined ? (
          <span class="ws-sp" />
        ) : (
          <span class="ws-hint" {...(props.hintId === undefined ? {} : { id: props.hintId })}>
            {props.hint}
          </span>
        )}
        {props.tools}
        <button
          type="button"
          id={props.sendId}
          class="ws-send"
          aria-label={props.sendLabel ?? "Send"}
          title={SEND_KEYS}
          disabled={!props.canSend}
          onClick={send}
        >
          ↑
        </button>
      </div>
    </div>
  );
}
