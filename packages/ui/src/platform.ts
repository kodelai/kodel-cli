/**
 * What a screen may ask of the place it runs in, beyond the node it talks to. The web UI has none of it; the
 * desktop app fills it in (system notifications, a terminal of its own). Every member is optional: a screen
 * shows a control only where the platform has it.
 */
export interface Platform {
  /** Tells the person something waits, outside the page (a system notification). */
  notify?(note: { title: string; body: string; runId?: string }): void;
  /** Opens a person's terminal on the run's agent, as `kodel agent attach` does. */
  openInTerminal?(target: { runId: string; agent: string }): void;
}

/** The web UI's platform: the browser itself, nothing more. */
export const WEB_PLATFORM: Platform = {};
