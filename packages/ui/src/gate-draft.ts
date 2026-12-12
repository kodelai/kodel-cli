/**
 * The draft of a gate's review, shared by every screen that writes to it: the run's feed (the overall comment in its
 * composer, the list of comments in the gate's card) and the windows of the run's files (the comments on selected
 * text). It is kept in the page's storage, and a write is told to the others at once.
 */
import { useEffect, useState } from "preact/hooks";
import { readDraft, writeDraft } from "./draft-store";
import { EMPTY_REVIEW, isEmptyReview, type ReviewDraft } from "./review-model";

const GATE_DRAFT_EVENT = "kodel:gate-draft";

/**
 * What a page whose storage refused it keeps here instead. Only then: a copy kept beside the storage would shadow a
 * draft another page of the node changed or cleared.
 */
const memory = new Map<string, ReviewDraft>();

export function readGateDraft(key: string): ReviewDraft {
  return memory.get(key) ?? readDraft<ReviewDraft>(key) ?? EMPTY_REVIEW;
}

export function writeGateDraft(key: string, value: ReviewDraft | undefined): void {
  const kept = value === undefined || isEmptyReview(value) ? undefined : value;
  if (writeDraft(key, kept) || kept === undefined) memory.delete(key);
  else memory.set(key, kept);
  window.dispatchEvent(new CustomEvent<string>(GATE_DRAFT_EVENT, { detail: key }));
}

export type SetGateDraft = (next: (d: ReviewDraft) => ReviewDraft) => void;

/** The draft of the gate `key` names (none: no gate waits), and its change, which every other reader sees. */
export function useGateDraft(key: string | undefined): [ReviewDraft, SetGateDraft] {
  const [draft, setDraft] = useState<ReviewDraft>(() =>
    key === undefined ? EMPTY_REVIEW : readGateDraft(key),
  );
  useEffect(() => {
    setDraft(key === undefined ? EMPTY_REVIEW : readGateDraft(key));
    if (key === undefined) return;
    const onDraft = (e: Event) => {
      if ((e as CustomEvent<string>).detail === key) setDraft(readGateDraft(key));
    };
    window.addEventListener(GATE_DRAFT_EVENT, onDraft);
    return () => window.removeEventListener(GATE_DRAFT_EVENT, onDraft);
  }, [key]);
  const set: SetGateDraft = (next) => {
    if (key === undefined) return;
    writeGateDraft(key, next(readGateDraft(key)));
  };
  return [draft, set];
}

/** A place of a file to show in its window: scrolled to and flashed (a comment of the gate's list was pressed). */
export interface FilePlace {
  winId: string;
  from?: number;
  to?: number;
}

const FILE_PLACE_EVENT = "kodel:file-place";
/** The place a window not open yet shows once it is. */
const pending = new Map<string, FilePlace>();

export function showFilePlace(place: FilePlace): void {
  pending.set(place.winId, place);
  window.dispatchEvent(new CustomEvent<FilePlace>(FILE_PLACE_EVENT, { detail: place }));
}

/** The place the window `winId` is asked to show, with a count that changes on each ask (the same place twice). */
export function useFilePlace(winId: string): (FilePlace & { seq: number }) | undefined {
  const [place, setPlace] = useState<(FilePlace & { seq: number }) | undefined>(() => {
    const p = pending.get(winId);
    pending.delete(winId);
    return p ? { ...p, seq: 0 } : undefined;
  });
  useEffect(() => {
    // A panel that shows another file keeps its window and only changes `winId`: the place asked before this render
    // waits in `pending`, and its event has already gone by.
    const waiting = pending.get(winId);
    if (waiting) {
      pending.delete(winId);
      setPlace((old) => ({ ...waiting, seq: (old?.seq ?? 0) + 1 }));
    }
    const onPlace = (e: Event) => {
      const p = (e as CustomEvent<FilePlace>).detail;
      if (p?.winId !== winId) return;
      pending.delete(winId);
      setPlace((old) => ({ ...p, seq: (old?.seq ?? 0) + 1 }));
    };
    window.addEventListener(FILE_PLACE_EVENT, onPlace);
    return () => window.removeEventListener(FILE_PLACE_EVENT, onPlace);
  }, [winId]);
  return place;
}
