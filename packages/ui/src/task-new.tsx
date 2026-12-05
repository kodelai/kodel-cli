/** @jsxImportSource preact */
/**
 * A new task, in the middle of the workspace (`#/task-new`): its project, title, what should be done and priority.
 * Once created it waits on the board until it is started.
 */
import { useState } from "preact/hooks";
import { useClient } from "./context";
import type { NodeData } from "./node-data";
import { Picker } from "./picker";
import { isServed } from "./projects";
import { PLAIN_TEXT } from "./prompt";

const PRIORITIES = [
  { value: "", label: "Default" },
  { value: "high", label: "High" },
  { value: "normal", label: "Normal" },
  { value: "low", label: "Low" },
] as const;

export function NewTaskScreen(props: { data: NodeData; project?: string }) {
  const { data } = props;
  const api = useClient();
  const served = data.projects.filter(isServed).map((p) => p.id);
  const [project, setProject] = useState(props.project ?? data.project ?? served[0]);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [priority, setPriority] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const back = () => {
    location.hash = "#/";
  };
  const create = async () => {
    if (title.trim() === "" || project === undefined || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      // The client writes to the open project: open the chosen one first.
      if (project !== data.project) data.choose(project);
      const key = await api.createTask({
        title: title.trim(),
        ...(body.trim() === "" ? {} : { body }),
        ...(priority === "" ? {} : { priority }),
      });
      data.notify(`Created ${key}`, true);
      back();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <div class="ws-view ws-ap-place" id="ws-task-new">
      <form
        class="ws-ap ws-tn"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <div class="ws-ap-top">
          <h1>New task</h1>
          <p class="ws-faint">It waits on the board until it is started.</p>
        </div>
        {served.length > 1 ? (
          <div class="ws-ap-field">
            <span class="ws-ap-lbl">Project</span>
            <Picker
              id="ws-tn-project"
              value={project}
              label="Project"
              options={served.map((id) => ({ value: id, label: id }))}
              onChange={setProject}
            />
          </div>
        ) : null}
        <label class="ws-ap-field">
          <span class="ws-ap-lbl">Title</span>
          <input
            {...PLAIN_TEXT}
            id="ws-tn-title"
            class="ws-ap-input"
            value={title}
            placeholder="Add a discount code to the cart"
            // biome-ignore lint/a11y/noAutofocus: the screen is opened to type a task
            autoFocus
            onInput={(e) => setTitle((e.target as HTMLInputElement).value)}
          />
        </label>
        <label class="ws-ap-field">
          <span class="ws-ap-lbl">What should be done</span>
          <textarea
            id="ws-tn-body"
            class="ws-ap-input ws-tn-body"
            value={body}
            rows={7}
            placeholder="The goal, the constraints, how to know it is done. Optional."
            onInput={(e) => setBody((e.target as HTMLTextAreaElement).value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void create();
              }
            }}
          />
        </label>
        <div class="ws-ap-field">
          <span class="ws-ap-lbl">Priority</span>
          <fieldset class="ws-seg" aria-label="Priority">
            {PRIORITIES.map((p) => (
              <button
                key={p.value}
                type="button"
                data-priority={p.value || "default"}
                aria-pressed={priority === p.value}
                onClick={() => setPriority(p.value)}
              >
                {p.label}
              </button>
            ))}
          </fieldset>
        </div>
        {error ? (
          <p class="ws-bad" id="ws-tn-error">
            {error}
          </p>
        ) : null}
        <div class="ws-ap-acts">
          <span class="ws-faint ws-tn-note">
            <code>kodel daemon</code> starts it on its own only after{" "}
            <code>kodel task approve</code>.
          </span>
          <span class="ws-tn-btns">
            <button type="button" class="ws-btn" onClick={back}>
              Cancel
            </button>
            <button
              type="submit"
              class="ws-btn primary"
              id="ws-tn-create"
              disabled={busy || title.trim() === "" || project === undefined}
            >
              {busy ? "Creating…" : "Create"}
            </button>
          </span>
        </div>
      </form>
    </div>
  );
}
