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

/** The names withheld from an agent that works in `cwd` (all of them when `cwd` is not known). */
export function withheldIn(cwd: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const [name, under] of withheld) {
    const passed =
      cwd !== undefined &&
      under.some((root) => cwd === root || cwd.startsWith(root.endsWith("/") ? root : `${root}/`));
    if (!passed) out.add(name);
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
  for (const [key, value] of Object.entries(specEnv ?? {})) {
    if (!key.startsWith("KODEL_")) env[key] = value;
  }
  env.KODEL_ENGINE = "1";
  return env;
}
