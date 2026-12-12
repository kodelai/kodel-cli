/**
 * What the screens of a node know about it: who this device is there, its projects, the runs of each and what
 * waits for the person, kept current by the node's event stream. The narrow screens and the workspace of a wide
 * one read the same.
 */
import {
  ApiError,
  type ManagerView,
  type Me,
  type Session,
  type WorkerView,
} from "@kodel-ai/node-client";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { useClient } from "./context";
import { type InboxView, type ProjectView, projectToOpen } from "./projects";

/** The project this device opened last; a page that cannot keep it opens the first one. */
const PROJECT_KEY = "kodel.project";
/** How long after the node stopped answering an empty list of projects reads as the node coming back up. */
const COMING_BACK_MS = 60_000;
function rememberedProject(): string | undefined {
  try {
    return localStorage.getItem(PROJECT_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

export type RunsByProject = ReadonlyMap<string, { sessions: Session[]; proposals: number }>;

/** The sessions started by hand, by project; a project that has none, or cannot say, has no entry. */
export type WorkersByProject = ReadonlyMap<string, WorkerView[]>;

export interface NodeData {
  /** This device in the open project; `undefined` while it is asked, `null` when the device is not paired. */
  me: Me | null | undefined;
  projects: ProjectView[];
  /** The project the client's calls go to. */
  project: string | undefined;
  runs: RunsByProject;
  inbox: InboxView[];
  /**
   * The node's manager sessions (TASK-W6WY), newest first; `undefined` while not read, `null` where the node has
   * none to offer (an older node answers 404).
   */
  managers: ManagerView[] | null | undefined;
  workers: WorkersByProject;
  /** Reads the sessions started by hand in `project` again (after a start, a stop). */
  refreshWorkers(project: string): void;
  /** Whether the node's event stream is open. */
  live: boolean;
  now: number;
  unreachable: boolean;
  noProject: boolean;
  toast: { text: string; ok: boolean; at: number } | undefined;
  /** Opens a project: the calls of the page go to it from now on, and the device remembers it. */
  choose(id: string): void;
  /** Asks the node again who this device is (after pairing, or when it could not be reached). */
  whoami(): void;
  notify(text: string, ok: boolean): void;
}

export function useNodeData(): NodeData {
  const api = useClient();
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  // When the node last stopped answering: an empty answer soon after is the node coming back up (its projects not
  // read yet), not a node with none (a person removed the last one).
  const lostAt = useRef<number | undefined>(undefined);
  const lost = () => {
    lostAt.current = Date.now();
  };
  const [projects, setProjects] = useState<ProjectView[]>([]);
  const [project, setCurrent] = useState<string | undefined>();
  const [runs, setRuns] = useState<RunsByProject>(new Map());
  const [inbox, setInbox] = useState<InboxView[]>([]);
  const [managers, setManagers] = useState<ManagerView[] | null | undefined>();
  const [workers, setWorkers] = useState<WorkersByProject>(new Map());
  const [live, setLive] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [toast, setToast] = useState<NodeData["toast"]>();
  const [unreachable, setUnreachable] = useState(false);
  const [noProject, setNoProject] = useState(false);

  const notify = useCallback((text: string, ok: boolean) => {
    setToast({ text, ok, at: Date.now() });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(undefined), toast.ok ? 3_000 : 6_000);
    return () => clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(tick);
  }, []);

  const choose = useCallback(
    (id: string) => {
      api.setProject(id);
      setCurrent(id);
      try {
        localStorage.setItem(PROJECT_KEY, id);
      } catch {
        // Remembered for this page only.
      }
    },
    [api],
  );

  const whoami = useCallback(() => {
    const nothingToOpen = () => {
      // A node that had a project open and answers with none is coming back up (its projects not read yet): it is
      // asked again, and what was on screen stays.
      if (me && lostAt.current !== undefined && Date.now() - lostAt.current < COMING_BACK_MS) {
        setUnreachable(true);
        return;
      }
      setUnreachable(false);
      setMe(undefined);
      setNoProject(true);
    };
    api
      .projects()
      .then(async (list) => {
        setProjects(list);
        // A node whose every project is broken still answers: the window shows them and why, and lets the person
        // add another, instead of saying the node cannot be reached.
        const id = projectToOpen(list, project ?? rememberedProject());
        if (id === undefined) return nothingToOpen();
        setNoProject(false);
        choose(id);
        try {
          const m = await api.me();
          setUnreachable(false);
          setMe(m);
        } catch (e) {
          // The node answered for the project and refused it (it broke after the list was read): the same. A node
          // that fails (5xx: a proxy before a node that restarts) is not answering yet.
          if (e instanceof ApiError && e.status !== 401 && e.status < 500) return nothingToOpen();
          throw e;
        }
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) setMe(null);
        else {
          lost();
          setUnreachable(true);
        }
      });
  }, [api, project, choose, me]);
  useEffect(whoami, []);

  // The last read asked of each project: an answer to an older one, which may come later, is dropped.
  const workersAsked = useRef(new Map<string, number>());
  const refreshWorkers = useCallback(
    (id: string) => {
      const asked = (workersAsked.current.get(id) ?? 0) + 1;
      workersAsked.current.set(id, asked);
      api
        .workers(id)
        .then((list) => {
          if (workersAsked.current.get(id) !== asked) return;
          setWorkers((old) => {
            const next = new Map(old);
            if (list.length === 0) next.delete(id);
            else next.set(id, list);
            return next;
          });
        })
        // A project that keeps no worktrees, or a node without the Worker mode: no sessions to show.
        .catch(() => undefined);
    },
    [api],
  );

  // The sessions started by hand in every project the node lists.
  const projectIds = projects.map((p) => p.id).join("\n");
  useEffect(() => {
    if (me === null || me === undefined) return;
    for (const p of projects) refreshWorkers(p.id);
  }, [projectIds, me === null || me === undefined]);

  const refreshInbox = useCallback(() => {
    api
      .inbox()
      .then(setInbox)
      .catch(() => undefined);
  }, []);

  // Another project opened: its flags (what this device may do there) and its runs.
  useEffect(() => {
    if (project === undefined || !me) return;
    api
      .me()
      .then(setMe)
      .catch(() => undefined);
    api
      .sessions()
      .then((r) => setRuns((old) => new Map(old).set(project, r)))
      .catch(() => undefined);
  }, [project]);

  // A server that could not be reached is asked again until it answers; a node with no project yet, until one is
  // added (the page has no stream open until then, so nothing else would tell it).
  useEffect(() => {
    if (!unreachable && !noProject) return;
    const t = setInterval(whoami, 3_000);
    return () => clearInterval(t);
  }, [unreachable, noProject, whoami]);

  // The node's stream is the node's, not a project's: it opens once the node answered for this device, also when
  // no project can be opened (none yet, or every one broken), so the window says the node is live and hears when a
  // project comes back or is added.
  const signedIn = (me !== null && me !== undefined) || noProject;
  useEffect(() => {
    if (!signedIn) return;
    refreshInbox();
    api
      .managers()
      .then(setManagers)
      .catch((e) => setManagers(e instanceof ApiError && e.status === 404 ? null : undefined));
    const events = api.nodeEvents({
      open: () => setLive(true),
      error: () => {
        setLive(false);
        lost();
        // A device revoked meanwhile gets the pairing screen, not a stream that keeps failing.
        whoami();
      },
      events: {
        runs: (raw) => {
          const data = JSON.parse(raw) as {
            project: string;
            sessions: Session[];
            proposals: number;
          };
          setRuns((old) =>
            new Map(old).set(data.project, { sessions: data.sessions, proposals: data.proposals }),
          );
          refreshWorkers(data.project);
          setNow(Date.now());
          refreshInbox();
        },
        node: (raw) => {
          const data = JSON.parse(raw) as { projects: ProjectView[] };
          setProjects(data.projects);
          refreshInbox();
        },
        managers: (raw) => {
          const data = JSON.parse(raw) as { managers: ManagerView[] };
          setManagers(data.managers);
        },
      },
    });
    return () => events.close();
  }, [signedIn]);

  return {
    me,
    projects,
    project,
    runs,
    inbox,
    managers,
    workers,
    refreshWorkers,
    live,
    now,
    unreachable,
    noProject,
    toast,
    choose,
    whoami,
    notify,
  };
}
