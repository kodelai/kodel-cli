/**
 * The unix socket of the node (`<state base>/run/node.sock`, TASK-JEGN): the way in for the desktop app and
 * other clients on the machine of the person who runs the node. The folder is the state base's `run/`, which
 * must be a real directory of this user with mode 0700; the socket is 0600. Whoever can open it is taken for the
 * person (`docs/daemon.md`, "Local sign-in"), so nothing here goes past what the modes say: a folder that is not
 * ours, or is open to others, is never changed, and the sign-in is off instead.
 *
 * The bind never throws for a reason of the machine (a path too long, no permission, a read-only disk, a socket
 * of another process): it answers why, and the node goes on without the sign-in.
 */
import { chmodSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import type { Server } from "node:net";
import { join } from "node:path";
import { probeSocket, type SocketConnect, socketDirProblem } from "./session-socket";

export const NODE_SOCKET_NAME = "node.sock";

/** The longest path a unix socket takes, in bytes, with the closing NUL left out: 103 on macOS, 107 elsewhere. */
export const socketPathLimit = (platform: NodeJS.Platform): number =>
  platform === "darwin" ? 103 : 107;

export interface NodeSocketPlace {
  dir: string;
  path: string;
}

export const nodeSocketPlace = (base: string): NodeSocketPlace => {
  const dir = join(base, "run");
  return { dir, path: join(dir, NODE_SOCKET_NAME) };
};

export type NodeSocketBound =
  | { ok: true; path: string; close(): void }
  | { ok: false; reason: string };

export interface NodeSocketOptions {
  base: string;
  /** The user the folder and the socket must belong to; this process's by default. */
  uid?: number;
  platform?: NodeJS.Platform;
  /** For tests: the probe of a leftover socket. */
  connect?: SocketConnect;
}

const currentUid = (): number => process.getuid?.() ?? -1;

const listenOn = (server: Server, path: string): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });

/**
 * Makes `server` listen on the node's socket. A leftover socket nobody listens on is replaced; one that
 * answers, and a file that is no socket, stay where they are and the sign-in is off.
 */
export async function bindNodeSocket(
  server: Server,
  options: NodeSocketOptions,
): Promise<NodeSocketBound> {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return { ok: false, reason: "there are no unix sockets on Windows" };
  const uid = options.uid ?? currentUid();
  const { dir, path } = nodeSocketPlace(options.base);
  const bytes = Buffer.byteLength(path);
  const limit = socketPathLimit(platform);
  if (bytes > limit) {
    return {
      ok: false,
      reason: `${path} is too long for a unix socket (${bytes} bytes, at most ${limit}): set KODEL_STATE_DIR to a shorter folder`,
    };
  }
  try {
    // Only a missing folder is made; one that exists is judged as it is, never changed.
    try {
      lstatSync(dir);
    } catch {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const problem = socketDirProblem(dir, uid);
    if (problem !== undefined) return { ok: false, reason: problem };
    const leftover = await probeSocket(path, options.connect);
    if (leftover === "stale") rmSync(path, { force: true });
    else if (leftover === "live") {
      return { ok: false, reason: `another process listens on ${path}` };
    } else if (leftover === "not_socket") {
      return { ok: false, reason: `${path} is in the way and is not a socket` };
    } else if (leftover === "unknown") {
      return { ok: false, reason: `${path} is there and cannot be told from a live socket` };
    }
    await listenOn(server, path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const why = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: `cannot listen on ${path}${code === undefined ? "" : ` (${code})`}: ${why}`,
    };
  }
  // The folder is 0700, so the moment between the bind and the chmod is not open to another user.
  let made: { ino: bigint; ctimeNs: bigint };
  try {
    chmodSync(path, 0o600);
    const info = lstatSync(path, { bigint: true });
    made = { ino: info.ino, ctimeNs: info.ctimeNs };
  } catch (error) {
    server.close();
    rmSync(path, { force: true });
    return {
      ok: false,
      reason: `cannot make ${path} private: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  let closed = false;
  return {
    ok: true,
    path,
    close() {
      if (closed) return;
      closed = true;
      // Only the file this bind made: a node that took the path over since has its own. The inode alone is not
      // told apart (a freed one is given out again at once), so the time it was made goes with it.
      try {
        const info = lstatSync(path, { bigint: true });
        if (info.isSocket() && info.ino === made.ino && info.ctimeNs === made.ctimeNs) {
          rmSync(path, { force: true });
        }
      } catch {
        // already gone
      }
    },
  };
}
