/**
 * The environment of a session child. No inherited `KODEL_*` passes (a switch meant for kodel must not
 * reach a program that may run its own kodel), the window variables of the starter's terminal are dropped,
 * and `KODEL_ENGINE=1` is forced so every human-only command refuses inside a session.
 * `engineEnv` (a run's step) is a separate function and its output is unchanged.
 */
const WINDOW_VARS = [
  /^VSCODE_/,
  /^TMUX/,
  /^KITTY_WINDOW_ID$/,
  /^TERM_PROGRAM/,
  /^ITERM_/,
  /^WEZTERM_/,
  /^STY$/,
];

/**
 * The variables of trusted plugins (TASK-PC62, docs/plans/plugin_design.md, decision 3): only a plugin's
 * process gets them, never an agent this process starts. A name is passed on only under a folder whose
 * source lists it in `pass_env` (the project's root); anywhere else, or where the folder is not known,
 * it is withheld. The node fills this as it opens its projects; nothing else does.
 */
const withheld = new Map<string, string[]>();

/** Replace the withheld variables: each name with the project folders where it is passed on. */
export function setWithheldVariables(
  rules: readonly { name: string; passUnder: readonly string[] }[],
): void {
  withheld.clear();
  for (const r of rules) {
    const under = withheld.get(r.name) ?? [];
    withheld.set(r.name, [...under, ...r.passUnder]);
  }
}

const inside = (cwd: string, root: string) =>
  cwd === root || cwd.startsWith(root.endsWith("/") ? root : `${root}/`);

/** The names withheld from an agent that works in `cwd` (all of them when `cwd` is not known). */
export function withheldIn(cwd: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const [name, under] of withheld) {
    const passed = cwd !== undefined && under.some((root) => inside(cwd, root));
    if (!passed) out.add(name);
  }
  return out;
}

/**
 * The values of the names a project passes on (`pass_env` of a plugin source, TASK-PSBC): the plugin's secret
 * store, else the node's environment, given to an agent that works under that project's root and to no other. A
 * value set in the window reaches the agents without touching the node's environment, and an agent started with an
 * environment of its own (a worker) gets it too. The node fills this with the withheld names; nothing else does.
 */
const supplied = new Map<string, { root: string; value: string }[]>();

export function setSuppliedVariables(
  values: readonly { name: string; root: string; value: string }[],
): void {
  supplied.clear();
  for (const v of values) {
    if (v.name.startsWith("KODEL_") || v.value === "") continue;
    supplied.set(v.name, [...(supplied.get(v.name) ?? []), { root: v.root, value: v.value }]);
  }
}

/** The passed-on values for an agent that works in `cwd`; none when `cwd` is not known. */
export function suppliedIn(cwd: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (cwd === undefined) return out;
  for (const [name, places] of supplied) {
    // The deepest root wins: a project inside another one passes its own value.
    const found = places
      .filter((p) => inside(cwd, p.root))
      .sort((a, b) => b.root.length - a.root.length)[0];
    if (found !== undefined) out[name] = found.value;
  }
  return out;
}

export function sessionEnv(
  specEnv: Record<string, string> | undefined,
  inherit: boolean,
  base: Record<string, string | undefined> = process.env,
  cwd?: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  const drop = withheldIn(cwd);
  if (inherit) {
    for (const [key, value] of Object.entries(base)) {
      if (value === undefined || key.startsWith("KODEL_")) continue;
      if (WINDOW_VARS.some((re) => re.test(key))) continue;
      if (drop.has(key)) continue;
      env[key] = value;
    }
  }
  Object.assign(env, suppliedIn(cwd));
  for (const [key, value] of Object.entries(specEnv ?? {})) {
    if (!key.startsWith("KODEL_")) env[key] = value;
  }
  env.KODEL_ENGINE = "1";
  return env;
}
