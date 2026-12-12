/** @jsxImportSource preact */
/**
 * The part of Markdown an agent writes in a report (headings, lists, tables, code, emphasis, links), turned
 * straight into elements. No HTML is ever parsed or inserted: the text cannot add markup to the page.
 */
import type { ComponentChildren, JSX } from "preact";

/** A block, with the lines of the text it was made of (`from` to `to`, both counted from 0). */
export type Block = (
  | { kind: "heading"; level: number; text: string }
  | { kind: "para"; text: string }
  | { kind: "list"; ordered: boolean; items: string[]; start?: number }
  | { kind: "code"; text: string }
  | { kind: "quote"; text: string }
  | { kind: "rule" }
  | { kind: "table"; head: string[]; align: Align[]; rows: string[][] }
) & { from: number; to: number };

type Shape = Block extends infer B ? (B extends Block ? Omit<B, "from" | "to"> : never) : never;

export const LIST = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/;

export type Align = "left" | "center" | "right" | undefined;

/** The cells of a table row: `| a | b |` or `a | b`; a `\\|` stays in its cell. */
function cellsOf(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

const DELIMITER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/** A GFM table starts here: a row with a `|`, then a delimiter row with as many cells. */
function tableAt(lines: string[], i: number): Align[] | undefined {
  const head = lines[i] ?? "";
  const delim = lines[i + 1] ?? "";
  if (!head.includes("|") || !delim.includes("-") || !DELIMITER.test(delim)) return undefined;
  const cells = cellsOf(delim);
  if (cells.length !== cellsOf(head).length) return undefined;
  return cells.map((c) =>
    c.startsWith(":") && c.endsWith(":")
      ? "center"
      : c.endsWith(":")
        ? "right"
        : c.startsWith(":")
          ? "left"
          : undefined,
  );
}

export function blocksOf(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  let start = 0;
  const push = (b: Shape) =>
    blocks.push({
      ...b,
      from: start,
      to: Math.min(lines.length - 1, Math.max(start, i - 1)),
    } as Block);
  while (i < lines.length) {
    start = i;
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      i++;
      continue;
    }
    if (/^\s*```/.test(line)) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i] ?? "")) body.push(lines[i++] ?? "");
      i++;
      push({ kind: "code", text: body.join("\n") });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      i++;
      push({ kind: "heading", level: heading[1]?.length ?? 1, text: heading[2] ?? "" });
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      i++;
      push({ kind: "rule" });
      continue;
    }
    const align = tableAt(lines, i);
    if (align) {
      const head = cellsOf(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? "").includes("|") && (lines[i] ?? "").trim() !== "") {
        const row = cellsOf(lines[i] ?? "");
        rows.push(head.map((_, k) => row[k] ?? ""));
        i++;
      }
      push({ kind: "table", head, align, rows });
      continue;
    }
    const item = LIST.exec(line);
    if (item) {
      const ordered = item[2] !== undefined;
      const items: string[] = [];
      while (i < lines.length) {
        const m = LIST.exec(lines[i] ?? "");
        if (m && (m[2] !== undefined) === ordered) {
          items.push(m[3] ?? "");
        } else if ((lines[i] ?? "").startsWith("  ") && items.length > 0) {
          items[items.length - 1] += ` ${(lines[i] ?? "").trim()}`;
        } else {
          break;
        }
        i++;
      }
      push({ kind: "list", ordered, items });
      continue;
    }
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i] ?? "")) {
        body.push((lines[i] ?? "").replace(/^\s*>\s?/, ""));
        i++;
      }
      push({ kind: "quote", text: body.join(" ") });
      continue;
    }
    const body: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? "").trim() !== "" &&
      !/^(#{1,6})\s|^\s*```|^\s*>/.test(lines[i] ?? "") &&
      !LIST.exec(lines[i] ?? "") &&
      tableAt(lines, i) === undefined
    ) {
      body.push((lines[i] ?? "").trim());
      i++;
    }
    push({ kind: "para", text: body.join(" ") });
  }
  return blocks;
}

/** Where a word of the text leads, when it is an id the window knows (`id-links.ts`). */
export interface IdLink {
  href: string;
  title: string;
}
export type Linker = (word: string) => IdLink | undefined;

/** Words that may be ids; the trailing punctuation of a sentence is not part of one. */
const WORD = /[A-Za-z0-9][A-Za-z0-9_.:-]*/g;

