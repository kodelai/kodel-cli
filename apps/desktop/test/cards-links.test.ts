/**
 * Run ids and task keys in an agent's text become links (docs/plans/agent_cards.md): only the ids the node knows, in the
 * agent's words of a conversation, never in a fenced code block, in the text of a link or in what the person wrote.
 */
import { installMiniDom, type MiniElement } from "./mini-dom.ts";

const { body } = installMiniDom("#/");

import { afterEach, describe, expect, test } from "bun:test";
import type {
  InboxView,
  NodeClient,
  ProjectView,
  Session,
  TaskRow,
  TasksLoad,
} from "@kodel-ai/node-client";
import { h, render } from "preact";
import { ClientContext } from "../../../packages/ui/src/context.ts";
import {
  Conversation,
  type ConversationOps,
  type ConversationView,
} from "../../../packages/ui/src/conversation.tsx";
import { idIndexOf, linkerOf } from "../../../packages/ui/src/id-links.ts";
import { Markdown } from "../../../packages/ui/src/md.tsx";
import type { NodeData } from "../../../packages/ui/src/node-data.ts";

const SHOP = "demo-shop";
const DOCS = "docs-site";
const RUN = "r_0mxaxhwbv_3och";
const OTHER_RUN = "r_0mxaxhwbv_zzzz";

const session = (id: string, taskKey?: string): Session =>
  ({
    id,
    title: "",
    pipeline: "dev",
    status: "running",
    step: "plan",
    since: 0,
    ...(taskKey ? { taskKey } : {}),
  }) as Session;

const runs = new Map([
  [SHOP, { sessions: [session(RUN, "TASK-ZDXQ")], proposals: 0 }],
  [DOCS, { sessions: [], proposals: 0 }],
]);
const inbox = [{ project: DOCS, kind: "task_approval", task: "DOC-7" }] as InboxView[];
const rows = (...keys: string[]) => keys.map((key) => ({ key }) as TaskRow);

const root = body as unknown as Element;
afterEach(() => render(null, root));

const links = (): { href: string | null; text: string }[] =>
  body
    .all((e) => e.localName === "a")
    .map((a: MiniElement) => ({ href: a.getAttribute("href"), text: a.textContent }));

describe("ids in markdown", () => {
  const linker = linkerOf(
    idIndexOf(
      runs,
      inbox,
      new Map([
        [SHOP, rows("TASK-ABCD", "TASK-SAME")],
        [DOCS, rows("TASK-SAME")],
      ]),
    ),
  );

  test("cards_links_known_run_ids_and_task_keys_become_links_with_the_window_addresses", () => {
    render(
      h(Markdown, {
        text: `Run ${RUN} is at the gate for TASK-ABCD. See also \`TASK-ZDXQ\`, **DOC-7** and ${OTHER_RUN}.`,
        linker,
      }),
      root,
    );
    expect(links()).toEqual([
      { href: `#/work/${SHOP}/${RUN}`, text: RUN },
      { href: `#/task/TASK-ABCD?project=${SHOP}`, text: "TASK-ABCD" },
      { href: `#/task/TASK-ZDXQ?project=${SHOP}`, text: "TASK-ZDXQ" },
      { href: `#/task/DOC-7?project=${DOCS}`, text: "DOC-7" },
    ]);
    // The sentence keeps its full stop, and the inline code its look inside the link.
    expect(body.textContent).toContain("TASK-ABCD. See");
    expect(body.find("md-id")?.getAttribute("title")).toBe("Open the run");
    expect(body.all((e) => e.localName === "code")[0]?.parentNode?.localName).toBe("a");
  });

  test("cards_links_unknown_ids_paths_link_text_and_fenced_code_stay_text", () => {
    const text = [
      `Unknown: TASK-NOPE and ${OTHER_RUN}; a path src/TASK-ABCD/x; [TASK-ABCD](https://x.test/1).`,
      "",
      "```",
      `kodel gate ${RUN} TASK-ABCD`,
      "```",
    ].join("\n");
    render(h(Markdown, { text, linker }), root);
    expect(links()).toEqual([{ href: "https://x.test/1", text: "TASK-ABCD" }]);
    expect(body.find("md-id")).toBeUndefined();
    expect(body.all((e) => e.localName === "pre")[0]?.textContent).toBe(
      `kodel gate ${RUN} TASK-ABCD`,
    );
  });

  test("cards_links_a_key_two_projects_share_links_only_where_the_session_says", () => {
    render(h(Markdown, { text: "Both have TASK-SAME.", linker }), root);
    expect(links()).toEqual([]);
    const index = idIndexOf(
      runs,
      inbox,
      new Map([
        [SHOP, rows("TASK-SAME")],
        [DOCS, rows("TASK-SAME")],
      ]),
    );
    render(h(Markdown, { text: "Both have TASK-SAME.", linker: linkerOf(index, DOCS) }), root);
    expect(links()).toEqual([{ href: `#/task/TASK-SAME?project=${DOCS}`, text: "TASK-SAME" }]);
  });

  test("cards_links_markdown_without_a_linker_is_as_before", () => {
    render(h(Markdown, { text: `Run ${RUN} and \`TASK-ABCD\`` }), root);
    expect(links()).toEqual([]);
  });
});

describe("ids in a conversation", () => {
  let seq = 0;
  const event = (e: Record<string, unknown>) =>
    JSON.stringify({ v: 2, id: `e${++seq}`, seq, ts: 0, ...e });

  test("cards_links_the_agent_words_link_and_the_person_words_do_not", async () => {
    const asked: string[] = [];
    const api = {
      canStream: true,
      tasks: async (project: string) => {
        asked.push(project);
        return {
          status: "ready",
          rows: project === SHOP ? rows("TASK-ABCD") : [],
        } as unknown as TasksLoad;
      },
    } as unknown as NodeClient;
    const ops: ConversationOps<ConversationView> = {
      events: (handlers) => {
        const message = handlers.events?.message;
        message?.(event({ type: "message.person", text: `What of ${RUN} and TASK-ABCD?` }));
        message?.(
          event({ type: "message.completed", turn: 1, text: `${RUN} waits; TASK-ABCD too.` }),
        );
        return { close: () => undefined } as ReturnType<
          ConversationOps<ConversationView>["events"]
        >;
      },
      get: async () => {
        throw new Error("not asked");
      },
      send: async () => undefined,
      setModel: async () => undefined,
      interrupt: async () => undefined,
    };
    const data = {
      runs,
      inbox,
      projects: [
        { id: SHOP, state: "ready" },
        { id: DOCS, state: "missing" },
      ] as ProjectView[],
      notify: () => undefined,
    } as unknown as NodeData;
    render(
      h(
        ClientContext.Provider,
        { value: api },
        h(Conversation, {
          kind: "manager",
          id: "m1",
          listed: undefined,
          ops,
          data,
          fallback: "Manager",
          whom: "the manager",
        }),
      ),
      root,
    );
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 5));
    // A project the node cannot serve is not asked for its tasks.
    expect(asked).toEqual([SHOP]);
    expect(body.find("ws-msg-person")?.textContent).toBe(`What of ${RUN} and TASK-ABCD?`);
    expect(body.find("ws-msg-person")?.all((e) => e.localName === "a")).toEqual([]);
    expect(links()).toEqual([
      { href: `#/work/${SHOP}/${RUN}`, text: RUN },
      { href: `#/task/TASK-ABCD?project=${SHOP}`, text: "TASK-ABCD" },
    ]);
  });
});
