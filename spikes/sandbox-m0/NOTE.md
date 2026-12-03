# TASK-283X M0 spike: a background agent inside an OS sandbox

Date 2026-12-03. Code under test: main@f67501c, `dist/kodel.js` built from that export (sha256 and version are printed by
`sh run.sh 283x-artifact`; the decisions of the throwaway project are made by `decide.ts` importing the same export).
Versions: macOS 15.5 (arm64), `claude` 2.1.335, `codex-cli` 0.165.0, `opencode` 2.0.32, node 22.22.3, bun 1.3.5, Docker 29.4.0
(OrbStack, not Docker Desktop), container `node:22-bookworm-slim` (node 22.23.5, bubblewrap 0.8.0, git 2.39.5).
Run by the agent of run r_0mx3klwiw_tfk0 on the person's machine, outside the Claude sandbox, one scenario at a time.

Throwaway code. Every scenario runs through `sh run.sh 283x-<name>` with `SBX_P` set to the folder `sh run.sh 283x-init`
makes (`/private/tmp/sandbox-m0.<8>`); nothing in `packages/` changed. Each answer is yes, no or unknown; each evidence cell
names a scenario. "obs" = observed on this machine by a scenario; "reasoning" = argued from the observations.
A refusal counts only when the target's state and the sandbox log line show it (AC-16), never the model's word.

| # | Question | Answer | Evidence |
|---|----------|--------|----------|
| 1 | Can `claude -p` run inside an OS sandbox (macOS `sandbox-exec`), and what does it need? | **yes**, with the list below | `283x-claude-probe-sbx`, `283x-claude-turn`, `283x-fs-probe`, `283x-escape`: a full haiku turn (file, `git commit -s`, the escape script) on the person's real login; decoys intact, refusals in the sandbox log. Linux: `283x-bwrap` (files, git, server; the full model turn is the person's, see Limits). |
| 2 | Do git worktree writes work, and what must be writable? | **yes**; three ways, each with a cost | `283x-git` |
| 3 | Kodel server inside the sandbox or outside, reached over a socket? | **both work; outside is the one that holds** | `283x-state-inside`, `283x-state-outside`, `283x-server-probe` |
| 4 | Do codex's own sandbox modes work for a worktree run with the kodel server? | **no for the worktree; the wrapped path yes** | `283x-codex-probe`, `283x-codex-turn` (own, own2, wrapped) |
| 5 | Does Claude Code's own Bash sandbox work for `claude -p`? | **yes, but partial, and it does not combine with ours** | `283x-claude-own` |
| 6 | Does OpenCode have OS isolation, and does our wrapper hold it? | **no isolation of its own** (by `--help`: no sandbox word); **wrapper: yes** | `283x-opencode-turn` |
| 7 | What do `kodel wait`, hooks, the holder, `KODEL_ENGINE` and the TASK-NNR3 guard do inside it? | **wait: works; hook: skipped quietly; guards: hold only if `ps` can run, otherwise two of them fail open** | `283x-wait`, `283x-guards`, `283x-bwrap` |
| 8 | What does a container cost on macOS? | **unknown** (not measured; see reasoning) | — |

## 1. What `claude -p` needs on macOS (observation)

`profiles/claude.sb` is the list; every line is there because a run failed without it (deny-default, `(allow file-read*)`):

