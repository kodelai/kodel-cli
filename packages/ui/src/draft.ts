/**
 * Text a person is typing, kept in the page's storage as they type: a node that drops, or a reload, unmounts the
 * screen, and the text comes back when it opens again. Cleared once the text is sent.
 */
import { useEffect, useRef, useState } from "preact/hooks";
import { readDraft, writeDraft } from "./draft-store";

/** A piece of state that survives the screen: `empty` values are not kept. */
export function useDraft<T>(
  key: string,
  initial: T,
  empty: (value: T) => boolean,
): [T, (value: T) => void, () => void] {
  const [value, setValue] = useState<T>(() => readDraft<T>(key) ?? initial);
  // The store is written with the value, not in an effect after the render: a screen that leaves right after a send
  // (the session it opened takes the middle) never runs that effect, and its sent text would come back next time.
  const set = (next: T) => {
    writeDraft(key, empty(next) ? undefined : next);
    setValue(next);
  };
  // A new key keeps what is on screen under it.
  const keyed = useRef(key);
  useEffect(() => {
    if (keyed.current === key) return;
    keyed.current = key;
    writeDraft(key, empty(value) ? undefined : value);
  }, [key]);
  const clear = () => {
    writeDraft(key, undefined);
    setValue(initial);
  };
  return [value, set, clear];
}
