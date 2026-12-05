/**
 * Text a person is typing, kept in the page's storage as they type: a node that drops, or a reload, unmounts the
 * screen, and the text comes back when it opens again. Cleared once the text is sent.
 */
import { useEffect, useState } from "preact/hooks";
import { readDraft, writeDraft } from "./draft-store";

/** A piece of state that survives the screen: `empty` values are not kept. */
export function useDraft<T>(
  key: string,
  initial: T,
  empty: (value: T) => boolean,
): [T, (value: T) => void, () => void] {
  const [value, setValue] = useState<T>(() => readDraft<T>(key) ?? initial);
  useEffect(() => {
    writeDraft(key, empty(value) ? undefined : value);
  }, [key, value]);
  const clear = () => {
    writeDraft(key, undefined);
    setValue(initial);
  };
  return [value, setValue, clear];
}