/** Plain text with the words `linker` knows as links; a word in a path (`a/TASK-1`) stays text. */
export function linkIds(text: string, linker: Linker): ComponentChildren[] {
  const out: ComponentChildren[] = [];
  let last = 0;
  for (const m of text.matchAll(WORD)) {
    const at = m.index ?? 0;
    const word = m[0].replace(/[._:-]+$/, "");
    const end = at + m[0].length;
    if (/[/\\]/.test(text[at - 1] ?? "") || text[end] === "/") continue;
    const link = linker(word);
    if (link === undefined) continue;
    if (at > last) out.push(text.slice(last, at));
    out.push(
      <a class="md-id" href={link.href} title={link.title}>
        {word}
      </a>,
    );
    last = at + word.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/**
 * `code`, **bold**, *italic*, [links](https://...) and bare https:// addresses inside a line. With a `linker`, the ids it knows in the plain
 * text and an inline code that is exactly one such id become links; the text of a link stays as it is.
 */
export function inline(text: string, linker?: Linker): ComponentChildren[] {
  const out: ComponentChildren[] = [];
  const plain = (s: string) => {
    if (linker === undefined) out.push(s);
    else out.push(...linkIds(s, linker));
  };
  const pattern =
    /`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\s][^*]*)\*|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>`]+)/g;
  let last = 0;
  for (const m of text.matchAll(pattern)) {
    const at = m.index ?? 0;
    if (at > last) plain(text.slice(last, at));
    if (m[1] !== undefined) {
      const link = linker?.(m[1]);
      out.push(
        link === undefined ? (
          <code>{m[1]}</code>
        ) : (
          <a class="md-id" href={link.href} title={link.title}>
            <code>{m[1]}</code>
          </a>
        ),
      );
    } else if (m[2] !== undefined || m[3] !== undefined)
      out.push(<b>{inline(m[2] ?? m[3] ?? "", linker)}</b>);
    else if (m[4] !== undefined) out.push(<i>{inline(m[4], linker)}</i>);
    else if (m[7] !== undefined) {
      // The punctuation that ends a sentence is not part of the address.
      const href = m[7].replace(/[.,;:!?'")\]]+$/, "");
      out.push(
        <a href={href} target="_blank" rel="noopener noreferrer">
          {href}
        </a>,
      );
      last = at + href.length;
      continue;
    } else if (m[5] !== undefined) {
      const href = m[6] ?? "";
      out.push(
        /^https?:\/\//.test(href) ? (
          <a href={href} target="_blank" rel="noopener noreferrer">
            {m[5]}
          </a>
        ) : (
          m[5]
        ),
      );
    }
    last = at + m[0].length;
  }
  if (last < text.length) plain(text.slice(last));
  return out;
}

/** One block as elements. */
export function BlockView(props: { b: Block; linker?: Linker }): JSX.Element {
  const { b, linker } = props;
  switch (b.kind) {
    case "heading":
      return b.level <= 2 ? <h3>{inline(b.text, linker)}</h3> : <h4>{inline(b.text, linker)}</h4>;
    case "list":
      return b.ordered ? (
        <ol {...(b.start === undefined ? {} : { start: b.start })}>
          {b.items.map((it, j) => (
            <li key={j}>{inline(it, linker)}</li>
          ))}
        </ol>
      ) : (
        <ul>
          {b.items.map((it, j) => (
            <li key={j}>{inline(it, linker)}</li>
          ))}
        </ul>
      );
    case "code":
      return <pre>{b.text}</pre>;
    case "quote":
      return <blockquote>{inline(b.text, linker)}</blockquote>;
    case "rule":
      return <hr />;
    case "table":
      return (
        <div class="md-table">
          <table>
            <thead>
              <tr>
                {b.head.map((c, k) => (
                  <th key={k} {...(b.align[k] ? { style: { textAlign: b.align[k] } } : {})}>
                    <div class="md-cell">{inline(c, linker)}</div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((r, j) => (
                <tr key={j}>
                  {r.map((c, k) => (
                    <td key={k} {...(b.align[k] ? { style: { textAlign: b.align[k] } } : {})}>
                      <div class="md-cell">{inline(c, linker)}</div>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    default:
      return <p>{inline(b.text, linker)}</p>;
  }
}

/** A code block keeps its text as written: `linker` reaches the other blocks only. */
export function Markdown(props: { text: string; linker?: Linker }) {
  return (
    <div class="md">
      {blocksOf(props.text).map((b, i) => (
        <BlockView key={i} b={b} {...(props.linker ? { linker: props.linker } : {})} />
      ))}
    </div>
  );
}

/** A title as written: its first line; what follows a line break is the body, never part of the title. */
export function titleLine(text: string): { title: string; rest: string } {
  const [first = "", ...more] = text.replace(/\r\n?/g, "\n").trim().split("\n");
  return { title: first.trim(), rest: more.join("\n").trim() };
}

/** A task's title: its first line, with its `code` and emphasis drawn; no link, so it may sit inside one. */
export function TitleText(props: { text: string }) {
  const { title } = titleLine(props.text);
  return <>{inline(title).map((c) => (isLink(c) ? linkText(c) : c))}</>;
}

const isLink = (c: ComponentChildren): c is JSX.Element =>
  typeof c === "object" && c !== null && "type" in c && (c as JSX.Element).type === "a";

const linkText = (c: JSX.Element): ComponentChildren =>
  (c.props as { children?: ComponentChildren }).children;
