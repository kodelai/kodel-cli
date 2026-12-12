/** @jsxImportSource preact */
/**
 * The frame of every settings screen (`docs/ui.md`): a menu on the left with the open project's sections and the
 * node's, and one section beside it. Where the screen is narrow, the menu is a strip of its sections above.
 */
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { useClient, usePlatform } from "./context";
import { Picker } from "./picker";
import { type MenuItem, nodeSections, PROJECT_SECTIONS } from "./settings-menu";
import { settingsHash } from "./workspace-model";

export interface SettingsWhere {
  /** The project whose sections the menu shows; none on a node with no project. */
  project?: string;
  /** Every project of the node, to switch between. */
  projects: string[];
  scope: "project" | "node";
  section: string;
}

export function SettingsFrame(props: SettingsWhere & { children: ComponentChildren }) {
  const api = useClient();
  const platform = usePlatform();
  const { project } = props;
  const [flags, setFlags] = useState<Record<string, true>>({});
  // Whether the node updates its own kodel (`--self-update`): only then is its section listed.
  const [selfUpdate, setSelfUpdate] = useState(false);
  useEffect(() => {
    let live = true;
    api.node().then(
      (n) => live && setSelfUpdate(n.self_update !== undefined),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);

  // A dot beside a section that needs the person: a task source that does not work, GitHub not connected.
  useEffect(() => {
    let live = true;
    const next: Record<string, true> = {};
    const asks: Promise<unknown>[] = [];
    if (project !== undefined)
      asks.push(
        api.pluginDoctor(project).then(
          (d) => {
            if (!d.ok) next["project:sources"] = true;
          },
          () => undefined,
        ),
      );
    asks.push(
      api.nodeSettings().then(
        (s) => {
          if (s.github.available && !s.github.connected) next["node:github"] = true;
        },
        () => undefined,
      ),
    );
    void Promise.all(asks).then(() => live && setFlags(next));
    return () => {
      live = false;
    };
  }, [project, props.section]);

  const node = platform.nodeName ?? "This node";
  const item = <T extends string>(
    scope: "project" | "node",
    s: MenuItem<T>,
    href: string,
  ): ComponentChildren => {
    const current = props.scope === scope && props.section === s.id;
    return (
      <a
        key={`${scope}:${s.id}`}
        class={`ws-cfg-item${s.id === "remove" ? " danger" : ""}`}
        href={href}
        data-section={`${scope}:${s.id}`}
        aria-current={current ? "page" : undefined}
      >
        <span>{s.label}</span>
        {flags[`${scope}:${s.id}`] ? <span class="ws-cfg-flag" title="Needs you" /> : null}
      </a>
    );
  };

  return (
    <div class="ws-view ws-cfg-box" id="ws-settings-frame" data-scope={props.scope}>
      <div class="ws-cfg">
        <nav class="ws-cfg-nav" aria-label="Settings">
          {project !== undefined ? (
            <div class="ws-cfg-group" data-group="project">
              <div class="ws-cfg-gh">
                Project<span class="ws-cfg-short">{project}</span>
              </div>
              {props.projects.length > 1 ? (
                <Picker
                  class="ws-cfg-pick"
                  id="ws-cfg-project"
                  label="Project"
                  value={project}
                  options={props.projects.map((p) => ({ value: p, label: p }))}
                  onChange={(p) => {
                    location.hash = settingsHash(
                      p,
                      props.scope === "project" ? props.section : undefined,
                    );
                  }}
                />
              ) : (
                <div class="ws-cfg-name">{project}</div>
              )}
              <div class="ws-cfg-items">
                {PROJECT_SECTIONS.map((s) => item("project", s, settingsHash(project, s.id)))}
              </div>
            </div>
          ) : null}
          <div class="ws-cfg-group" data-group="node">
            <div class="ws-cfg-gh">
              Node<span class="ws-cfg-short">{node}</span>
            </div>
            <div class="ws-cfg-name">{node}</div>
            <div class="ws-cfg-items">
              {nodeSections(platform.nodeSettings !== undefined, selfUpdate).map((s) =>
                item("node", s, `#/node/${s.id}`),
              )}
            </div>
          </div>
        </nav>
        <div class="ws-cfg-main">
          <div class="ws-set">{props.children}</div>
        </div>
      </div>
    </div>
  );
}

/** The title of a section, a line under it, and its actions on the right. */
export function SectionHead(props: { title: string; lead?: string; children?: ComponentChildren }) {
  return (
    <header class="ws-cfg-head">
      <div>
        <h2 class="ws-set-h">{props.title}</h2>
        {props.lead ? <p class="ws-cfg-lead">{props.lead}</p> : null}
      </div>
      {props.children ? <div class="ws-set-acts">{props.children}</div> : null}
    </header>
  );
}

/** A hint behind an (i) next to a setting's name: shown on hover and on focus, so it takes no room until asked for. */
export function InfoTip(props: { tip: string }) {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: the hint opens on focus as well as on hover
    <span class="ws-info" tabIndex={0} role="note" aria-label={props.tip} data-tip={props.tip}>
      i
    </span>
  );
}
