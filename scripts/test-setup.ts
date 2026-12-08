// Runs before every test file. Trusted state hashes go to a throwaway directory, so running the
// tests never writes into the real ~/.local/state.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The node's workspaces go beside the state base (TASK-WS): a folder of their own, so they are thrown away with it.
process.env.KODEL_STATE_DIR ??= join(mkdtempSync(join(tmpdir(), "kodel-test-state-")), "state");

// Inside Claude Code the shell has the id of the developer's own session. A host built without an environment of its
// own reads this process's, and would go looking for that session's log: tests never see it.
delete process.env.CLAUDE_CODE_SESSION_ID;

// The node's default sandbox is `disk` (TASK-M4CA). A test that starts agents would nest it inside the sandbox the
// tests may already run in; the tests of the sandbox set their own mode.
process.env.KODEL_SANDBOX ??= "none";
