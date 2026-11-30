/**
 * Entry of the holder processes of the CLI's tests of sdk sessions: the local entry with the real engine adapters of
 * this build (`sdkEngineAdapters`), as `kodel session-holder` runs it. Not a test: it runs at import.
 */
import { holderMain, intermediateMain } from "@kodel-ai/local";
import { sdkEngineAdapters } from "../src/engine-adapters";

const [, , role, arg] = process.argv;
if (role === "intermediate") {
  intermediateMain(JSON.parse(arg ?? "{}") as { exec: string; args: string[] });
  process.exit(0);
} else if (role === "holder") {
  process.exit(await holderMain({ engines: sdkEngineAdapters() }));
}
