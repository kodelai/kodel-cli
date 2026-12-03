/** What the screen of adding a project says, apart from the screen (`add-project.tsx`). */
import type { ProjectCheck } from "@kodel-ai/node-client";

/** What the node will do to the folder, in words; empty when it adds it as it is. */
export function preparationOf(check: ProjectCheck): string[] {
  const steps: string[] = [];
  if (check.init?.git) steps.push("make it a git repository (git init)");
  if (check.init?.kodel) steps.push("write a basic .kodel/config.yaml");
  return steps;
}

/** The folder name a clone takes when none is given: the last part of the address, without `.git`. */
export function cloneName(url: string): string {
  const tail = url
    .trim()
    .replace(/[/\\]+$/, "")
    .split(/[/:]/)
    .pop();
  return (tail ?? "").replace(/\.git$/i, "");
}
