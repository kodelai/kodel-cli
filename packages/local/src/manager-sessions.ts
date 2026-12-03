import { mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  type SessionAdapter,
  SessionError,
  type SessionListEntry,
  type SessionSpec,
  type StartResult,
} from "@kodel-ai/pipeline-core";
import { ensurePrivateDir, type SessionPlaceInput } from "./session-paths";
import type { PipesSessionAdapter, StartOptions } from "./session-pipes";

/**
 * Where the manager sessions of the node live (TASK-JEGN stage 4): an empty folder in the state base, used as
 * the "checkout" of `sessionPlace`, so the records, the name markers and the sockets follow the same rules as
 * those of a project and no other code learns a second layout.
 */
export const MANAGER_HOME_DIR = "manager-home";

/** The name of a conversation with a manager: `km-<n>`, the same for every session of the conversation. */
export const MANAGER_NAME_PATTERN = /^km-[1-9][0-9]{0,8}$/;
/** The prefix no session of a project may take (a name is looked up in both places). */
export const MANAGER_NAME_PREFIX = "km-";

export const isManagerName = (name: string): boolean => MANAGER_NAME_PATTERN.test(name);
export const startsLikeManagerName = (name: string): boolean =>
  name.toLowerCase().startsWith(MANAGER_NAME_PREFIX);

/** The input of `sessionPlace` for the manager sessions of the node whose state base is `base`. */
export const managerPlaceInput = (base: string, uid?: number): SessionPlaceInput => {
  // The key of a place is made from the real path of its root, which differs from the spelling until the folder
  // exists (macOS: /var vs /private/var). The real path of the nearest folder that exists, with the rest as it is,
  // is the same before and after the folder is made, and nothing is created by a mere look.
  const root = join(realOfNearest(base), MANAGER_HOME_DIR);
  return { base, root, ...(uid === undefined ? {} : { uid }) };
};

const realOfNearest = (path: string): string => {
  const rest: string[] = [];
  let at = path;
  for (let hops = 0; hops < 64; hops++) {
    try {
      return join(realpathSync.native(at), ...rest.reverse());
    } catch {
      const up = dirname(at);
      if (up === at) break;
      rest.push(basename(at));
      at = up;
    }
  }
  return path;
};

/** The folder a manager session runs in: empty, private, created on first use. */
export const ensureManagerHome = (base: string): string => {
  const root = managerPlaceInput(base).root;
  mkdirSync(base, { recursive: true, mode: 0o700 });
  ensurePrivateDir(root);
  return root;
};

const nameNumber = (name: string | undefined): number | undefined => {
  if (name === undefined || !isManagerName(name)) return undefined;
  return Number.parseInt(name.slice(MANAGER_NAME_PREFIX.length), 10);
};

/**
 * Starts the first session of a conversation under the next free name `km-<n>`. Two starts at once get
 * different names: a name is taken exclusively by the start that writes its marker, the other tries the next.
 */
export async function startManagerSession(
  adapter: SessionAdapter & {
    start(spec: SessionSpec, options?: StartOptions): Promise<StartResult>;
  },
  spec: Omit<SessionSpec, "name">,
): Promise<StartResult> {
  const taken = (await adapter.list()).map((row) => nameNumber(row.name) ?? 0);
  for (let n = Math.max(0, ...taken) + 1, tries = 0; tries < 50; n++, tries++) {
    try {
      return await adapter.start({ ...spec, name: `${MANAGER_NAME_PREFIX}${n}` });
    } catch (error) {
      if (error instanceof SessionError && error.code === "NAME_TAKEN") continue;
      throw error;
    }
  }
  throw new SessionError(
    "NAME_TAKEN",
    "no free manager name: remove finished ones (kodel agent rm)",
  );
}

/** A listed session with the place it lives in. */
export type PlacedEntry = SessionListEntry & { manager?: true };

/**
 * The sessions of a project and those of the managers of the node as one adapter for `kodel agent`:
 * `list` has both (the manager ones marked), an id goes to the place that has it, a name to the one that
 * lists it, a new session is always the project's and may not take a `km-` name. `rm` removes from the tail of a
 * conversation only.
 */
export function withManagerSessions<A extends PipesSessionAdapter>(project: A, manager: A): A {
  const placeOf = async (id: string): Promise<A> => {
    const rows = await manager.list();
    return rows.some((row) => row.id === id) ? manager : project;
  };
  const wrapped = Object.create(project) as A;
  const methods = [
    "status",
    "wait",
    "tail",
    "stop",
    "attach",
    "attachable",
    "send",
    "interrupt",
    "subscribe",
    "feed",
    "nativeLaunch",
  ] as const;
  for (const method of methods) {
    (wrapped as unknown as Record<string, unknown>)[method] = async (
      id: string,
      ...rest: unknown[]
    ) => {
      const place = await placeOf(id);
      const fn = (place as unknown as Record<string, (...a: unknown[]) => unknown>)[method];
      if (typeof fn !== "function")
        throw new SessionError("UNSUPPORTED", `${method} is not supported`);
      return fn.call(place, id, ...rest);
    };
  }
  wrapped.list = async (filter) => {
    const [mine, managers] = await Promise.all([project.list(filter), manager.list(filter)]);
    const marked: PlacedEntry[] = managers.map((row) => ({ ...row, manager: true as const }));
    return [...mine, ...marked];
  };
  wrapped.start = async (spec, options) => {
    if (spec.name !== undefined && startsLikeManagerName(spec.name)) {
      const clash = (await manager.list()).find((row) => row.name === spec.name?.toLowerCase());
      throw new SessionError(
        "SPEC_INVALID",
        `the name ${spec.name} is reserved for manager sessions of the node${clash ? ` (${clash.id} has it)` : ""}`,
      );
    }
    return project.start(spec, options);
  };
  wrapped.remove = async (id) => {
    const place = await placeOf(id);
    if (place === manager) {
      const later = (await manager.list()).find((row) => row.agent?.resumes === id);
      if (later) {
        throw new SessionError(
          "UNSUPPORTED",
          `${id} is continued by ${later.id}: remove the later sessions first`,
        );
      }
    }
    return place.remove(id);
  };
  return wrapped;
}
