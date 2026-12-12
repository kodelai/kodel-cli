/**
 * The version of the node's API, the one source for the node that serves it and for every client that checks it. Every
 * answer of a node carries it as `Kodel-Api`, and its paths start with `/v<version>`; a path of another version is
 * `404 unknown_api_version` (`docs/web.md`). A client that gets another version, or none, says so before it shows a
 * screen. Kodel Server, once it serves this API, answers with the same header.
 */
export const NODE_API_VERSION = "1";
/** The header every answer of a node carries, lower case as `Headers.get` takes it. */
export const NODE_API_HEADER = "kodel-api";
