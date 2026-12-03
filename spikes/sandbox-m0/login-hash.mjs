// TASK-283X: a hash of only the login fields of ~/.claude.json (values are never printed or stored).
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const j = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".claude.json"), "utf8"));
const pick = { oauthAccount: j.oauthAccount ?? null, userID: j.userID ?? null };
console.log(createHash("sha256").update(JSON.stringify(pick)).digest("hex").slice(0, 12));
