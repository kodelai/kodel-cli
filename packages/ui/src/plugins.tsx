/** @jsxImportSource preact */
/**
 * The task sources of a project in its settings (TASK-PC62, `docs/plugins.md`, `docs/ui.md`): one card per source,
 * the local tracker and each tracker plugin, with whether it works, what it may do, its settings and its actions; and
 * adding a source in steps, GitHub (bundled with kodel) first. Adding and settings change data on the node only;
 * turning a plugin on (trust) is the one step that lets its code run, and the bundled one is trusted with kodel.
 */
import type {
  AddPluginInput,
  PluginDoctorEntryView,
  PluginDoctorView,
  PluginOptionsSchema,
  PluginSummaryView,
  PluginsView,
  PluginView,
  SourceAutostart,
  SourcePoliciesInput,
  SourcePolicyView,
  TaskSourcePolicy,
} from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { Picker } from "./picker";
import {
  autostartOf,
  BUILTIN_GITHUB,
  optionLabel,
  optionsFromInputs,
  optionText,
  problemText,
  sourceBadge,
  sourceOrigin,
  sourceTitle,
  summaryLines,
} from "./plugins-model";
import { PLAIN_TEXT } from "./prompt";
import { SectionHead } from "./settings-frame";
import { settingsHash } from "./workspace-model";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

const POLICIES: { value: TaskSourcePolicy; label: string }[] = [
  { value: "off", label: "Nobody" },
  { value: "person", label: "Only you" },
  { value: "agent", label: "You and the agent" },
];

const STARTS: { value: "off" | "all" | "labels"; label: string; note: string }[] = [
  { value: "off", label: "No task", note: "You start each task" },
  { value: "all", label: "Every task", note: "As soon as there is room" },
  { value: "labels", label: "Tasks with labels", note: "Only the tasks that carry them" },
];

