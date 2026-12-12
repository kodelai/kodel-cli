/** @jsxImportSource preact */
/**
 * The one drop-down of the screens, in place of the system's `<select>`: a button that shows the value and a list
 * under it (above it, near the bottom of the window). The value is on the button as `data-value`, each choice is a
 * button of the list with its own `data-value`, so a test picks one as a person does: two clicks. A long list may have
 * a search field at its top: what is typed keeps the options whose name, value or note has it.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";

export interface PickerOption {
  value: string;
  label: string;
  /** A line under the label, in the list only. */
  note?: string;
}

export function Picker(props: {
  id?: string;
  class?: string;
  /** No value, or one no option has: the button shows the placeholder, else the first option, as a select does. */
  value: string | undefined;
  options: PickerOption[];
  onChange: (value: string) => void;
  label: string;
  title?: string;
  disabled?: boolean;
  /** What the button says when no option has the value. */
  placeholder?: string;
  /** A search field at the top of the list, focused when it opens; its placeholder. */
  search?: string;
}) {
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const [active, setActive] = useState(0);
  const [query, setQuery] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const current = props.options.find((o) => o.value === props.value);
  const shown = matching(props.options, query);

  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  // Open towards the side with more room: a picker at the foot of the window opens upwards.
  useLayoutEffect(() => {
    if (!open || !box.current) return;
    const r = box.current.getBoundingClientRect();
    const below = window.innerHeight - r.bottom;
    setUp(below < 260 && r.top > below);
    list.current
      ?.querySelector<HTMLElement>(`[data-index="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  useEffect(() => {
    if (open) field.current?.focus();
  }, [open]);

  const toggle = () => {
    if (props.disabled) return;
    setQuery("");
    setActive(Math.max(0, props.options.indexOf(current as PickerOption)));
    setOpen(!open);
  };
  const choose = (value: string) => {
    setOpen(false);
    if (value !== props.value) props.onChange(value);
  };
  const find = (text: string) => {
    setQuery(text);
    setActive(0);
  };
  const onKey = (e: KeyboardEvent) => {
    if (props.disabled) return;
    if (e.key === "Escape" && open) {
      e.preventDefault();
      setOpen(false);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) return toggle();
      if (shown.length === 0) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActive((a) => (a + step + shown.length) % shown.length);
    } else if ((e.key === "Enter" || (e.key === " " && e.target !== field.current)) && open) {
      e.preventDefault();
      const o = shown[active];
      if (o) choose(o.value);
    }
  };

  return (
    <div class={`ws-picker ${props.class ?? ""}`} ref={box}>
      <button
        type="button"
        class="ws-picker-btn"
        {...(props.id ? { id: props.id } : {})}
        data-value={props.value}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={props.label}
        title={props.title ?? props.label}
        disabled={props.disabled}
        onClick={toggle}
        onKeyDown={onKey}
      >
        <span class="ws-picker-val">
          {current?.label ?? props.placeholder ?? props.value ?? props.options[0]?.label}
        </span>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M2 4l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.5" />
        </svg>
      </button>
      {open ? (
        <div
          class={`ws-picker-list ${up ? "up" : ""}`}
          role="listbox"
          aria-label={props.label}
          ref={list}
          {...(props.id ? { id: `${props.id}-list` } : {})}
        >
          {props.search === undefined ? null : (
            <input
              ref={field}
              type="search"
              class="ws-picker-find"
              {...(props.id ? { id: `${props.id}-find` } : {})}
              placeholder={props.search}
              aria-label={props.search}
              value={query}
              onInput={(e) => find((e.target as HTMLInputElement).value)}
              onKeyDown={onKey}
            />
          )}
          {props.search !== undefined && shown.length === 0 ? (
            <span class="ws-picker-none">Nothing found</span>
          ) : null}
          {shown.map((o, i) => (
            <button
              key={o.value}
              type="button"
              role="option"
              data-value={o.value}
              data-index={i}
              aria-selected={o.value === props.value}
              class={i === active ? "on" : ""}
              onPointerEnter={() => setActive(i)}
              onClick={() => choose(o.value)}
            >
              <span class="ws-picker-lbl">{o.label}</span>
              {o.note ? <span class="ws-picker-note">{o.note}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** The options whose name, value or note has every word typed, in their order; all of them for nothing typed. */
export function matching(options: PickerOption[], query: string): PickerOption[] {
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w !== "");
  if (words.length === 0) return options;
  return options.filter((o) => {
    const text = `${o.label} ${o.value} ${o.note ?? ""}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}
