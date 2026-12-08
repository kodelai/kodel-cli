/**
 * The pure parts of plugins (TASK-PC62, docs/plans/plugin_design.md): the manifest, the JSON Schema
 * subset of options, the protocol messages and the trust record. Exposed as the
 * `@kodel-ai/pipeline-core/plugins` subpath; it imports no `node:` module.
 */

export type * from "./api";
export * from "./manifest";
export * from "./options-schema";
export * from "./policies";
export * from "./protocol";
export * from "./trust";
export * from "./versions";
