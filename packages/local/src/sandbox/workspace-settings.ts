/**
 * The sandbox of a folder the node made (TASK-WS): the node's, narrowed by the template's layer pinned on the record
 * of the workspace the folder lies in. A layer that no longer narrows the node's (the person tightened the node)
 * refuses the start rather than widen it.
 */
import { narrowSandbox, type SandboxSettings } from "@kodel-ai/pipeline-core";
import { workspaceOfFolder } from "../workspace-records";

export function workspaceSandboxSettings(
  stateBase: string,
  area: string,
  node: SandboxSettings,
): SandboxSettings {
  const record = workspaceOfFolder(stateBase, area);
  return narrowSandbox(node, record?.sandbox_layer, record?.template);
}