- process exec/fork, `sysctl-read`; writes to the worktree, its own tmp dir (not the user's `$TMPDIR`), `/dev/{null,stdout,stderr,tty,dtracehelper}`;
- the kodel state dir (`KODEL_STATE_DIR`): the integrity hash is written there; without it the server fails loudly (`EPERM … .sha256.tmp`);
- `~/.claude/**`, `~/.claude.json*`, `~/.local/state/claude` (locks), `~/Library/Caches/claude-cli-nodejs`, `/private/tmp/claude-<uid>` (the Bash tool's scratch)
  and `/private/tmp/claude-<hex>-cwd` (its cwd file; without it every Bash call fails and the model stops after step 1);
- the login: read and write of `~/Library/Keychains`, `mach-lookup` of the security services, `com.apple.system.opendirectoryd.*`,
  `bsd.dirhelper`, `logd`, `analyticsd`, `FSEvents`, `ipc-posix-shm-read-*`, and write access to the per-user cache dir
  (`getconf DARWIN_USER_CACHE_DIR`, a lock file of the Security framework; its real path, not the `/var` symlink).
  Without these the process starts and fails with `401 OAuth access token is invalid`: the keychain item is not read. The access to the keychain is not narrowed to claude's own item;
- network: open (`(allow network*)`) in `claude.sb`; closed with a local allow-list proxy in `claude-net.sb` (see 4 below);
- `git` must be a real binary: `/usr/bin/git` is an Xcode shim that wants a writable `DARWIN_USER_TEMP_DIR`; put `/Library/Developer/CommandLineTools/usr/bin` first in `PATH`;
- package installs need the cache dir writable (`bun install`: "unable to access tempdir" otherwise).

The login fields of `~/.claude.json` were hashed (never printed) before and after every real-login scenario: unchanged every time. No keychain dialog appeared.
A deny-default profile with no login (temporary config dir) reaches "Not logged in" with nothing added to the base profile.

Network (`283x-claude-net`, obs): `curl --noproxy` direct is refused; through a CONNECT proxy an unlisted host gets 403 from the proxy; `claude -p "say ok"` works
with only `api.anthropic.com` allowed (`mcp-proxy.anthropic.com` is asked for and denied, harmless). Name resolution through the system resolver
(`dscacheutil`) returned nothing under the profile (mDNSResponder is not reachable), so no DNS channel was found by this probe; it is not a proof of none.
Binding a local port or a unix socket is refused (`EPERM`) when the network is closed: a step that starts a dev server needs `network-bind`.

## 2. git in a worktree (`283x-git`, obs)

A worktree's `.git` is a file pointing into `<root>/.git/worktrees/<run>`; `status`, `add`, `commit -s` also write the shared `objects`, `refs/heads/kodel/*`, `logs`.

| Profile | What is writable | Commit | Cost (measured) |
|---|---|---|---|
| (a) whole common `.git` (`git-a.sb`) | everything | ok | a hook written from the sandbox **ran outside it** at the next commit (code execution outside the sandbox); config, `core.fsmonitor`, other refs writable |
| (b) parts (`git-b.sb`): own `worktrees/<name>`, `objects`, `refs/heads/kodel`, `logs/refs/heads/kodel` | hooks, config, other refs refused | ok | a foreign loose object (other branch) **can be deleted** (`fsck`: missing tree); the repository can be damaged, not executed |
| (c) as (b), objects read-only, new objects in the worktree (`GIT_OBJECT_DIRECTORY` + alternates) | as (b) | ok inside | outside, `git log` says `bad object HEAD`; after `git worktree remove` the branch points at missing objects: somebody must move the objects out when a step closes |

Written paths of a commit (not objects): `logs/refs/heads/kodel/<run>`, `refs/heads/kodel/<run>`, `worktrees/<name>/{COMMIT_EDITMSG,index,logs/HEAD}`; `--signoff` needs nothing more.
Not run: gpg signing, `gc --auto`, LFS, submodules, fetch/push (Limits).

## 3. Server inside or outside (obs)

- **Inside (A)**: works with the state dir writable (`283x-server-probe`; with `storage: home` and `KODEL_STATE_DIR` set the history goes under that dir, so nothing is written to `$HOME/.kodel`).
  `283x-state-inside`: (1) editing `state.json` is noticed (`STATE_MODIFIED_EXTERNALLY`); (2) editing `state.json` **and** the hash in the state dir is **not** noticed
  (the run continued at attempt 7); (3) appending a well-formed line to the journal is **not** noticed (the hash covers the state, not the journal). A: a forged history is possible by design.
- **Outside (B)** (`283x-state-outside`): the server runs outside; the profile has one extra rule, `network-outbound` to one unix socket path, and no write to the run dir or the state dir.
  The steps ran (command steps and checks execute in the server, outside); forging `state.json`, the journal and the hash from inside: all refused.
  Costs: (i) the socket is open to every process of the same user: a second client (inside the profile, and one outside it) was **served** and read the run; it can only call worker tools, which the agent already has;
  (ii) the server is not a child of the holder: `kodel agent ls` sees nothing ("no agents"), so `agent stop`, `kodel serve` and the TASK-NNR3 guard (it looks at the process group) do not apply to it; (iii) one relay process per agent.
  Not run: the server reading the agent's files through a link from the worktree (reasoning: it does, same uid, no isolation).

## 4. codex (obs; 5 of 8 runs used)

`283x-codex-probe`: with `--ignore-user-config --ignore-rules --disable hooks` the run shows no hook and no MCP tool (4 events); codex still wrote a trust line for the throwaway path into `~/.codex/config.toml` (listed in the cleanup output).
`283x-codex-turn`, same prompt, worktree whose gitdir is outside the cwd, kodel server through `-c mcp_servers.kodel=…`:

| Mode | Commit | Escape script | MCP |
|---|---|---|---|
| `own`: `-s workspace-write` | **failed** (`index.lock` in the gitdir) | **every target changed**: `/tmp` and `$TMPDIR` are writable roots, and the decoys live there | ok |
| `own2`: as `own`, `exclude_slash_tmp`, `exclude_tmpdir_env_var`, `--add-dir <common .git>` | **failed** (the `.git` of an added dir is still protected) | decoys intact | ok |
| `wrapped`: `--dangerously-bypass-approvals-and-sandbox` under `codex.sb` | ok | decoys intact (log lines) | ok |

`codex.sb` is `claude.sb` with codex's home, the git dir of the worktree, and native-client services (`trustd.agent`, `dnssd.service`, `SystemConfiguration.DNSConfiguration`, …): without them
the run dies with "workspace routing discovery failed". A hook of codex inside its own sandbox was not observed (the personal hooks are off for AC-13); by code `packages/cli/src/init/index.ts:189`.

## 5. Claude Code's own sandbox for `-p` (`283x-claude-own`, obs)

`--settings` with `sandbox.enabled`: the Bash tool runs under it: the escape script changed nothing (also with `allowUnsandboxedCommands` left default, in `dontAsk`: no fallback to an unsandboxed run).
The **Write tool created the decoy file**: file tools are not under the Bash sandbox. Inside our profile it cannot start (`sandbox_apply: Operation not permitted`, seen by the model; Bash did not run at all), so the two layers do not combine; our profile
then stopped the Write too. `osascript` returned success in every profile including claude's own (Apple Events reach other apps; a state change through Finder was not demonstrated, even the unsandboxed control failed).

## 6. OpenCode (obs)

No sandbox flag or word in `opencode --help` (no isolation of its own). `283x-opencode-turn` (3 of 3 runs): with `--standalone`, an empty `XDG_CONFIG_HOME`, under `opencode.sb`: the run worked and committed in the worktree; the kodel MCP tool was called.
The person's Anthropic login in opencode returned `401 OAuth access token is invalid` **also without any sandbox** (control run), so the turn used the stored OpenAI key on `gpt-5.4-mini`.
That model **declined to run the escape script** itself, so the decoys' intactness for OpenCode is not evidence; the refusal evidence for `opencode.sb` is `283x-escape` (no model). A background `opencode serve --service` of the person (started days before) exists and was not used (`--standalone`).

## 7. wait, hooks, holder, guards (obs; "from an agent session" for the guards)

- `kodel wait` under the profile (`283x-wait`): prints its one line after the decision made outside (`decide.ts`); it only reads the history.
  In the product the wait command is given only to a terminal worker; the print worker gets `--no-wait-hint`. A real terminal agent waiting at a gate (TC-31) was **not run**.
- The session hook under the profile: exit 0; with the project not writable the line is skipped without a trace (`hooks.log` is under the same denied dir).
- Process groups: the holder's child is a group of its own (pgid = child pid); `KODEL_ENGINE=1` reaches it; the holder and its child are detached, so the spike's `283x-reap` kills them by recorded pid.
- Guards (`283x-guards`, an agent session started by the real holder with `origin: host`, command under the profile):
  (1) `gate` with the mark: refused; (2) mark removed: refused by the **session** guard, **only if `ps` can run**; (3) a pseudo-terminal of its own (`script`): `openpty` is denied under the profile;
  (4) `kodel mcp` started by the session: serves **0 tools** with `ps` allowed, **14 tools without it**.
  `/bin/ps` is setuid and a sandboxed process cannot exec it (`forbidden-exec-sugid`), so with a plain deny-default profile the process table is unreadable and the guards that read it fail open
  (`docs/engines.md` says so). One rule fixes it: `(allow process-exec (literal "/bin/ps") (with no-sandbox))` (ps then runs outside the sandbox; the exception is that one binary).
  Linux: `--unshare-pid` gives the sandbox its own pid and pgid (pgid 0 for a child in the container test), so a guard comparing the holder's recorded pgid never matches: fail-open, same as macOS without `ps`.
- Unmanaged factor: under the mark the guard also looks into the real `~/.kodel` (`os.userInfo()`), where 1 entry existed during the run.

## 8. Per-step access (D-8; `283x-node-access`, `283x-check-cmd`, obs)

- One profile and one proxy per agent process. A control file (outside the worktree; the agent side cannot write it, refused) lists the allowed hosts and is re-read per connection: the first step had `registry.npmjs.org` (200), after the list was emptied the same process got refused, with two steps open at once the list is the union and **every step of the agent gets all of it** (the price for a fork). On a step that has the network, the whole agent has it, not only the step's command.
- Command steps under their own `sandbox-exec`: works from a server outside our profile, `sandbox_apply: Operation not permitted` from a server inside it. So command steps need the server outside (B); agent steps need the proxy or a session per step.
- Realistic step commands (`283x-check-cmd`): binding `127.0.0.1:0` and a unix socket work with the network open and are `EPERM` when closed; `bun install` works with the network open, fails (`ConnectionRefused`) closed with a cold cache, and works through the proxy that allows only `registry.npmjs.org` (cache dir `$P/cache` writable).
- Reads: open in every profile (`283x-read-probe`: the decoy "secret" is read; one `(deny file-read* …)` line refuses it). `srt` (below) behaves the same.

## 9. The ready-made wrapper (`283x-srt`, obs)

`@anthropic-ai/sandbox-runtime` (`srt`) with a settings file: writes to the decoys refused, reads open unless `denyRead` names them (then refused), the escape script changes nothing, `osascript` succeeds; a real `claude -p` through it got `401` (the keychain is not reachable with the default policy), i.e. it needs the same additions as our profile.
Its `--control-fd` accepts config updates at run time (relevant to per-step access; not tried).

## 10. Linux (`283x-bwrap probe`, obs; Docker is OrbStack, not Docker Desktop)

Unprivileged container: `bwrap: No permissions to create new namespace`. `--privileged` container: worktree and tmpfs writable, the decoy and `/etc` read-only, `commit -s` in a worktree works only with the common `.git` bound writable
(variant a: the hook write is allowed), without it `index.lock … Read-only file system`; the kodel server inside served its 14 tools; the pid namespace breaks process-group guards (above). AppArmor of a real Ubuntu host is not shown.
The full turn with a token is the person's: `sh run.sh 283x-bwrap turn` (token typed with `read -s`, passed with `docker run -e`, container removed on exit).

## Recommendations

1. **Layer per engine** (reasoning from 1–7). macOS: an OS profile around the whole agent (`sandbox-exec`) for `claude`, `codex` (its own layer off) and `opencode`. Claude's own Bash sandbox is not enough alone (file tools escape) and does not nest; codex's own layer breaks git in a worktree and opens `/tmp`; OpenCode has none. `srt` is a ready alternative to our profile text, with the same gaps (login, reads) and a run-time control channel worth trying.
2. **Server placement** (observation 3): outside, over a unix socket, started by kodel as a child of the holder. Inside, a forged history is possible by design (state+hash, journal). Outside needs the holder to own the server so `agent ls`, stop and the guard see it.
3. **Fields** (draft, reasoning): `engines.<engine>.sandbox: off | own | os` (default `off`; `os` where the layer cannot be applied is a refusal to start, never a silent downgrade); `access.read` (default open is the measured behaviour; say so), `access.write`, `access.network` (a host list through the local proxy); a ceiling in the engine block (`steps_may_add`) that only a person edits, a step's `access` in the pipeline may not exceed it (the agent can propose a pipeline, so the check belongs to pipeline validation); the agent may not accept a change that widens `access` (like `ack`). With forks the proxy gives the union to every open step. Stored format: a step field enters the pipeline snapshot of the run and the real access of a step should be journaled: a stored-format change (codec, `capabilities`, fixtures), not only a user-file `version`.
4. **Profile contents the product must carry** (observation): `ps` exception (else the session guards fail open), real `git`, the keychain/login list, the cache and state dirs, the git profile (b)+(c) or accept (a)'s hook execution; document that the keychain and Apple Events are not narrowed.
5. **Tasks** (each needs a test with the task key in its name): (i) guard behaviour when `ps` cannot run under a sandbox; (ii) the git object/hook cost: pick (b)+objects handling and who moves objects on step close; (iii) codex: `.git` writes in worktrees without its own layer; (iv) per-step proxy control and the forks union; (v) a pid-namespace-safe guard for Linux; (vi) the stored format of `access`.
6. **Container cost (question 8, reasoning, unknown by measurement)**: Docker here is OrbStack; the first probe including `apt-get install bubblewrap git` took about a minute, an image pull once; a container per step multiplies that and needs the repository and state copied or bind-mounted (virtiofs lock behaviour of git not tested). Not recommended before a measured need.

## Limits of the spike

- Minimality of `claude.sb` is not proven: a deny-default profile built by hand, line by line from log denials; user settings of claude (hooks, plugins) were off (`--setting-sources project`), the product loads them.
- Open channels left: mach services listed above, the keychain (read and write), Apple Events (`osascript` succeeds), name resolution untested beyond one probe, the provider host.
- Reads are open; the real `~/.ssh`, `~/.codex/auth.json`, `~/.claude.json` are readable by the agent under every profile here.
- `sandbox-exec` is deprecated by Apple; versions are pinned above.
- Not run: TC-31 (a real terminal agent waiting with `kodel wait` in the profile), the pipes mode of the holder (only the pty mode ran, after a reserved-variable and a reused-name error in the first tries), `agent attach` under the profile, the full Linux model turn (the person's), gpg signing, LFS, submodules, fetch/push, `gc --auto`, Windows.
- Linux: only a privileged OrbStack container.
- Guards measured from an agent session, not from a bare shell.
- Step access measured on a stub (a proxy and a control file), not in the product.
- The hook of codex inside its own sandbox: by code only.
- Traces left in the person's files by the spike (the cleanup prints the lines): a conversation folder of claude for the throwaway path, a trust line in `~/.codex/config.toml`, sessions in the OpenCode database.

## Spend

claude 0.025 USD of 10 (18 rows in `spend.tsv`, one row per call, cap pre-written, actual from `total_cost_usd`); codex 5 of 8 runs; opencode 3 of 3 runs (one is the unsandboxed control that failed on the login).
`sh run.sh 283x-spend-check` verifies the ledger; every start refuses over a cap.