export function PluginsSection(props: { project: string }) {
  const api = useClient();
  const { project } = props;
  const [view, setView] = useState<PluginsView | undefined>(undefined);
  const [doctor, setDoctor] = useState<PluginDoctorView | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [picked, setPicked] = useState<string | undefined>(undefined);

  const load = () => {
    api.pluginDoctor(project).then(setDoctor, () => setDoctor(undefined));
    return api.plugins(project).then(
      (v) => {
        setView(v);
        setError(undefined);
      },
      (e) => setError(messageOf(e)),
    );
  };
  useEffect(() => {
    setView(undefined);
    setDoctor(undefined);
    setAdding(false);
    setPicked(undefined);
    void load();
  }, [project]);

  /** Runs a change and reads the sources again; the error stays with the card that made it. */
  const act = async (work: () => Promise<unknown>): Promise<string | undefined> => {
    setBusy(true);
    try {
      await work();
      await load();
      return undefined;
    } catch (e) {
      return messageOf(e);
    } finally {
      setBusy(false);
    }
  };

  const sources = view?.sources ?? [];
  const hasGithub = (view?.plugins ?? []).some((p) => p.from === BUILTIN_GITHUB);
  /** Every source in the list, the local one first, each with what its card needs. */
  const entries: SourceEntry[] = [
    ...sources
      .filter((s) => s.kind === "local")
      .map((s) => ({ key: s.name, source: s, badge: sourceBadge(undefined, undefined) })),
    ...(view?.plugins ?? []).map((p) => {
      const d = doctor?.plugins.find((x) => x.id === p.id);
      return {
        key: p.id,
        plugin: p,
        ...(d === undefined ? {} : { doctor: d }),
        badge: sourceBadge(p, d),
        source: sources.find((s) => s.kind === `plugin:${p.id}`) ?? {
          name: p.source,
          kind: `plugin:${p.id}`,
          policies: p.policies ?? {
            create: "off" as const,
            transition: "off" as const,
            autostart: "off" as const,
            from: "node" as const,
          },
        },
      };
    }),
  ];
  // The one the person picked; else the first that needs them; else the first.
  const open = adding
    ? undefined
    : (entries.find((e) => e.key === picked) ??
      entries.find((e) => e.badge.tone !== "ok") ??
      entries[0]);

  return (
    <section class="ws-set-sec ws-src" id="ws-set-plugins">
      <SectionHead
        title="Task sources"
        lead="Where the project's tasks come from, and what each may do."
      />
      {error !== undefined ? (
        <p class="ws-bad" id="ws-plugins-error">
          {error}
        </p>
      ) : null}
      {view === undefined ? (
        error === undefined ? (
          <p class="ws-faint">Reading the task sources…</p>
        ) : null
      ) : (
        <div class="ws-src-split" id="ws-plugins">
          <nav class="ws-src-nav" aria-label="Task sources">
            {entries.map((e) => (
              <button
                key={e.key}
                type="button"
                class="ws-src-pickrow"
                data-source={e.source.name}
                aria-current={open?.key === e.key ? "true" : undefined}
                onClick={() => {
                  setAdding(false);
                  setPicked(e.key);
                }}
              >
                <span class={`ws-src-dot t-${e.badge.tone}`} title={e.badge.text} />
                <span class="ws-src-pickname">{sourceTitle(e.source, e.plugin)}</span>
              </button>
            ))}
            <button
              type="button"
              class="ws-src-pickrow add"
              id="ws-source-add-open"
              aria-current={adding ? "true" : undefined}
              onClick={() => setAdding(true)}
            >
              <span class="ws-src-plus" aria-hidden="true">
                +
              </span>
              <span class="ws-src-pickname">Add a source</span>
            </button>
          </nav>
          <div class="ws-src-detail">
            {adding ? (
              <AddSource
                busy={busy}
                hasGithub={hasGithub}
                onCancel={() => setAdding(false)}
                onAdd={async (input, autostart) => {
                  let id: string | undefined;
                  const failed = await act(async () => {
                    const added = await api.addPlugin(project, input);
                    id = added.id;
                    if (autostart !== "off")
                      await api.setSourcePolicies(project, input.name ?? added.source, {
                        autostart,
                      });
                  });
                  if (failed === undefined) {
                    setAdding(false);
                    if (id !== undefined) setPicked(id);
                  }
                  return failed;
                }}
              />
            ) : open === undefined ? null : open.plugin === undefined ? (
              <SourceCard
                key={open.key}
                project={project}
                source={open.source}
                labels={true}
                busy={busy}
                onSave={(input) =>
                  input === undefined
                    ? Promise.resolve(undefined)
                    : act(() => api.setSourcePolicies(project, open.source.name, input))
                }
              />
            ) : (
              <SourceCard
                key={open.key}
                project={project}
                source={open.source}
                plugin={open.plugin}
                {...(open.doctor === undefined ? {} : { doctor: open.doctor })}
                labels={open.plugin.labels === true}
                busy={busy}
                onSave={async (input, options) => {
                  const p = open.plugin as PluginView;
                  if (options !== undefined) {
                    const failed = await act(() => api.setPluginOptions(project, p.id, options));
                    if (failed !== undefined) return failed;
                  }
                  return input === undefined
                    ? undefined
                    : act(() => api.setSourcePolicies(project, p.source, input));
                }}
                onTrust={(hashes) => act(() => api.trustPlugin(project, open.key, hashes))}
                onUntrust={() => act(() => api.untrustPlugin(project, open.key))}
                onUpdate={() => act(() => api.updatePlugin(project, open.key))}
                onRemove={async () => {
                  const failed = await act(() => api.removePlugin(project, open.key));
                  if (failed === undefined) setPicked(undefined);
                  return failed;
                }}
              />
            )}
            {view.plugins.length === 0 && !adding ? (
              <p class="ws-src-empty" id="ws-plugins-none">
                Tasks are kept by kodel only. Add GitHub, or another tracker, to work on its issues
                too.
              </p>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}

interface SourceEntry {
  key: string;
  source: SourcePolicyView;
  plugin?: PluginView;
  doctor?: PluginDoctorEntryView;
  badge: { text: string; tone: string };
}

type Starts = "off" | "all" | "labels";

/** The form of the autostart a source has now. */
function startsOf(a: SourceAutostart): {
  choice: Starts;
  labels: string;
  match: "any" | "all";
  status: string;
} {
  return typeof a === "object"
    ? { choice: "labels", labels: a.labels.join(", "), match: a.match, status: a.status ?? "" }
    : { choice: a, labels: "", match: "any", status: "" };
}

function SourceCard(props: {
  project: string;
  source: SourcePolicyView;
  plugin?: PluginView;
  doctor?: PluginDoctorEntryView;
  labels: boolean;
  busy: boolean;
  /** Saves what changed: the policies, and the options of a plugin; the error, if any. */
  onSave(
    input: SourcePoliciesInput | undefined,
    options?: Record<string, unknown>,
  ): Promise<string | undefined>;
  onTrust?(hashes: PluginSummaryView["hashes"]): Promise<string | undefined>;
  onUntrust?(): Promise<string | undefined>;
  onUpdate?(): Promise<string | undefined>;
  onRemove?(): Promise<string | undefined>;
}) {
  const p = props.plugin;
  const policies = props.source.policies;
  const was = startsOf(policies.autostart);
  const [create, setCreate] = useState<TaskSourcePolicy>(policies.create);
  const [transition, setTransition] = useState<TaskSourcePolicy>(policies.transition);
  const [choice, setChoice] = useState<Starts>(was.choice);
  const [labels, setLabels] = useState(was.labels);
  const [match, setMatch] = useState<"any" | "all">(was.match);
  const [status, setStatus] = useState(was.status);
  const initialTexts = () =>
    Object.fromEntries(Object.entries(p?.options ?? {}).map(([k, v]) => [k, optionText(v)]));
  const [texts, setTexts] = useState<Record<string, string>>(initialTexts);
  const [flags, setFlags] = useState<Record<string, boolean>>(
    () =>
      Object.fromEntries(
        Object.entries(p?.options ?? {}).filter(([, v]) => typeof v === "boolean"),
      ) as Record<string, boolean>,
  );
  const [more, setMore] = useState(false);
  const [review, setReview] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  const reset = () => {
    setCreate(policies.create);
    setTransition(policies.transition);
    setChoice(was.choice);
    setLabels(was.labels);
    setMatch(was.match);
    setStatus(was.status);
    setTexts(initialTexts());
    setError(undefined);
  };
  useEffect(reset, [JSON.stringify(policies), JSON.stringify(p?.options ?? {})]);

  const autostart = autostartOf(choice, labels, match, status);
  const policiesChanged =
    create !== policies.create ||
    transition !== policies.transition ||
    JSON.stringify(autostart) !== JSON.stringify(policies.autostart);
  const schema = p?.options_schema;
  const options = schema ? optionsFromInputs(schema, texts, flags) : undefined;
  const optionsChanged =
    options !== undefined && JSON.stringify(options) !== JSON.stringify(p?.options ?? {});
  const dirty = policiesChanged || optionsChanged;
  const why =
    autostart === undefined
      ? "Name at least one label"
      : !dirty
        ? "Nothing changed"
        : props.busy
          ? "Saving…"
          : undefined;
  const builtin = p?.from === BUILTIN_GITHUB;
  const badge = sourceBadge(p, props.doctor);
  const problems = (props.doctor?.problems ?? []).filter((x) => x.kind !== "untrusted");

  const run = async (work: (() => Promise<string | undefined>) | undefined) => {
    if (work === undefined) return;
    setError(undefined);
    setError(await work());
  };

  return (
    <article
      class="ws-src-card"
      data-source={props.source.name}
      data-plugin={p?.id}
      data-state={p?.state ?? "local"}
    >
      <div class="ws-src-top">
        <div class="ws-src-name">
          <b>{sourceTitle(props.source, p)}</b>
          <span class="ws-src-origin">{sourceOrigin(props.source, p)}</span>
        </div>
        <span class={`ws-src-badge t-${badge.tone}`} data-badge={badge.tone}>
          <span class="ws-src-dot" />
          {badge.text}
        </span>
      </div>

      {p?.problem && p.state === "broken" ? <Notice tone="bad">{p.problem.message}</Notice> : null}
      {problems.map((x) => (
        <Notice key={`${x.kind}:${x.message}`} tone="bad">
          <span title={x.message}>{problemText(x.message)}</span>
          {x.kind === "sign_in" || /sign-in|sign in/i.test(x.message) ? (
            <a class="ws-btn" href="#/node/github">
              Open the node's GitHub sign-in
            </a>
          ) : x.kind === "secrets" ? (
            <a class="ws-btn" href={settingsHash(props.project, "secrets")}>
              Set them in Secrets
            </a>
          ) : null}
        </Notice>
      ))}
      {p && (p.state === "untrusted" || p.state === "changed") && p.summary ? (
        <Notice tone="wait">
          <span>
            {p.state === "changed"
              ? `Its ${(p.changed ?? ["code"]).join(", ")} changed since you turned it on, so it is off.`
              : "It is off until you read what it may do and turn it on."}
          </span>
          <button
            type="button"
            class="ws-btn primary"
            disabled={props.busy}
            onClick={() => setReview(!review)}
          >
            {review ? "Hide" : "Review and turn on"}
          </button>
        </Notice>
      ) : null}
      {review && p?.summary ? (
        <div class="ws-src-review" id={`ws-plugin-trust-${p.id}`}>
          <dl class="ws-src-dl">
            {summaryLines(p.summary).map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
          <p class="ws-src-help">
            Its code runs on the node with what is listed above, and may send what it receives to
            the hosts it talks to.
          </p>
          <div class="ws-src-acts">
            <button
              type="button"
              class="ws-btn primary"
              disabled={props.busy}
              onClick={() => {
                setReview(false);
                void run(() =>
                  props.onTrust
                    ? props.onTrust(p.summary?.hashes as PluginSummaryView["hashes"])
                    : Promise.resolve(undefined),
                );
              }}
            >
              Turn it on
            </button>
          </div>
        </div>
      ) : null}

      <form
        class="ws-src-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (why !== undefined) return;
          void run(() =>
            props.onSave(
              policiesChanged ? { create, transition, autostart } : undefined,
              optionsChanged ? options : undefined,
            ),
          );
        }}
      >
        <Field label="Creates tasks" help="Who may add a task to it.">
          <Picker
            class="ws-src-pick"
            label="Creates tasks"
            value={create}
            options={POLICIES}
            onChange={(v) => setCreate(v as TaskSourcePolicy)}
          />
        </Field>
        <Field label="Moves their status" help="Who may mark its tasks in progress, done.">
          <Picker
            class="ws-src-pick"
            label="Moves their status"
            value={transition}
            options={POLICIES}
            onChange={(v) => setTransition(v as TaskSourcePolicy)}
          />
        </Field>
        <Field
          label="Starts by itself"
          help="Which of its tasks the node starts without you. The others wait in the backlog."
        >
          <Picker
            class="ws-src-pick"
            label="Starts by itself"
            value={choice}
            options={STARTS.map((s) =>
              s.value === "labels" && !props.labels
                ? { ...s, note: "Its tracker keeps no labels" }
                : s,
            )}
            onChange={(v) => {
              if (v === "labels" && !props.labels) return;
              setChoice(v as Starts);
            }}
          />
        </Field>
        {choice === "labels" ? (
          <>
            <Field label="Labels" help="Separated by commas, for example: kodel, ready.">
              <input
                class="ws-ap-input ws-src-input"
                aria-label="Labels"
                value={labels}
                {...PLAIN_TEXT}
                onInput={(e) => setLabels((e.target as HTMLInputElement).value)}
              />
            </Field>
            <Field label="A task needs">
              <fieldset class="ws-seg" aria-label="Which labels a task needs">
                <button
                  type="button"
                  aria-pressed={match === "any"}
                  onClick={() => setMatch("any")}
                >
                  Any of them
                </button>
                <button
                  type="button"
                  aria-pressed={match === "all"}
                  onClick={() => setMatch("all")}
                >
                  All of them
                </button>
              </fieldset>
            </Field>
            <Field label="Only in status" help="Leave empty for any status.">
              <input
                class="ws-ap-input ws-src-input short"
                aria-label="Only in status"
                value={status}
                {...PLAIN_TEXT}
                onInput={(e) => setStatus((e.target as HTMLInputElement).value)}
              />
            </Field>
          </>
        ) : null}
        {p && Object.keys(p.secrets ?? {}).length > 0 ? (
          <Field label="Secrets it reads" help="Set on the Secrets screen of the project.">
            <span class="ws-src-secrets" data-plugin-secrets={p.id}>
              {Object.entries(p.secrets ?? {}).map(([name, set]) => (
                <span key={name} data-secret={name} data-set={set}>
                  <code>{name}</code>{" "}
                  <span class={set ? "ws-faint" : "ws-bad"}>{set ? "set" : "not set"}</span>
                </span>
              ))}
            </span>
          </Field>
        ) : null}

        {schema && Object.keys(schema.properties).length > 0 ? (
          <div class="ws-src-more">
            <button
              type="button"
              class="ws-src-disclose"
              aria-expanded={more}
              onClick={() => setMore(!more)}
            >
              <span class={`ws-src-caret ${more ? "open" : ""}`} aria-hidden="true" />
              More settings
            </button>
            {more ? (
              <OptionFields
                schema={schema}
                texts={texts}
                flags={flags}
                onText={(name, v) => setTexts({ ...texts, [name]: v })}
                onFlag={(name, v) => setFlags({ ...flags, [name]: v })}
              />
            ) : null}
            {more && optionsChanged && !builtin ? (
              <p class="ws-src-help">
                Saving new settings turns the plugin off until you review it again.
              </p>
            ) : null}
          </div>
        ) : null}

        {error !== undefined ? <p class="ws-bad ws-src-error">{error}</p> : null}

        <div class="ws-src-foot">
          <div class="ws-src-acts">
            <button
              type="submit"
              class="ws-btn primary"
              disabled={why !== undefined}
              title={why ?? ""}
            >
              Save
            </button>
            {dirty ? (
              <button type="button" class="ws-btn" onClick={reset}>
                Undo changes
              </button>
            ) : null}
            {why !== undefined && dirty ? <span class="ws-src-why">{why}</span> : null}
          </div>
          {p ? (
            <div class="ws-src-acts">
              {p.state === "trusted" && !builtin ? (
                <button
                  type="button"
                  class="ws-btn quiet"
                  disabled={props.busy}
                  onClick={() => void run(props.onUntrust)}
                >
                  Turn off
                </button>
              ) : null}
              {p.from.startsWith("git:") ? (
                <button
                  type="button"
                  class="ws-btn quiet"
                  disabled={props.busy}
                  onClick={() => void run(props.onUpdate)}
                >
                  Fetch the latest
                </button>
              ) : null}
              <button
                type="button"
                class="ws-btn quiet"
                disabled={props.busy}
                onClick={() => {
                  if (
                    globalThis.confirm?.(
                      `Remove ${sourceTitle(props.source, p)} from this project? Its tasks stay in the tracker; the project stops reading them.`,
                    ) ??
                    true
                  )
                    void run(props.onRemove);
                }}
              >
                Remove
              </button>
            </div>
          ) : null}
        </div>
      </form>
    </article>
  );
}

function Notice(props: { tone: "bad" | "wait"; children: ComponentChildren }) {
  return <div class={`ws-src-notice t-${props.tone}`}>{props.children}</div>;
}

function Field(props: { label: string; help?: string; children: ComponentChildren }) {
  return (
    <div class="ws-src-field">
      <div class="ws-src-label">
        <span>{props.label}</span>
        {props.help ? <span class="ws-src-help">{props.help}</span> : null}
      </div>
      <div class="ws-src-ctl">{props.children}</div>
    </div>
  );
}

function OptionFields(props: {
  schema: PluginOptionsSchema;
  texts: Record<string, string>;
  flags: Record<string, boolean>;
  onText(name: string, value: string): void;
  onFlag(name: string, value: boolean): void;
}) {
  return (
    <div class="ws-src-options">
      {Object.entries(props.schema.properties).map(([name, prop]) => {
        const required = props.schema.required?.includes(name) ?? false;
        const label = `${optionLabel(name)}${required ? "" : " (optional)"}`;
        return (
          <Field key={name} label={label} help={prop.description}>
            {prop.type === "boolean" ? (
              <input
                type="checkbox"
                aria-label={label}
                checked={props.flags[name] ?? (prop.default as boolean | undefined) ?? false}
                onChange={(e) => props.onFlag(name, (e.target as HTMLInputElement).checked)}
              />
            ) : prop.enum ? (
              <Picker
                class="ws-src-pick"
                label={label}
                value={props.texts[name] ?? ""}
                options={[
                  { value: "", label: "Not set" },
                  ...prop.enum.map((v) => ({ value: String(v), label: String(v) })),
                ]}
                onChange={(v) => props.onText(name, v)}
              />
            ) : (
              <input
                class="ws-ap-input ws-src-input"
                aria-label={label}
                placeholder={prop.default !== undefined ? optionText(prop.default) : ""}
                value={props.texts[name] ?? ""}
                {...PLAIN_TEXT}
                onInput={(e) => props.onText(name, (e.target as HTMLInputElement).value)}
              />
            )}
          </Field>
        );
      })}
    </div>
  );
}

type Kind = "github" | "git" | "folder";

const KINDS: { kind: Kind; title: string; text: string }[] = [
  {
    kind: "github",
    title: "GitHub",
    text: "The issues of this project's GitHub repository. Built into kodel; it uses the node's GitHub sign-in.",
  },
  {
    kind: "git",
    title: "Another tracker, from a git repository",
    text: "A plugin written for your tracker, fetched from its repository.",
  },
  {
    kind: "folder",
    title: "A plugin in a folder on the node",
    text: "A plugin you keep on the node's machine.",
  },
];

function AddSource(props: {
  busy: boolean;
  hasGithub: boolean;
  onCancel(): void;
  onAdd(input: AddPluginInput, autostart: SourceAutostart): Promise<string | undefined>;
}) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [kind, setKind] = useState<Kind | undefined>(undefined);
  const [url, setUrl] = useState("");
  const [ref, setRef] = useState("");
  const [path, setPath] = useState("");
  const [folder, setFolder] = useState("");
  const [prefix, setPrefix] = useState("");
  const [create, setCreate] = useState<TaskSourcePolicy>("agent");
  const [transition, setTransition] = useState<TaskSourcePolicy>("agent");
  const [starts, setStarts] = useState<Starts>("off");
  const [labels, setLabels] = useState("");
  const [error, setError] = useState<string | undefined>(undefined);

  const steps =
    kind === "github" ? ["What", "Keys and rights"] : ["What", "Where", "Keys and rights"];
  const shown = kind === "github" && step === 3 ? 2 : step;
  const whereWhy =
    kind === "git" && url.trim() === ""
      ? "Give the repository's address"
      : kind === "folder" && folder.trim() === ""
        ? "Give the folder"
        : undefined;
  const autostart: SourceAutostart | undefined =
    starts === "labels" ? autostartOf("labels", labels, "any", "") : starts;
  const addWhy =
    prefix === ""
      ? "Give the prefix of its keys"
      : !/^[A-Z][A-Z0-9_]{0,31}$/.test(prefix)
        ? "The prefix is capital letters, digits or _, starting with a letter"
        : autostart === undefined
          ? "Name at least one label"
          : undefined;

  const pick = (k: Kind) => {
    setKind(k);
    if (k === "github") {
      if (prefix === "") setPrefix("GH");
      setStep(3);
    } else setStep(2);
  };

  return (
    <article class="ws-src-card ws-src-add" id="ws-plugin-add">
      <div class="ws-src-top">
        <div class="ws-src-name">
          <b>Add a task source</b>
        </div>
        <ol class="ws-src-steps" aria-label="Steps">
          {steps.map((s, i) => (
            <li key={s} class={i + 1 === shown ? "on" : i + 1 < shown ? "done" : ""}>
              {i + 1}. {s}
            </li>
          ))}
        </ol>
      </div>

      {step === 1 ? (
        <fieldset class="ws-src-kinds" aria-label="What to add">
          {KINDS.map((k) => {
            const taken = k.kind === "github" && props.hasGithub;
            return (
              <button
                key={k.kind}
                type="button"
                class="ws-src-kind"
                data-kind={k.kind}
                disabled={taken}
                onClick={() => pick(k.kind)}
              >
                <b>{k.title}</b>
                <span>{taken ? "Already a source of this project." : k.text}</span>
              </button>
            );
          })}
        </fieldset>
      ) : null}

      {step === 2 ? (
        <div class="ws-src-form">
          {kind === "git" ? (
            <>
              <Field
                label="Repository"
                help="The address you would clone, for example git@github.com:team/tracker-plugin.git"
              >
                <input
                  class="ws-ap-input ws-src-input"
                  id="ws-plugin-url"
                  aria-label="Repository"
                  value={url}
                  {...PLAIN_TEXT}
                  onInput={(e) => setUrl((e.target as HTMLInputElement).value)}
                />
              </Field>
              <Field label="Branch, tag or commit (optional)" help="Its default branch when empty.">
                <input
                  class="ws-ap-input ws-src-input short"
                  aria-label="Branch, tag or commit"
                  value={ref}
                  {...PLAIN_TEXT}
                  onInput={(e) => setRef((e.target as HTMLInputElement).value)}
                />
              </Field>
              <Field
                label="Folder in the repository (optional)"
                help="Where its kodel-plugin.json is, when it is not at the top."
              >
                <input
                  class="ws-ap-input ws-src-input"
                  aria-label="Folder in the repository"
                  value={path}
                  {...PLAIN_TEXT}
                  onInput={(e) => setPath((e.target as HTMLInputElement).value)}
                />
              </Field>
            </>
          ) : (
            <Field label="Folder on the node" help="The folder that holds its kodel-plugin.json.">
              <input
                class="ws-ap-input ws-src-input"
                id="ws-plugin-folder"
                aria-label="Folder on the node"
                value={folder}
                {...PLAIN_TEXT}
                onInput={(e) => setFolder((e.target as HTMLInputElement).value)}
              />
            </Field>
          )}
        </div>
      ) : null}

      {step === 3 ? (
        <div class="ws-src-form">
          <Field label="Prefix of its keys" help={`Its tasks get keys like ${prefix || "ABC"}-12.`}>
            <input
              class="ws-ap-input ws-src-input short"
              id="ws-plugin-prefix"
              aria-label="Prefix of its keys"
              value={prefix}
              {...PLAIN_TEXT}
              onInput={(e) => setPrefix((e.target as HTMLInputElement).value.trim().toUpperCase())}
            />
          </Field>
          <Field label="Creates tasks" help="Who may add a task to it.">
            <Picker
              class="ws-src-pick"
              label="Creates tasks"
              value={create}
              options={POLICIES}
              onChange={(v) => setCreate(v as TaskSourcePolicy)}
            />
          </Field>
          <Field label="Moves their status" help="Who may mark its tasks in progress, done.">
            <Picker
              class="ws-src-pick"
              label="Moves their status"
              value={transition}
              options={POLICIES}
              onChange={(v) => setTransition(v as TaskSourcePolicy)}
            />
          </Field>
          <Field
            label="Starts by itself"
            help="Which of its tasks the node starts without you. The others wait in the backlog."
          >
            <Picker
              class="ws-src-pick"
              label="Starts by itself"
              value={starts}
              options={STARTS}
              onChange={(v) => setStarts(v as Starts)}
            />
          </Field>
          {starts === "labels" ? (
            <Field label="Labels" help="A task with any of them starts, for example: kodel, ready.">
              <input
                class="ws-ap-input ws-src-input"
                aria-label="Labels"
                value={labels}
                {...PLAIN_TEXT}
                onInput={(e) => setLabels((e.target as HTMLInputElement).value)}
              />
            </Field>
          ) : null}
          {kind !== "github" ? (
            <p class="ws-src-help">
              Nothing of it runs yet: after it is added, review what it may do and turn it on, on
              its card.
            </p>
          ) : null}
        </div>
      ) : null}

      {error !== undefined ? <p class="ws-bad ws-src-error">{error}</p> : null}

      <div class="ws-src-foot">
        <div class="ws-src-acts">
          {step === 2 ? (
            <button
              type="button"
              class="ws-btn primary"
              disabled={whereWhy !== undefined}
              title={whereWhy ?? ""}
              onClick={() => setStep(3)}
            >
              Next
            </button>
          ) : null}
          {step === 3 ? (
            <button
              type="button"
              class="ws-btn primary"
              id="ws-plugin-add-go"
              disabled={addWhy !== undefined || props.busy}
              onClick={async () => {
                if (addWhy !== undefined || autostart === undefined) return;
                setError(undefined);
                const source: Pick<AddPluginInput, "git" | "folder"> =
                  kind === "github"
                    ? { folder: BUILTIN_GITHUB }
                    : kind === "git"
                      ? {
                          git: {
                            url: url.trim(),
                            ...(ref.trim() ? { ref: ref.trim() } : {}),
                            ...(path.trim() ? { path: path.trim() } : {}),
                          },
                        }
                      : { folder: folder.trim() };
                setError(await props.onAdd({ ...source, prefix, create, transition }, autostart));
              }}
            >
              {props.busy ? (kind === "git" ? "Fetching…" : "Adding…") : "Add"}
            </button>
          ) : null}
          {step > 1 ? (
            <button
              type="button"
              class="ws-btn"
              onClick={() => setStep(step === 3 && kind === "github" ? 1 : ((step - 1) as 1 | 2))}
            >
              Back
            </button>
          ) : null}
          {step === 2 && whereWhy !== undefined ? <span class="ws-src-why">{whereWhy}</span> : null}
          {step === 3 && addWhy !== undefined ? <span class="ws-src-why">{addWhy}</span> : null}
        </div>
        <div class="ws-src-acts">
          <button type="button" class="ws-btn quiet" onClick={props.onCancel}>
            Cancel
          </button>
        </div>
      </div>
    </article>
  );
}
