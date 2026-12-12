# The sandbox of the agents

A node (`kodel daemon`) starts agents and runs commands for them. Since TASK-M4CA it starts them in a **sandbox**: an
agent's engine, the commands and checks of a run that a background agent works, every command a manager runs in a
working copy, and the program of a stdio connector (TASK-YX58, `docs/connectors.md`), in a folder of its own. The sandbox was ported from the runner of Kodel Server.

What the sandbox does is the person's choice, on the machine that runs the agents: the `executor.sandbox` block of the
node's registry (`<state base>/projects.yaml`, `docs/daemon.md`). An agent never chooses it, and nothing in a project or a
pipeline changes it.

```yaml
executor:
  max_agents: 4
  sandbox:
    mode: disk                  # none | disk | docker; disk when the block is absent
    read_paths: [~/tools]       # optional: opened read-only to every sandboxed process
    write_paths: [~/.cache/go]  # optional: opened read-write (a shared cache)
    docker:                     # required with mode: docker
      image: kodel/agent:1      # the image every area runs in
      memory: 4g                # optional, default 4g (swap equal to it)
      pids: 1024                # optional, default 1024
      cpus: 2                   # optional, default 2
```

`KODEL_SANDBOX=none|disk|docker` in the node's environment overrides the mode for that process (a test, a person trying a
mode once); `kodel agent doctor` says when it does.

## The image of `docker`

`images/agent/Dockerfile` is the reference image: Node 22 on Debian, git, ripgrep, and the three engines at the
versions kodel was checked with. A project adds its own toolchain on top of it (`FROM`). Build it on the node's
machine and name it in the registry:

```bash
docker build -t kodel/agent:1 images/agent
```

The container of an area lives as long as the last session that works in it (a run's agent and a session started in
its worktree share one): each session's holder takes a lease of the area (`<state base>/sandbox/leases/`), and the
container is removed with the last live lease. Its files are the mounted folders and stay.

## Leftovers

A holder or a node that dies leaves things behind. The node sweeps them every ten minutes, whatever the mode is now,
and says in its log what it removed:

- a private home whose area is gone (a home with no marker yet is left alone for an hour: it may be being made);
- a container of this node that no live session holds and that runs nothing but its sleep loop, or that stopped (a
  running one whose processes cannot be read is kept; a lease of a holder that is gone does not count);
