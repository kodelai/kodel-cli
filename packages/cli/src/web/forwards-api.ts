/**
 * The forwarded ports of a project's workspaces as the window reads and acts on them (TASK-WS, `docs/workspaces.md`,
 * "Ports"): a link to open one, closing, sharing and taking a share back are the person's, like `kodel port`.
 */
import { realpathSync } from "node:fs";
import {
  closeForward,
  type ForwardRecord,
  forwardView,
  listForwards,
  makeLoginToken,
  readForward,
  readWorkspaceRecord,
  shareForward,
  unshareForward,
} from "@kodel-ai/local";
import type { ForwardItemView } from "@kodel-ai/node-client";
import { rememberedAddress, webDir } from "./command";
import { forwardOrigin, LOGIN_PATH } from "./forwards";

export interface WebForwards {
  list(): Promise<ForwardItemView[]>;
  /**
   * A one-time link (a minute) that opens it. `local` says it opens as it is, in a browser of the node's machine; else
   * only its path is good, behind a tunnel to the node (the desktop's).
   */
  link(id: string): Promise<{ url: string; local: boolean }>;
  close(id: string): Promise<ForwardItemView>;
  /** A link for anyone, shown once, good until `unshare`. */
  share(id: string): Promise<{ url: string }>;
  unshare(id: string): Promise<ForwardItemView>;
}

export class ForwardRefusal extends Error {
  constructor(
    readonly why: "not_found" | "not_here",
    message: string,
  ) {
    super(message);
  }
}

export function webForwards(root: string, base: string): WebForwards {
  const project = (() => {
    try {
      return realpathSync(root);
    } catch {
      return root;
    }
  })();
  // A workspace record that cannot be read is no proof the port is this project's: leave it out, so one damaged
  // record does not take down the list of every forward.
  const ours = (f: ForwardRecord) => {
    try {
      return readWorkspaceRecord(base, f.workspace)?.project === project;
    } catch {
      return false;
    }
  };
  const one = (id: string): ForwardRecord => {
    const found = readForward(base, id);
    if (found === undefined || !ours(found)) {
      throw new ForwardRefusal("not_found", "There is no such forwarded port in this project.");
    }
    return found;
  };
  const origin = async (id: string): Promise<string> => {
    const address = await rememberedAddress(webDir(base));
    if (address === undefined || new URL(address).protocol !== "http:") {
      throw new ForwardRefusal(
        "not_here",
        "A forwarded port opens on the machine of the node, at its local address.",
      );
    }
    return forwardOrigin(address, id);
  };
  return {
    list: async () => listForwards(base).filter(ours).map(forwardView),
    link: async (id) => {
      one(id);
      const at = await origin(id).catch(() => undefined);
      const token = await makeLoginToken(base, id);
      if (token === undefined) throw new ForwardRefusal("not_found", "This port is not open.");
      return at === undefined
        ? { url: `http://ws-${id}.localhost${LOGIN_PATH}?t=${token}`, local: false }
        : { url: `${at}${LOGIN_PATH}?t=${token}`, local: true };
    },
    close: async (id) => {
      one(id);
      const done = await closeForward(base, id);
      if (done === undefined) throw new ForwardRefusal("not_found", "This port is gone.");
      return forwardView(done);
    },
    share: async (id) => {
      one(id);
      const at = await origin(id);
      const token = await shareForward(base, id);
      if (token === undefined) throw new ForwardRefusal("not_found", "This port is not open.");
      return { url: `${at}${LOGIN_PATH}?s=${token}` };
    },
    unshare: async (id) => {
      one(id);
      const done = await unshareForward(base, id);
      if (done === undefined) throw new ForwardRefusal("not_found", "This port is gone.");
      return forwardView(done);
    },
  };
}
