# Record fixtures of `kodel daemon`

Golden files of the node's record (`<state base>/daemon/<uid>.json`), one directory per `v` (the "daemon formats"
family). The record is machine-local state, not history: one codec in `packages/pipeline-core/src/node/record.ts`,
whose `decode` ignores unknown optional fields of a known `v` and refuses a newer `v` with "upgrade kodel".
`packages/pipeline-core/test/node-record.test.ts` opens every file here and writes it back as it was read.

`v1/daemon.json` is taken from a real node by `scripts/take-daemon-fixture.mjs` (`bun run build && node
scripts/take-daemon-fixture.mjs`; it needs a port): throwaway projects in each state the loop writes (`active`,
`off`, `error`, `missing`), with neutral values for what would name the machine: `pid` (`4242`) and its identity,
the project paths (`/kodel-fixture/code/...`), `state_base` (`/kodel-fixture/state`), the port and the build.
The file added with TASK-JEGN was written by the real `acquireNodeRecord` and `write` of `@kodel-ai/local` with the
states and reason texts the loop writes, because that change was made where no port could be opened; the script
takes it again from a running node.
