/** @jsxImportSource preact */
/**
 * The plugins of a project in its settings (TASK-PC62, docs/plans/plugin_design.md, "Installing from the window"):
 * add a tracker plugin from a git repository or a folder on the node, see which secrets of the project it reads (set on
 * the Secrets screen, TASK-PSBC), read where it talks, and trust it. Adding and options change data on the node only;
 * trust is the one step that lets its code run.
 */
import type {
  PluginOptionsSchema,
  PluginSummaryView,
  PluginsView,
  PluginView,
  SourcePoliciesInput,
  SourcePolicyView,
  TaskSourcePolicy,
} from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import {
  autostartOf,
  autostartWords,
  optionsFromInputs,
  optionText,
  summaryLines,
} from "./plugins-model";
import { PLAIN_TEXT } from "./prompt";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

const STATE_TEXT: Record<PluginView["state"], string> = {
  trusted: "on",
  changed: "changed since you trusted it: off until you trust it again",
  untrusted: "not trusted: off",
  broken: "cannot be used",
};

const POLICIES: { value: TaskSourcePolicy; label: string }[] = [
  { value: "off", label: "Nobody" },
  { value: "person", label: "Only you" },
  { value: "agent", label: "The agent too" },
];

export function PluginsSection(props: { project: string }) {
  const api = useClient();
  const { project } = props;
  const [view, setView] = useState<PluginsView | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  const load = () =>
    api.plugins(project).then(
      (v) => {
        setView(v);
        setError(undefined);
      },
      (e) => setError(messageOf(e)),
    );
  useEffect(() => {
    setView(undefined);
    void load();
  }, [project]);

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await work();
      await load();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="ws-set-sec" id="ws-set-plugins">
      <h2 class="ws-set-h">Plugins</h2>
      <p class="ws-faint ws-set-note">
        A tracker plugin is a task source beside the local tracker. Nothing of it runs until you
        trust it; any change of its code, its source or its options turns it off until you trust it
        again. Its policies (below) are not part of that.
      </p>
      {error !== undefined ? (
        <p class="ws-bad" id="ws-plugins-error">
          {error}
        </p>
      ) : null}
      {view === undefined ? (
        <p class="ws-faint">Reading the plugins…</p>
      ) : (
        <>
          {view.plugins.length === 0 ? (
            <p class="ws-faint" id="ws-plugins-none">
              No plugin yet.
            </p>
          ) : (
            <ul class="ws-plugins" id="ws-plugins">
              {view.plugins.map((p) => (
                <PluginItem
                  key={p.id}
                  plugin={p}
                  busy={busy}
                  onOptions={(options) => act(() => api.setPluginOptions(project, p.id, options))}
                  onTrust={(hashes) => act(() => api.trustPlugin(project, p.id, hashes))}
                  onUntrust={() => act(() => api.untrustPlugin(project, p.id))}
                  onUpdate={() => act(() => api.updatePlugin(project, p.id))}
                  onRemove={() => act(() => api.removePlugin(project, p.id))}
                />
              ))}
            </ul>
          )}
          {view.sources !== undefined ? (
            <SourcePolicies
              sources={view.sources}
              plugins={view.plugins}
              busy={busy}
              onSave={(source, input) => act(() => api.setSourcePolicies(project, source, input))}
            />
          ) : null}
          <AddPlugin busy={busy} onAdd={(input) => act(() => api.addPlugin(project, input))} />
        </>
      )}
    </section>
  );
}

