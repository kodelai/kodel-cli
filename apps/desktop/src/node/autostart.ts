/**
 * When the window starts the node by itself: only on its first look at the node, and only when nothing answered
 * then. A node that answered at first and went away later was stopped by someone (`kodel daemon stop`, a crash the
 * person should see), so it is not started again behind their back; the window offers a button instead.
 */
export class AutoStart {
  private first = true;

  /** Whether the check that found the node `kind` starts it. Only the first check of the window may. */
  take(kind: string, canStart: boolean): boolean {
    const first = this.first;
    this.first = false;
    return first && canStart && kind === "unreachable";
  }
}
