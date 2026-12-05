/** @jsxImportSource preact */
/**
 * The plugins of a project in its settings (TASK-PC62, docs/plans/plugin_design.md, "Installing from the window"):
 * add a tracker plugin from a git repository or a folder on the node, set its secrets, read what it reads and where
 * it talks, and trust it. Adding, options and secrets change data on the node only; trust is the one step that lets
 * its code run, and the node decides whether this window may give it.
 */
import type {
  PluginOptionsSchema,
  PluginSummaryView,
  PluginsView,
  PluginView,
  TaskSourcePolicy,
} from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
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

/** The lines a person reads before trusting: the same as `kodel plugin trust` prints. */
export function summaryLines(s: PluginSummaryView): [string, string][] {
  const listed = (v: unknown) => (Array.isArray(v) ? v.join(", ") || "-" : String(v));
  return [
    ["Version", `${s.version}`],
    ["From", s.from],
    [
      "Provides",
      `${s.surfaces.join(", ")}${s.capabilities?.length ? ` (${s.capabilities.join(", ")})` : ""}`,
    ],
    ["Reads", s.reads.join(", ") || "no variable"],
    ["Talks to", s.talks_to.join(", ") || "no host declared"],
    ["Receives", s.receives.join("; ") || "-"],
    [
      "Source",
      Object.entries(s.source)
        .map(([k, v]) => `${k}: ${listed(v)}`)
        .join(" · "),
    ],
    [
      "Options",
      Object.entries(s.options)
        .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join(" · ") || "-",
    ],
    [
      "Code",
      `sha256 ${s.hashes.tree.slice(0, 12)}… · ${s.files} files · ${Math.ceil(s.bytes / 1024)} KB`,
    ],
  ];
}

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
        trust it; any change of its code or its settings turns it off until you trust it again.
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
                  trustFromHere={view.trust_from_devices}
                  onSecret={(name, value) =>
                    act(() => api.setPluginSecret(project, p.id, name, value))
                  }
                  onOptions={(options) => act(() => api.setPluginOptions(project, p.id, options))}
                  onTrust={(hashes) => act(() => api.trustPlugin(project, p.id, hashes))}
                  onUntrust={() => act(() => api.untrustPlugin(project, p.id))}
                  onUpdate={() => act(() => api.updatePlugin(project, p.id))}
                  onRemove={() => act(() => api.removePlugin(project, p.id))}
                />
              ))}
            </ul>
          )}
          <AddPlugin busy={busy} onAdd={(input) => act(() => api.addPlugin(project, input))} />
        </>
      )}
    </section>
  );
}

function PluginItem(props: {
  plugin: PluginView;
  busy: boolean;
  trustFromHere: boolean;
  onSecret(name: string, value: string | null): void;
  onOptions(options: Record<string, unknown>): void;
  onTrust(hashes: PluginSummaryView["hashes"]): void;
  onUntrust(): void;
  onUpdate(): void;
  onRemove(): void;
}) {
  const p = props.plugin;
  const [reading, setReading] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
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
      {Object.entries(p.secrets ?? {}).map(([name, set]) => (
        <div class="ws-plugin-secret" key={name} data-secret={name}>
          <span>
            {name} <span class="ws-faint">{set ? "set" : "not set"}</span>
          </span>
          <input
            type="password"
            class="ws-ap-input"
            autoComplete="new-password"
            aria-label={`Value of ${name}`}
            placeholder={set ? "replace the value" : "the value"}
            value={values[name] ?? ""}
            {...PLAIN_TEXT}
            onInput={(e) => setValues({ ...values, [name]: (e.target as HTMLInputElement).value })}
          />
          <button
            type="button"
            class="ws-btn"
            disabled={props.busy || !(values[name] ?? "").trim()}
            onClick={() => {
              props.onSecret(name, (values[name] ?? "").trim());
              setValues({ ...values, [name]: "" });
            }}
          >
            Set
          </button>
          {set ? (
            <button
              type="button"
              class="ws-btn"
              disabled={props.busy}
              onClick={() => props.onSecret(name, null)}
            >
              Clear
            </button>
          ) : null}
        </div>
      ))}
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
            if (
              globalThis.confirm?.(`Remove the plugin ${p.id}, its trust and its secrets?`) ??
              true
            )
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
            {props.trustFromHere
              ? ""
              : " This node lets a plugin be turned on only from its own machine; from elsewhere it answers with the command to run there."}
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

/** The text of an option in its input: a list as comma-separated values. */
export function optionText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) return value.join(", ");
  return typeof value === "string" ? value : String(value);
}

/** The options from the inputs, typed by the schema; an empty input is left out (its default holds). */
export function optionsFromInputs(
  schema: PluginOptionsSchema,
  texts: Record<string, string>,
  flags: Record<string, boolean>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, prop] of Object.entries(schema.properties)) {
    if (prop.type === "boolean") {
      if (name in flags) out[name] = flags[name];
      continue;
    }
    const text = (texts[name] ?? "").trim();
    if (text === "") continue;
    if (prop.type === "array") {
      const items = text
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t !== "");
      out[name] =
        prop.items?.type === "number" || prop.items?.type === "integer" ? items.map(Number) : items;
    } else if (prop.type === "number" || prop.type === "integer") out[name] = Number(text);
    else out[name] = text;
  }
  return out;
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