function PluginItem(props: {
  plugin: PluginView;
  busy: boolean;
  onOptions(options: Record<string, unknown>): void;
  onTrust(hashes: PluginSummaryView["hashes"]): void;
  onUntrust(): void;
  onUpdate(): void;
  onRemove(): void;
}) {
  const p = props.plugin;
  const [reading, setReading] = useState(false);
  const git = p.from.startsWith("git:");
  return (
    <li class="ws-plugin" data-plugin={p.id} data-state={p.state}>
      <div class="ws-plugin-head">
        <b>{p.id}</b>
        <span class="ws-faint">
          {" "}
          {p.summary?.version ?? ""} · {STATE_TEXT[p.state]}
          {p.state === "changed" && p.changed ? ` (${p.changed.join(", ")})` : ""}
        </span>
      </div>
      <div class="ws-faint ws-plugin-from">
        <code>{p.from}</code>
      </div>
      {p.problem ? <p class="ws-bad">{p.problem.message}</p> : null}
      {p.options_schema ? (
        <OptionsForm
          schema={p.options_schema}
          options={p.options ?? {}}
          busy={props.busy}
          onSave={props.onOptions}
        />
      ) : null}
      {Object.keys(p.secrets ?? {}).length > 0 ? (
        <div class="ws-plugin-secrets" data-plugin-secrets={p.id}>
          <span class="ws-faint">Reads the secrets </span>
          {Object.entries(p.secrets ?? {}).map(([name, set]) => (
            <span key={name} data-secret={name} data-set={set}>
              <code>{name}</code>{" "}
              <span class={set ? "ws-faint" : "ws-bad"}>{set ? "set" : "not set"}</span>{" "}
            </span>
          ))}
          {Object.values(p.secrets ?? {}).some((set) => !set) ? (
            <button
              type="button"
              class="ws-btn"
              onClick={() =>
                globalThis.document?.getElementById("ws-set-secrets")?.scrollIntoView()
              }
            >
              Set them in Secrets
            </button>
          ) : null}
        </div>
      ) : null}
      <div class="ws-plugin-acts">
        {(p.state === "untrusted" || p.state === "changed") && p.summary ? (
          <button
            type="button"
            class="ws-btn primary"
            disabled={props.busy}
            onClick={() => setReading(!reading)}
          >
            {reading ? "Hide" : "Review and turn on"}
          </button>
        ) : null}
        {p.state === "trusted" ? (
          <button type="button" class="ws-btn" disabled={props.busy} onClick={props.onUntrust}>
            Turn off
          </button>
        ) : null}
        {git ? (
          <button type="button" class="ws-btn" disabled={props.busy} onClick={props.onUpdate}>
            Fetch the latest
          </button>
        ) : null}
        <button
          type="button"
          class="ws-btn"
          disabled={props.busy}
          onClick={() => {
            if (globalThis.confirm?.(`Remove the plugin ${p.id} and its trust?`) ?? true)
              props.onRemove();
          }}
        >
          Remove
        </button>
      </div>
      {reading && p.summary ? (
        <div class="ws-plugin-trust" id={`ws-plugin-trust-${p.id}`}>
          <dl>
            {summaryLines(p.summary).map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
          <p class="ws-faint">
            Its code runs on the node with the variables above and may send what it receives to the
            hosts it talks to.
          </p>
          <button
            type="button"
            class="ws-btn primary"
            disabled={props.busy}
            onClick={() => {
              props.onTrust(p.summary?.hashes as PluginSummaryView["hashes"]);
              setReading(false);
            }}
          >
            Turn on {p.id}
          </button>
        </div>
      ) : null}
    </li>
  );
}

function AddPlugin(props: {
  busy: boolean;
  onAdd(input: Parameters<ReturnType<typeof useClient>["addPlugin"]>[1]): void;
}) {
  const [kind, setKind] = useState<"git" | "folder">("git");
  const [url, setUrl] = useState("");
  const [ref, setRef] = useState("");
  const [path, setPath] = useState("");
  const [folder, setFolder] = useState("");
  const [prefix, setPrefix] = useState("");
  const [create, setCreate] = useState<TaskSourcePolicy>("off");
  const [transition, setTransition] = useState<TaskSourcePolicy>("off");
  const ready =
    /^[A-Z][A-Z0-9_]{0,31}$/.test(prefix) &&
    (kind === "git" ? url.trim() !== "" : folder.trim() !== "");
  return (
    <form
      class="ws-plugin-add"
      id="ws-plugin-add"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready || props.busy) return;
        props.onAdd({
          ...(kind === "git"
            ? {
                git: {
                  url: url.trim(),
                  ...(ref.trim() ? { ref: ref.trim() } : {}),
                  ...(path.trim() ? { path: path.trim() } : {}),
                },
              }
            : { folder: folder.trim() }),
          prefix,
          create,
          transition,
        });
      }}
    >
      <h3>Add a tracker plugin</h3>
      <fieldset class="ws-seg" aria-label="Where the plugin comes from">
        <button type="button" aria-pressed={kind === "git"} onClick={() => setKind("git")}>
          Git repository
        </button>
        <button type="button" aria-pressed={kind === "folder"} onClick={() => setKind("folder")}>
          Folder on the node
        </button>
      </fieldset>
      {kind === "git" ? (
        <>
          <input
            class="ws-ap-input"
            id="ws-plugin-url"
            placeholder="git@host:team/plugin.git"
            aria-label="Repository"
            value={url}
            {...PLAIN_TEXT}
            onInput={(e) => setUrl((e.target as HTMLInputElement).value)}
          />
          <input
            class="ws-ap-input ws-set-short"
            placeholder="main"
            aria-label="Branch, tag or commit"
            value={ref}
            {...PLAIN_TEXT}
            onInput={(e) => setRef((e.target as HTMLInputElement).value)}
          />
          <input
            class="ws-ap-input"
            placeholder="folder in the repository (optional)"
            aria-label="Folder in the repository"
            value={path}
            {...PLAIN_TEXT}
            onInput={(e) => setPath((e.target as HTMLInputElement).value)}
          />
        </>
      ) : (
        <input
          class="ws-ap-input"
          id="ws-plugin-folder"
          placeholder="~/.kodel/plugins/local/my-tracker"
          aria-label="Folder"
          value={folder}
          {...PLAIN_TEXT}
          onInput={(e) => setFolder((e.target as HTMLInputElement).value)}
        />
      )}
      <input
        class="ws-ap-input ws-set-short"
        id="ws-plugin-prefix"
        placeholder="ABC"
        aria-label="Prefix of its keys"
        title="The part of the tracker's keys before the dash: ABC of ABC-123"
        value={prefix}
        {...PLAIN_TEXT}
        onInput={(e) => setPrefix((e.target as HTMLInputElement).value.trim().toUpperCase())}
      />
      <label>
        Creates tasks{" "}
        <select
          value={create}
          onChange={(e) => setCreate((e.target as HTMLSelectElement).value as TaskSourcePolicy)}
        >
          {POLICIES.map((p) => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        Moves their status{" "}
        <select
          value={transition}
          onChange={(e) => setTransition((e.target as HTMLSelectElement).value as TaskSourcePolicy)}
        >
          {POLICIES.map((p) => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
        </select>
      </label>
      <button type="submit" class="ws-btn primary" disabled={!ready || props.busy}>
        {props.busy ? "Fetching…" : "Add"}
      </button>
    </form>
  );
}

/**
 * Who may create and move the tasks of each source, and which of them the node starts on its own. The node keeps
 * them, outside a plugin's trust: a change here never turns a plugin off.
 */
function SourcePolicies(props: {
  sources: SourcePolicyView[];
  plugins: PluginView[];
  busy: boolean;
  onSave(source: string, input: SourcePoliciesInput): void;
}) {
  return (
    <div class="ws-plugin-policies" id="ws-source-policies">
      <h3>Task sources</h3>
      <p class="ws-faint ws-set-note">
        Who may create and move the tasks of each source, and which of them the node starts by
        itself. Changing them never turns a plugin off. A task the node does not start stays in the
        backlog; an agent's task still waits for your approval.
      </p>
      <ul class="ws-plugins">
        {props.sources.map((s) => {
          const plugin = props.plugins.find((p) => `plugin:${p.id}` === s.kind);
          const labels = s.kind === "local" || plugin?.labels === true;
          return (
            <SourcePolicyRow
              key={s.name}
              source={s}
              labels={labels}
              busy={props.busy}
              onSave={(input) => props.onSave(s.name, input)}
            />
          );
        })}
      </ul>
    </div>
  );
}

function SourcePolicyRow(props: {
  source: SourcePolicyView;
  labels: boolean;
  busy: boolean;
  onSave(input: SourcePoliciesInput): void;
}) {
  const p = props.source.policies;
  const was = p.autostart;
  const [create, setCreate] = useState<TaskSourcePolicy>(p.create);
  const [transition, setTransition] = useState<TaskSourcePolicy>(p.transition);
  const [choice, setChoice] = useState<"off" | "all" | "labels">(
    typeof was === "object" ? "labels" : was,
  );
  const [labels, setLabels] = useState(typeof was === "object" ? was.labels.join(", ") : "");
  const [match, setMatch] = useState<"any" | "all">(typeof was === "object" ? was.match : "any");
  const [status, setStatus] = useState(typeof was === "object" ? (was.status ?? "") : "");
  const autostart = autostartOf(choice, labels, match, status);
  return (
    <li class="ws-plugin" data-source={props.source.name}>
      <form
        class="ws-plugin-options"
        onSubmit={(e) => {
          e.preventDefault();
          if (autostart === undefined || props.busy) return;
          props.onSave({ create, transition, autostart });
        }}
      >
        <div class="ws-plugin-head">
          <b>{props.source.name}</b>
          <span class="ws-faint"> · starts {autostartWords(p.autostart)}</span>
        </div>
        <label>
          Creates tasks{" "}
          <select
            value={create}
            onChange={(e) => setCreate((e.target as HTMLSelectElement).value as TaskSourcePolicy)}
          >
            {POLICIES.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Moves their status{" "}
          <select
            value={transition}
            onChange={(e) =>
              setTransition((e.target as HTMLSelectElement).value as TaskSourcePolicy)
            }
          >
            {POLICIES.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          The node starts{" "}
          <select
            value={choice}
            onChange={(e) =>
              setChoice((e.target as HTMLSelectElement).value as "off" | "all" | "labels")
            }
          >
            <option value="off">No task</option>
            <option value="all">Every task</option>
            <option value="labels" disabled={!props.labels}>
              {props.labels ? "Tasks with labels" : "Tasks with labels (its tracker has none)"}
            </option>
          </select>
        </label>
        {choice === "labels" ? (
          <>
            <input
              class="ws-ap-input"
              aria-label="Labels"
              placeholder="labels, comma separated"
              value={labels}
              {...PLAIN_TEXT}
              onInput={(e) => setLabels((e.target as HTMLInputElement).value)}
            />
            <select
              aria-label="Which labels"
              value={match}
              onChange={(e) => setMatch((e.target as HTMLSelectElement).value as "any" | "all")}
            >
              <option value="any">any of them</option>
              <option value="all">all of them</option>
            </select>
            <input
              class="ws-ap-input ws-set-short"
              aria-label="Status"
              placeholder="any status"
              value={status}
              {...PLAIN_TEXT}
              onInput={(e) => setStatus((e.target as HTMLInputElement).value)}
            />
          </>
        ) : null}
        <button type="submit" class="ws-btn" disabled={props.busy || autostart === undefined}>
          Save
        </button>
      </form>
    </li>
  );
}

function OptionsForm(props: {
  schema: PluginOptionsSchema;
  options: Record<string, unknown>;
  busy: boolean;
  onSave(options: Record<string, unknown>): void;
}) {
  const initial = () =>
    Object.fromEntries(Object.entries(props.options).map(([k, v]) => [k, optionText(v)]));
  const [texts, setTexts] = useState<Record<string, string>>(initial);
  const [flags, setFlags] = useState<Record<string, boolean>>(
    () =>
      Object.fromEntries(
        Object.entries(props.options).filter(([, v]) => typeof v === "boolean"),
      ) as Record<string, boolean>,
  );
  useEffect(() => setTexts(initial()), [JSON.stringify(props.options)]);
  return (
    <form
      class="ws-plugin-options"
      onSubmit={(e) => {
        e.preventDefault();
        props.onSave(optionsFromInputs(props.schema, texts, flags));
      }}
    >
      {Object.entries(props.schema.properties).map(([name, prop]) => {
        const required = props.schema.required?.includes(name) ?? false;
        const label = `${name}${required ? " *" : ""}`;
        return (
          <div class="ws-plugin-option" key={name} title={prop.description ?? ""}>
            <span>{label}</span>
            {prop.type === "boolean" ? (
              <input
                type="checkbox"
                aria-label={name}
                checked={flags[name] ?? (prop.default as boolean | undefined) ?? false}
                onChange={(e) =>
                  setFlags({ ...flags, [name]: (e.target as HTMLInputElement).checked })
                }
              />
            ) : prop.enum ? (
              <select
                aria-label={name}
                value={texts[name] ?? ""}
                onChange={(e) =>
                  setTexts({ ...texts, [name]: (e.target as HTMLSelectElement).value })
                }
              >
                <option value="">—</option>
                {prop.enum.map((v) => (
                  <option key={String(v)} value={String(v)}>
                    {String(v)}
                  </option>
                ))}
              </select>
            ) : (
              <input
                class="ws-ap-input"
                aria-label={name}
                placeholder={
                  prop.default !== undefined
                    ? optionText(prop.default)
                    : prop.type === "array"
                      ? "comma, separated"
                      : (prop.description ?? "")
                }
                value={texts[name] ?? ""}
                {...PLAIN_TEXT}
                onInput={(e) =>
                  setTexts({ ...texts, [name]: (e.target as HTMLInputElement).value })
                }
              />
            )}
          </div>
        );
      })}
      <button type="submit" class="ws-btn" disabled={props.busy}>
        Save options
      </button>
    </form>
  );
}
