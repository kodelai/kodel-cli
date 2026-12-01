/**
 * Entry of the holder processes of the tests of sdk sessions: the local entry, with the scripted engine adapter
 * under every engine name (`intermediate <json launch>` or `holder`). Not exported: it runs at import.
 */
import { holderMain, intermediateMain } from "@kodel-ai/local";
import { fakeEngineAdapters } from "./fake-engine-adapter";

const [, , role, arg] = process.argv;
if (role === "intermediate") {
  intermediateMain(JSON.parse(arg ?? "{}") as { exec: string; args: string[] });
  process.exit(0);
} else if (role === "holder") {
  process.exit(await holderMain({ engines: fakeEngineAdapters }));
}
