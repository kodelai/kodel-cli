# Fixtures of the policies of task sources

Golden files of the node's record of the policies of a project's task sources
(`<state base>/trust/<project folder>/_policies.json`, `docs/plugins.md`, "Policies"), one directory per `v`. The
record is machine-local state, not history: one codec in `packages/pipeline-core/src/plugins/policies.ts`, whose
`decode` ignores unknown optional fields of a known `v` and refuses a newer `v` with "upgrade kodel", and whose
`encode` writes every field or refuses. `packages/pipeline-core/test/ghpol-autostart.test.ts` opens the file here and
writes it back as it was read.

`v1/_policies.json` was written by the real `setSourcePolicies` of `@kodel-ai/local` (not by hand): the local
source's `autostart` set from a terminal, and a GitHub source's three policies set from a paired device (a neutral
device id). The times are fixed.
