/** @jsxImportSource preact */
/**
 * The secrets of a project in its settings (TASK-PSBC): one screen for every secret of the project. A secret has a
 * name, a value that is never shown again, who set it and when, and its expiry where it is known. It is used by
 * name: a plugin that reads it, the project's agents (and the command steps of its runs) when it is given to them.
 * The node keeps it, for this project only.
 */
import type { ProjectSecretView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { PLAIN_TEXT } from "./prompt";
import { expiryFromInput, expiryOf, expiryText, usedByText } from "./secrets-model";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function SecretsSection(props: { project: string }) {
  const api = useClient();
  const { project } = props;
  const [secrets, setSecrets] = useState<ProjectSecretView[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);

  const load = () =>
    api.secrets(project).then(
      (v) => {
        setSecrets(v);
        setError(undefined);
      },
      (e) => setError(messageOf(e)),
    );
  useEffect(() => {
    setSecrets(undefined);
    void load();
  }, [project]);

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await work();
      await load();
      return true;
    } catch (e) {
      setError(messageOf(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const now = Date.now();
  return (
    <section class="ws-set-sec" id="ws-set-secrets">
      <h2 class="ws-set-h">Secrets</h2>
      <p class="ws-faint ws-set-note">
        Tokens and passwords of this project, kept by the node and never shown again. A plugin reads
        the ones it names; the agents get only the ones you give them.
      </p>
      {error !== undefined ? (
        <p class="ws-bad" id="ws-secrets-error">
          {error}
        </p>
      ) : null}
      {secrets === undefined ? (
        <p class="ws-faint">Reading the secrets…</p>
      ) : (
        <>
          {secrets.length === 0 ? (
            <p class="ws-faint" id="ws-secrets-none">
              No secret yet.
            </p>
          ) : null}
          {secrets.map((s) => (
            <SecretRow
              key={s.name}
              secret={s}
              now={now}
              busy={busy}
              onSet={(value, expires) =>
                act(() =>
                  api.setSecret(project, {
                    name: s.name,
                    ...(value === undefined ? {} : { value }),
                    ...(expires === undefined ? {} : { expires_at: expires }),
                  }),
                )
              }
              onAgents={(agents) => act(() => api.setSecret(project, { name: s.name, agents }))}
              onRemove={() => act(() => api.removeSecret(project, s.name))}
            />
          ))}
          {adding ? (
            <AddSecret
              busy={busy}
              onCancel={() => setAdding(false)}
              onAdd={async (input) => {
                if (await act(() => api.setSecret(project, input))) setAdding(false);
              }}
            />
          ) : (
            <div>
              <button
                type="button"
                class="ws-btn"
                id="ws-secret-add"
                disabled={busy}
                onClick={() => setAdding(true)}
              >
                Add a secret
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function SecretRow(props: {
  secret: ProjectSecretView;
  now: number;
  busy: boolean;
  /** `expires`: a date, `null` to take it away, `undefined` to keep it. Resolves whether the node took it. */
  onSet(value: string | undefined, expires: number | null | undefined): Promise<boolean>;
  onAgents(agents: boolean): void;
  onRemove(): void;
}) {
  const s = props.secret;
  const [value, setValue] = useState("");
  const [expires, setExpires] = useState("");
  const at = expiryFromInput(expires);
  const badDate = expires.trim() !== "" && at === undefined;
  const state = expiryOf(s, props.now);
  const when = s.set_at === undefined ? "" : new Date(s.set_at).toISOString().slice(0, 10);
  return (
    <div class="ws-srow" data-secret={s.name} data-set={s.set} data-expiry={state}>
      <div class="ws-srow-name">
        <code>{s.name}</code>
      </div>
      <div class="ws-srow-val ws-srow-stack">
        <div class="ws-srow-facts">
          <span class={s.set ? "ws-faint" : "ws-bad"}>
            {!s.set
              ? "not set"
              : s.link === "github"
                ? `the node's GitHub sign-in, linked by ${s.set_by} on ${when}`
                : `set by ${s.set_by} on ${when}`}
          </span>
          {state !== "none" ? (
            <span class={state === "ok" ? "ws-faint" : "ws-bad"} data-expiry-text={state}>
              {expiryText(s, props.now)}
            </span>
          ) : null}
          <span class="ws-faint">used by {usedByText(s.used_by)}</span>
          {s.set ? (
            <label class="ws-faint">
              <input
                type="checkbox"
                checked={s.agents}
                disabled={props.busy}
                onChange={(e) => props.onAgents((e.target as HTMLInputElement).checked)}
              />{" "}
              the agents get it
            </label>
          ) : null}
        </div>
        <div class="ws-srow-edit">
          <input
            {...PLAIN_TEXT}
            type="password"
            class="ws-ap-input ws-set-short"
            autoComplete="new-password"
            aria-label={`New value of ${s.name}`}
            placeholder={s.set ? "new value" : "the value"}
            value={value}
            disabled={props.busy}
            onInput={(e) => setValue((e.target as HTMLInputElement).value)}
          />
          <input
            {...PLAIN_TEXT}
            type="text"
            class="ws-ap-input ws-set-short ws-mono"
            aria-label={`Expiry of ${s.name}`}
            placeholder="expires YYYY-MM-DD"
            value={expires}
            disabled={props.busy}
            onInput={(e) => setExpires((e.target as HTMLInputElement).value)}
          />
          <button
            type="button"
            class="ws-btn"
            disabled={
              props.busy ||
              (value.trim() === "" && at === undefined) ||
              (!s.set && value.trim() === "") ||
              badDate
            }
            title={badDate ? "The expiry is a day, YYYY-MM-DD" : undefined}
            onClick={() => {
              const fresh = value.trim() === "" ? undefined : value.trim();
              // A new value does not keep the expiry of the old one: it has the date typed, or none.
              void props.onSet(fresh, at ?? (fresh === undefined ? undefined : null)).then((ok) => {
                if (!ok) return;
                setValue("");
                setExpires("");
              });
            }}
          >
            {s.set ? "Replace" : "Set"}
          </button>
          {s.set && s.expires_at !== undefined ? (
            <button
              type="button"
              class="ws-btn"
              disabled={props.busy}
              onClick={() => void props.onSet(undefined, null)}
            >
              No expiry
            </button>
          ) : null}
          {s.set ? (
            <button
              type="button"
              class="ws-btn"
              disabled={props.busy}
              onClick={() => {
                if (globalThis.confirm?.(`Remove the secret ${s.name}?`) ?? true) props.onRemove();
              }}
            >
              Remove
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function AddSecret(props: {
  busy: boolean;
  onCancel(): void;
  onAdd(input: { name: string; value: string; agents: boolean; expires_at?: number }): void;
}) {
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [expires, setExpires] = useState("");
  const [agents, setAgents] = useState(false);
  const at = expiryFromInput(expires);
  return (
    <form
      class="ws-srow"
      id="ws-secret-new"
      onSubmit={(e) => {
        e.preventDefault();
        props.onAdd({
          name: name.trim(),
          value: value.trim(),
          agents,
          ...(at === undefined ? {} : { expires_at: at }),
        });
      }}
    >
      <div class="ws-srow-name">
        <input
          {...PLAIN_TEXT}
          class="ws-ap-input ws-mono"
          id="ws-secret-name"
          aria-label="Name"
          placeholder="GITHUB_TOKEN"
          value={name}
          onInput={(e) => setName((e.target as HTMLInputElement).value.toUpperCase())}
        />
      </div>
      <div class="ws-srow-val">
        <input
          {...PLAIN_TEXT}
          type="password"
          class="ws-ap-input ws-set-short"
          id="ws-secret-value"
          autoComplete="new-password"
          aria-label="Value"
          placeholder="the value"
          value={value}
          onInput={(e) => setValue((e.target as HTMLInputElement).value)}
        />
        <input
          {...PLAIN_TEXT}
          class="ws-ap-input ws-set-short ws-mono"
          aria-label="Expiry"
          placeholder="expires YYYY-MM-DD"
          value={expires}
          onInput={(e) => setExpires((e.target as HTMLInputElement).value)}
        />
        <label class="ws-faint">
          <input
            type="checkbox"
            checked={agents}
            onChange={(e) => setAgents((e.target as HTMLInputElement).checked)}
          />{" "}
          the agents get it
        </label>
        <button
          type="submit"
          class="ws-btn primary"
          disabled={
            props.busy ||
            name.trim() === "" ||
            value.trim() === "" ||
            (expires.trim() !== "" && at === undefined)
          }
          title={
            expires.trim() !== "" && at === undefined
              ? "The expiry is a day, YYYY-MM-DD"
              : undefined
          }
        >
          Add
        </button>
        <button type="button" class="ws-btn" disabled={props.busy} onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