- an env file of `docker exec` older than a minute (it holds the engine's tokens).

## The modes

| | `none` | `disk` | `docker` |
|---|---|---|---|
| Backend | none | macOS Seatbelt (`sandbox-exec`), Linux bubblewrap (`bwrap`) | one container per working copy |
| File system | the node's rights | isolated (below) | isolated, root read-only |
| Network | open | open | open |
| Processes and resources | not isolated | not isolated | `--pids-limit`, `--memory`, `--cpus`, no capability |
| Engines | all | claude, codex, opencode | claude, codex, opencode (the image's; codex's and opencode's own port inside the container is reached through a relay of the image's node) |

**Fail closed.** A mode whose backend does not work on the machine (macOS inside another sandbox, Linux without
bubblewrap or without user namespaces, Docker that does not answer, an image that is not there) is never replaced by
`none`: the start is refused with the reason and what to do, and `kodel agent doctor` says it first.

## What `disk` opens

| | read | write |
|---|---|---|
| The working copy (the area): the run's worktree, a session's, or the main checkout of a run that has none | yes | yes |
| A private home, `<state base>/sandbox/homes/<area>-<hash>` (`HOME`, `TMPDIR`, the XDG folders, and `CLAUDE_CODE_TMPDIR`: claude keeps its own temp files in `/tmp/claude-<uid>` otherwise, which is closed, and its Bash tool fails) | yes | yes |
| The main checkout of a worktree | yes | no; of its `.git` only what a commit from the worktree writes: the objects, the worktree's own folder (but for its `commondir`, `gitdir` and `config.worktree`), and the run's branch (below) |
| The area's `.git` file, when the area is a linked worktree | yes | no |
| `.git/hooks`, `.git/config`, `.git/commondir` and `.git/config.worktree` of a main checkout that is the area, and the same of the git folders of its submodules (`.git/modules/…`) | yes | no (on Linux a missing `commondir` or `config.worktree` stays open, below) |
| A workspace of clones (`docs/workspaces.md`): its own folder | yes | no; each clone of its record is written, but for the `config`, `hooks`, `info`, `objects/info`, `commondir` and `config.worktree` of the clone's `.git` |
| The folders of the programs on `PATH` that lie in the home folder, and what their links point to (`~/.local/bin/claude` → `~/.local/share/claude/versions/…`) | yes | no |
| `read_paths`, `write_paths` | yes | `write_paths` |
| The engine's own sign-in folder in the state base (below), for its engine only | yes | yes |
| **The person's home folder** | no | no |
| **The state base** (`~/.kodel`): the registry, `node.sock`, the runs and their records, the tasks, `trust/`, `verified/`, `secrets/` | no | no |
| The working folder of a plugin developed on the node, `<state base>/plugins/dev/<id>`, when it is the area (below) | yes | yes |
| Every other unix socket (an SSH agent, `/var/run/docker.sock`), but name resolution and syslog | no | no |
| Anything else of the machine (system folders, `/tmp` on macOS) | yes | no |

On macOS the profile also closes `lsopen` (starting an app through LaunchServices, which runs outside the sandbox),
launchd jobs (`launchctl submit` or `bootstrap` would make a job that launchd starts outside the sandbox), Apple
Events, the pasteboard and the terminals of the person (`/dev/ttys*`). On Linux the sandbox holds only the system
folders and the opened ones: the rest of the file system is not there at all. It also has a PID namespace of its own
with a fresh `/proc` (the host's `/proc` is never mounted: through `/proc/<pid>/root`, `cwd` and `environ` of another
process of the user it would open every folder the mounts close), an IPC and a UTS namespace of its own, and a new
session, so it has no controlling terminal to push keystrokes into (`TIOCSTI`). A host where bubblewrap cannot make a
PID namespace with its own `/proc` is refused for `disk`.

**A read-only path stays where it is.** Closing `.git/config` is not enough if the folder that holds it can be moved:
`mv .git .git-old; mkdir .git; echo … > .git/config` would put the agent's configuration where the node and the
person's git read it. So every folder between a writable folder and a read-only path in it, that writable folder
included (the area, a clone, its `.git`, `.git/objects`), keeps its own entry: it cannot be renamed, removed or
replaced, while what is inside stays writable. Seatbelt closes the entry itself (a `literal` rule); bubblewrap and
docker mount each such folder on itself, and a mount point cannot be renamed. (Across mounts `mv` copies and removes
instead: the agent may remove what is not a mount point, as it may anyway, but nothing it plants is read.) On Linux a
read-only path that is a link is not mounted at all: the mount would follow it to whatever it names.

**What a mount cannot close.** A mount needs a file to mount: a `commondir` or `config.worktree` that is not there
cannot be kept from being made on Linux and under `docker` (git reads an empty or unreadable one as an error, so the
node cannot put one there either). Seatbelt closes the path whether it exists or not. So on Linux an agent working in
the main checkout (no worktree) or in a clone can still make `.git/commondir` and send the person's own git, later, to
a configuration it wrote; the node's own reads of a workspace are pinned to the record's folders (`docs/workspaces.md`).

**The run's branch.** Seatbelt opens the files of the run's branch one by one: its ref, the ref's lock and its log. A
bind mount cannot (git renames the lock onto the ref, and a file mounted on its own cannot be replaced), so on Linux and
under `docker` the folders of the branch are opened (`refs/heads/kodel`, `logs/refs/heads/kodel`) and every other entry
in them is mounted read-only again: the branches of the other runs stay closed. A branch made after the start is not:
mounts are fixed when the sandbox starts, so it stays writable to that sandbox, and an agent there can make new
branches in that folder. One of the branch's files that the agent replaced with a link or a folder closes the branch at
the next start rather than open what the link names.

**Files the agent writes are read with care.** The area's `.git` file, the worktree's `HEAD`, `gitdir` and the marker of
a private home are read without following a link and without waiting: a link in their place is read as nothing, and a
FIFO would otherwise hold the node's thread forever.

The folders of git are found from what an agent of the area can write (the area's `.git` file, the worktree's own
folder in the main checkout), so none of it is trusted to name a folder: the worktree's folder must be
`<checkout>/.git/worktrees/<name>` and point back at this area, its `commondir` is not read, the branch must be a plain
name under `refs/heads`, and every folder opened stays inside the main checkout's `.git` once links are resolved.
Anything else opens nothing of git. (Before this, a `.git` file the agent rewrote opened the folder it named at the
next start, `~/.ssh` included.)

A folder the node made for a run or a session has a record of the node (`docs/workspaces.md`), and then git is opened
from the record, not from the folder: the worktree's folder and the branch the node wrote down when it made the
folder. A `.git` file that no longer leads to the record's folder refuses the start, and an agent that moves `HEAD` to
another branch still commits only to its own. A project in a subfolder of its repository works in that subfolder of
the worktree and gets the git of the worktree it lies in (read from the folder, a subfolder has no `.git`, and a commit
from it failed). The folder's own checks above stay for the main checkout and for folders made before records.

A workspace made from a template (`docs/workspaces.md`) has the node's sandbox narrowed by the template's layer
(`executor.sandbox.templates.<slug>`): never a weaker mode, more resources or a folder outside
`executor.sandbox.workspace_paths`.

A person's folder in `read_paths` or `write_paths` may not be `/`, the home folder, the state base or a folder that holds
it; the registry with such a folder is refused when the agent starts.

## The working folder of a plugin

One exception (TASK-YX58): a plugin developed on the node (`docs/plugins.md`, "Developing a plugin on the node") has
its working folder in the state base, `<state base>/plugins/dev/<id>`, so that the node keeps one folder of the
person's home rather than several. That folder may be an area, and it is the only folder of the state base that may:

- exactly `plugins/dev/<id>` with a plugin's id, as its canonical path: not `plugins/dev` itself, not a folder inside
  one, not a link that leads elsewhere (it is judged where it leads, and refused there);
- the rest of the state base stays closed to it as to any area: the plugin's repository (`plugins/repos/`), its
  accepted copies (`plugins/versions/`), the records of acceptance and trust (`trust/`), `secrets/`, the registry,
  `node.sock`, and the working folders of the other plugins;
- on macOS the names in `plugins/dev` are seen (the parent of an area is listable, above), not their files.

Why it holds: what the session writes there is only ever a candidate. Nothing in it runs outside the sandbox until a
person accepted it as a version, and the acceptance pins the exact tree it was shown. kodel's git never reads a
`.git` from the folder (the repository is kept apart), so nothing written there runs with the node's rights.

## kodel's server outside the sandbox

The worker's MCP server (`kodel mcp --role worker`) is no longer started by the engine. The session's holder starts it,
outside the sandbox, and serves it over Streamable HTTP on a loopback port (`docker`: the address of the host on the
containers' network, reached as `host.docker.internal`), with a token made for that session. The engine reaches it by
its own config: claude by `--mcp-config` with `type: http`, codex by `mcp_servers.kodel.url` and
`bearer_token_env_var`, opencode by a `remote` server. The token reaches the engine in its environment
(`KODEL_MCP_TOKEN`), never in its argv. The endpoint refuses a request without the token, from a page (`Origin`) or for
another host name.

So the records of a run are written by kodel, outside the agent's reach: an agent in the sandbox cannot forge its
run's state or journal, and Principle 1 holds on the file system too. The token gives what the agent already has: the
tools of its own session. Every sdk session gets its server this way, in `none` too.

## Signing engines in for the sandbox

An agent in the sandbox cannot read the person's home, where the engines keep their sign-in. Each engine signs in once
on the machine for the sandbox, into a folder of its own in the state base, `<state base>/engines/<engine>`:

```bash
kodel agent login claude      # runs `claude setup-token`, then keeps the token you paste (mode 0600)
kodel agent login codex       # `codex login` with CODEX_HOME in that folder
kodel agent login opencode    # `opencode auth login` with its data folder there
```

claude's sign-in on macOS is a keychain item named after its config folder: the person's own cannot be lent without
copying a token that rotates, which would sign the person out. The long-lived token of `claude setup-token` is given to
the engine in its environment (`CLAUDE_CODE_OAUTH_TOKEN`) by the launcher; claude's own folder stays the private home's.
A provider's key in the node's environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`) signs an engine in as well. The
launcher refuses a sandboxed start of claude or codex that has neither, and names the command. `kodel agent login` is a
person's command: it refuses inside an agent's session.

## What the sandbox does not hold

- **The network.** `disk` and `docker` leave it open: an agent reaches the internet and every port of the loopback,
  the node's own port 4317 included (it answers only a paired device or a token). Its own MCP endpoint answers its own
  token only.
- **Processes.** Under `disk` on macOS an agent sees and may signal the processes of the user; on Linux only its own
  (a PID namespace of its own); under `docker` only its container's.
- **A stop's grace period on Linux.** The node stops a start with `SIGTERM` to its process group, then `SIGKILL`. Under
  bubblewrap the sandboxed processes are in a session of their own, so only `bwrap` receives the `SIGTERM`; it dies, and
  `--die-with-parent` kills the whole PID namespace. The tree still ends, but an engine or a check gets no `SIGTERM` to
  clean up first.
- **Docker and the engines of one area.** The container of an area mounts the sign-in folder of the engine that
  started it and no other engine's. A command with no engine (a check, a manager's command) runs in the container its
  area's engine made, and so reaches that engine's sign-in. A second engine in the same area is refused while another
  process's session holds the container: replacing the container would stop the first engine.
- **Its own sign-in.** The engine and the agent inside it share a process environment and a folder: an agent can read
  the token or the sign-in file of its own engine, and every agent of that engine on the machine uses the same one.
- **Other working copies of the same project** are readable under `disk` (they lie in the main checkout, which is
  opened read-only); another project in the home folder is not.
- **Terminal and print workers.** A sandbox other than `none` runs sdk agents only (`worker: sdk`, the default): a start
  of a `terminal` or `print` worker is refused with the reason, because its engine would start kodel's server itself,
  inside the sandbox.
- **Manager sessions of the node** are not sandboxed yet; the commands they run in a working copy are.
- **A stop under `docker`** reaches the processes of a start by a mark in their environment; one that wiped its
  environment escapes it, and ends with the container.

## Pushing with the node's token

A run's commit is pushed with the node's token (`docs/code-host.md`) without reading anything of the run's repository but
its objects: its config, the worktree's `commondir` and `config.worktree`, even its `.git` pointer, are the agent's to
write, and a proxy, a CA, a TLS switch or a rewrite of the address there would hand the token over. So the commit is
pushed from an empty bare repository of the node's that borrows the run's objects (`objects/info/alternates`), with the
person's own git setup and hooks, submodules and `ext::` turned off. A push without a token still runs git in the
worktree with that hardening, and so still takes `core.sshCommand` or a credential helper from the worktree's config.

## What the person sees

`kodel agent doctor` says the mode, its backend or why it does not work, and for each engine whether it is signed in for
the sandbox. A start that the sandbox refuses says why in the agent's failure, as any failed start does.

## Tests

`m4ca_*` tests (decision TASK-M4CA): the policy, the Seatbelt profile and the bubblewrap argv, the registry block
(`packages/local/test/sandbox-policy.test.ts`); the attack suite of Kodel Server on the real backend, each attack with a
positive control (`packages/local/test/sandbox-attacks.test.ts`: the home's keys, the registry, `node.sock`, another
project, writes outside, links, unix sockets, a planted `.git` pointer, a moved `HEAD` (`tws_*`), another run's branch and the links that would open one, a swapped
`.git` folder and the pointers of a worktree (`review_left_*`); the loopback stays open by design); the docker argv and a real container
(`packages/local/test/sandbox-docker.test.ts`); the leases of an area (`packages/local/test/sandbox-leases.test.ts`); the MCP endpoint of the holder (`packages/cli/test/mcp-bridge.test.ts`);
the launcher (`packages/cli/test/sdk-launcher.test.ts`); `kodel agent login` (`packages/cli/test/agent-login.test.ts`);
an sdk worker under `disk` on the built binary (`tests/e2e/sandbox-worker.test.ts`); and the working folder of a plugin
as an area, its policy and its attacks (`packages/local/test/plugin-dev-sandbox.test.ts`, TASK-YX58). The real backends skip with the
reason where they cannot run; `KODEL_REQUIRE_SANDBOX=1` and `KODEL_REQUIRE_DOCKER=1` make a skip a failure. Every other
test runs with `KODEL_SANDBOX=none` (`scripts/test-setup.ts`).

The decision is refuted if a sandboxed agent or command reads a file of the person's home or the state base, writes
outside what this page opens, connects to `node.sock`, or starts with the backend unavailable.
