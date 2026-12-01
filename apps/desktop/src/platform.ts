/**
 * What the shared screens may ask of the desktop (`Platform` of `@kodel-ai/ui`). Every member does nothing yet:
 * system notifications and a terminal of the app's own come with their own work, which fills these in.
 */
import type { Platform } from "@kodel-ai/ui";

export const DESKTOP_PLATFORM: Platform = {
  notify() {},
  openInTerminal() {},
};
