/**
 * A clone from the window (`docs/web.md`, `POST /v1/projects/clone`; `docs/daemon.md`, "Connect GitHub"): the node's
 * projects folder and `~`, the secret a token is kept under, an ssh address given with a token, and the node's own
 * sign-in to GitHub by the device flow, against a fake GitHub. No test here reaches the real GitHub.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  githubCredentialFile,
  readGitHubCredential,
  readRegistry,
  writeGitHubCredential,
} from "@kodel-ai/local";
import {
  folderFor,
  repositoryName,
  splitFolder,
  sshAsHttps,
  tokenSecretName,
} from "@kodel-ai/node-client";
import { redactText, setKnownSecrets } from "@kodel-ai/pipeline-core";
import { filterRepos } from "../../ui/src/add-project-model";
import {
  createGitHubAccount,
  type GitHubOptions,
  githubClientId,
  KODEL_GITHUB_APP_CLIENT_ID,
} from "../src/node/github";
import { createNodeAdmin, type GitAnswer, type GitRun } from "../src/node/project-admin";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebRequest, type WebResponse } from "../src/web/handler";
import { nodePlugins, refreshWithheldVariables } from "../src/web/plugins";
import { sourceOf } from "./web-source";

let base: string;
let home: string;
let work: string;
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "kodel-clone-base-")));
  home = await realpath(await mkdtemp(join(tmpdir(), "kodel-clone-home-")));
  work = await realpath(await mkdtemp(join(tmpdir(), "kodel-clone-work-")));
});
afterEach(async () => {
  setKnownSecrets([]);
  for (const d of [base, home, work]) await rm(d, { recursive: true, force: true });
});

const TOKEN = "gho_UNIQUEGITHUBTOKEN0123456789";
const WEB = "https://github.example";
const API = "https://api.github.example";

type Seen = { args: string[]; cwd: string; env?: Record<string, string> };

/** A git that "clones" by making the folder it names last, and keeps what it was given. */
const cloningGit =
  (seen: Seen[]): GitRun =>
  async (args, cwd, _timeout, env): Promise<GitAnswer> => {
    seen.push({ args, cwd, ...(env === undefined ? {} : { env }) });
    if (args.includes("clone")) await mkdir(join(cwd, args[args.length - 1] ?? "x"));
    return { kind: "exit", code: 0, stdout: "", stderr: "" };
  };

interface FakeGitHub {
  fetch: typeof fetch;
  calls: { url: string; body: string; auth?: string }[];
}

/**
 * GitHub as the node sees it: the device code, the answers of the token endpoint in turn, the user, and pages of
 * repositories (each a list and the `Link` of the next page).
 */
function fakeGitHub(script: {
  device?: { status: number; body: unknown };
  polls?: unknown[];
  login?: string;
  pages?: { items: unknown[]; next?: string }[];
  reposStatus?: number;
}): FakeGitHub {
  const calls: FakeGitHub["calls"] = [];
  const polls = [...(script.polls ?? [])];
  let page = 0;
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  const fake = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url,
      body: typeof init?.body === "string" ? init.body : "",
      ...(headers.authorization === undefined ? {} : { auth: headers.authorization }),
    });
    if (url === `${WEB}/login/device/code`) {
      const d = script.device ?? {
        status: 200,
        body: {
          device_code: "dev-code-1",
          user_code: "WDJB-MJHT",
          verification_uri: `${WEB}/login/device`,
          expires_in: 900,
          interval: 5,
        },
      };
      return json(d.status, d.body);
    }
    if (url === `${WEB}/login/oauth/access_token`) {
      return json(200, polls.shift() ?? { error: "authorization_pending" });
    }
    if (url === `${API}/user`) return json(200, { login: script.login ?? "octo" });
    if (url.startsWith(`${API}/user/repos`) || url.startsWith(`${API}/next`)) {
      if (script.reposStatus !== undefined) return json(script.reposStatus, { message: "x" });
      const p = script.pages?.[page++] ?? { items: [] };
      return json(200, p.items, p.next ? { link: `<${p.next}>; rel="next"` } : {});
    }
    return json(404, { message: "Not Found" });
  };
  return { fetch: fake as typeof fetch, calls };
}

function account(gh: FakeGitHub, over: Partial<GitHubOptions> = {}) {
  const slept: number[] = [];
  let clock = 1_000_000;
  const github = createGitHubAccount({
    base,
    clientId: async () => "Iv1.0123456789abcdef",
    fetch: gh.fetch,
    web: WEB,
    api: API,
    now: () => clock,
    sleep: async (ms) => {
      slept.push(ms);
      clock += ms;
    },
    ...over,
  });
  return { github, slept, advance: (ms: number) => (clock += ms) };
}

const repo = (owner: string, name: string, extra: Record<string, unknown> = {}) => ({
  full_name: `${owner}/${name}`,
  name,
  owner: { login: owner },
  private: false,
  description: null,
  clone_url: `${WEB}/${owner}/${name}.git`,
  updated_at: "2026-12-01T00:00:00Z",
  ...extra,
});

describe("the address of a repository", () => {
  test("t_clone_derives_the_folder_name_and_the_secret_name_from_the_address", () => {
    expect(repositoryName("https://github.com/Tyurin23/kodel-demo-shop.git")).toBe(
      "kodel-demo-shop",
    );
    expect(repositoryName("git@github.com:Tyurin23/kodel-demo-shop.git")).toBe("kodel-demo-shop");
    expect(repositoryName("")).toBe("");
    expect(tokenSecretName("https://github.com/o/r")).toBe("GITHUB_TOKEN");
    expect(tokenSecretName("git@github.com:o/r.git")).toBe("GITHUB_TOKEN");
    expect(tokenSecretName("https://GitLab.com/g/sub/r.git")).toBe("GITLAB_TOKEN");
    expect(tokenSecretName("ssh://git@gitlab.com/g/r.git")).toBe("GITLAB_TOKEN");
    expect(tokenSecretName("https://git.example.org/o/r.git")).toBe("GIT_TOKEN");
    expect(tokenSecretName("https://github.com.evil.example/o/r")).toBe("GIT_TOKEN");
  });

  test("t_clone_converts_an_ssh_address_to_https", () => {
    expect(sshAsHttps("git@github.com:Tyurin23/kodel-demo-shop.git")).toBe(
      "https://github.com/Tyurin23/kodel-demo-shop.git",
    );
    expect(sshAsHttps("git@github.com:owner/repo")).toBe("https://github.com/owner/repo.git");
    expect(sshAsHttps("ssh://git@gitlab.com:2222/group/sub/app.git")).toBe(
      "https://gitlab.com/group/sub/app.git",
    );
    expect(sshAsHttps("ssh://host.example/owner/repo/")).toBe(
      "https://host.example/owner/repo.git",
    );
    expect(sshAsHttps("https://github.com/o/r.git")).toBeUndefined();
    expect(sshAsHttps("git@github.com:../etc/passwd")).toBeUndefined();
    expect(sshAsHttps("git@github.com:/abs/path")).toBeUndefined();
  });

  test("t_clone_splits_and_joins_the_folder", () => {
    expect(folderFor("~/Projects", "x")).toBe("~/Projects/x");
    expect(folderFor("~/Projects/", "x")).toBe("~/Projects/x");
    expect(folderFor("C:\\code", "x")).toBe("C:\\code\\x");
    expect(splitFolder("~/Projects/kodel-demo-shop")).toEqual({
      parent: "~/Projects",
      name: "kodel-demo-shop",
    });
    expect(splitFolder("/srv/app/")).toEqual({ parent: "/srv", name: "app" });
    expect(splitFolder("/app")).toEqual({ parent: "/", name: "app" });
    expect(splitFolder("C:\\app")).toEqual({ parent: "C:\\", name: "app" });
  });

  test("t_clone_filters_the_repositories_by_every_word", () => {
    const repos = [
      { ...repo("a", "shop"), owner: "a", description: "Demo shop" },
      { ...repo("b", "kodel-cli"), owner: "b" },
    ].map((r) => ({
      full_name: r.full_name,
      name: r.name,
      owner: "x",
      private: false,
      clone_url: r.clone_url,
      ...(typeof r.description === "string" ? { description: r.description } : {}),
    }));
    expect(filterRepos(repos, "").length).toBe(2);
    expect(filterRepos(repos, "DEMO").map((r) => r.name)).toEqual(["shop"]);
    expect(filterRepos(repos, "b/ cli").map((r) => r.name)).toEqual(["kodel-cli"]);
    expect(filterRepos(repos, "nothing")).toEqual([]);
  });
});

describe("the projects folder and ~", () => {
  test("t_clone_default_folder_is_projects_in_the_node_home_and_can_be_changed", async () => {
    const admin = createNodeAdmin({ base, home, environment: {} });
    const first = await admin.nodeSettings();
    expect(first).toMatchObject({
      ok: true,
      settings: {
        projects_folder: "~/Projects",
        projects_folder_path: join(home, "Projects"),
        projects_folder_default: true,
      },
    });
    const set = await admin.setNodeSettings({ projects_folder: "~/code" });
    expect(set).toMatchObject({
      ok: true,
      settings: { projects_folder: "~/code", projects_folder_default: false },
    });
    expect((await readRegistry(base)).projects_folder).toBe("~/code");
    for (const bad of ["relative/dir", "~other/x", "a\u0007b"]) {
      expect([bad, await admin.setNodeSettings({ projects_folder: bad })]).toMatchObject([
        bad,
        { ok: false, status: 422, code: "path_not_usable" },
      ]);
    }
    const reset = await admin.setNodeSettings({ projects_folder: null });
    expect(reset).toMatchObject({ ok: true, settings: { projects_folder_default: true } });
    expect((await readRegistry(base)).projects_folder).toBeUndefined();
  });

  test("t_clone_into_a_folder_under_tilde_that_is_not_there_yet", async () => {
    const seen: Seen[] = [];
    const admin = createNodeAdmin({ base, home, environment: {}, git: cloningGit(seen) });
    const answer = await admin.clone({ url: "https://h.example/o/shop.git", path: "~/Projects" });
    expect(answer).toEqual({
      ok: true,
      path: join(home, "Projects", "shop"),
      url: "https://h.example/o/shop.git",
    });
    expect((await stat(join(home, "Projects", "shop"))).isDirectory()).toBe(true);
    expect(seen[0]?.cwd).toBe(join(home, "Projects"));
    // The check of a folder reads `~` the same way.
    const check = await admin.check("~/Projects/shop");
    expect(check).toMatchObject({ ok: true, check: { root: join(home, "Projects", "shop") } });
    // Nothing is made where no folder may be: the state base, a file.
    await writeFile(join(work, "file"), "x");
    for (const path of [join(base, "x", "y"), join(work, "file", "below")]) {
      const refused = await admin.clone({ url: "https://h.example/o/r.git", path });
      expect([path, refused]).toMatchObject([path, { ok: false, code: "path_not_usable" }]);
    }
  });
});

describe("a clone with a token", () => {
  test("t_clone_an_ssh_address_with_a_token_goes_over_https_under_the_host_secret", async () => {
    const seen: Seen[] = [];
    const admin = createNodeAdmin({ base, home, environment: {}, git: cloningGit(seen) });
    const answer = await admin.clone({
      url: "git@github.com:Tyurin23/kodel-demo-shop.git",
      path: work,
      token: TOKEN,
    });
    expect(answer).toEqual({
      ok: true,
      path: join(work, "kodel-demo-shop"),
      url: "https://github.com/Tyurin23/kodel-demo-shop.git",
      secret: "GITHUB_TOKEN",
    });
    const clone = seen.find((c) => c.args.includes("clone"));
    expect(clone?.args.slice(-2)).toEqual([
      "https://github.com/Tyurin23/kodel-demo-shop.git",
      "kodel-demo-shop",
    ]);
    expect(JSON.stringify(seen.map((c) => c.args))).not.toContain(TOKEN);
    expect(JSON.stringify(answer)).not.toContain(TOKEN);
    // The host names the secret; without a token an ssh address stays ssh and nothing names one.
    const other = await admin.clone({
      url: "ssh://git@gitlab.com/g/app.git",
      path: work,
      token: "t1",
    });
    expect(other).toMatchObject({ url: "https://gitlab.com/g/app.git", secret: "GITLAB_TOKEN" });
    const own = await admin.clone({
      url: "https://git.example.org/o/lib.git",
      path: work,
      token: "t2",
    });
    expect(own).toMatchObject({ secret: "GIT_TOKEN" });
    const plain = await admin.clone({ url: "git@github.com:o/plain.git", path: work });
    expect(plain).toEqual({
      ok: true,
      path: join(work, "plain"),
      url: "git@github.com:o/plain.git",
    });
  });
});

describe("the node's sign-in to GitHub", () => {
  test("t_clone_device_flow_waits_slows_down_and_keeps_the_token", async () => {
    const gh = fakeGitHub({
      polls: [
        { error: "authorization_pending" },
        { error: "slow_down", interval: 10 },
        { error: "authorization_pending" },
        { access_token: TOKEN, token_type: "bearer", scope: "repo" },
      ],
      login: "Tyurin23",
    });
    let changed = 0;
    const { github, slept } = account(gh, {
      changed: async () => {
        changed += 1;
      },
    });
    const started = await github.connect("device d1");
    expect(started).toEqual({
      ok: true,
      flow: {
        state: "waiting",
        user_code: "WDJB-MJHT",
        verification_uri: `${WEB}/login/device`,
        expires_at: 1_000_000 + 900_000,
      },
    });
    // The scope and the client id went to GitHub; the device code stays on the node.
    expect(gh.calls[0]?.body).toBe("client_id=Iv1.0123456789abcdef&scope=repo");
    expect(JSON.stringify(started)).not.toContain("dev-code-1");
    await github.settled();
    expect(slept).toEqual([5000, 5000, 10000, 10000]);
    expect(gh.calls.find((c) => c.url === `${API}/user`)?.auth).toBe(`Bearer ${TOKEN}`);
    const kept = await readGitHubCredential(base);
    expect(kept).toMatchObject({
      token: TOKEN,
      login: "Tyurin23",
      scope: "repo",
      set_by: "device d1",
    });
    expect((await stat(githubCredentialFile(base))).mode & 0o777).toBe(0o600);
    expect(changed).toBe(1);
    const view = await github.view();
    expect(view).toEqual({
      available: true,
      connected: true,
      login: "Tyurin23",
      connected_at: expect.any(Number),
    });
    expect(JSON.stringify(view)).not.toContain(TOKEN);
    expect(await github.token()).toBe(TOKEN);
    // Disconnect forgets it.
    expect(await github.disconnect()).toMatchObject({ ok: true, github: { connected: false } });
    expect(await readGitHubCredential(base)).toBeUndefined();
  });

  test("ghtok_an_expiring_token_is_renewed_with_its_refresh_token_before_it_runs_out", async () => {
    const RENEWED = "gho_renewed000000000000000000000000000";
    const gh = fakeGitHub({
      polls: [
        {
          access_token: TOKEN,
          scope: "repo",
          expires_in: 28_800,
          refresh_token: "ghr_first",
          refresh_token_expires_in: 15_897_600,
        },
        {
          access_token: RENEWED,
          scope: "repo",
          expires_in: 28_800,
          refresh_token: "ghr_second",
          refresh_token_expires_in: 15_897_600,
        },
        { error: "bad_refresh_token" },
      ],
    });
    const { github, advance } = account(gh);
    await github.connect("local");
    await github.settled();
    const kept = await readGitHubCredential(base);
    expect(kept).toMatchObject({
      token: TOKEN,
      client_id: "Iv1.0123456789abcdef",
      refresh_token: "ghr_first",
    });
    const signedAt = kept?.set_at ?? 0;
    expect(kept?.expires_at).toBe(signedAt + 28_800_000);
    expect(kept?.refresh_expires_at).toBe(signedAt + 15_897_600_000);
    const view = await github.view();
    expect(JSON.stringify(view)).not.toContain("ghr_");

    // Well before it expires the token is used as it is.
    advance(60_000);
    const before = gh.calls.length;
    expect(await github.token()).toBe(TOKEN);
    expect(gh.calls.length).toBe(before);

    // Close to its end it is renewed: the refresh token and the client id, no client secret (the device flow).
    advance(8 * 3600_000);
    expect(await github.token()).toBe(RENEWED);
    const refresh = gh.calls.at(-1);
    expect(refresh?.url).toBe(`${WEB}/login/oauth/access_token`);
    expect(refresh?.body).toBe(
      "client_id=Iv1.0123456789abcdef&grant_type=refresh_token&refresh_token=ghr_first",
    );
    expect(await readGitHubCredential(base)).toMatchObject({
      token: RENEWED,
      refresh_token: "ghr_second",
      login: "octo",
      set_by: "local",
      set_at: signedAt,
    });

    // GitHub refuses the next renewal: the kept token is given, and the call says GitHub refused it.
    advance(8 * 3600_000);
    expect(await github.token()).toBe(RENEWED);
    expect(await readGitHubCredential(base)).toMatchObject({ refresh_token: "ghr_second" });
  });

  test("t_clone_device_flow_ends_when_the_code_expires_or_is_denied", async () => {
    for (const [polls, state, words] of [
      [[{ error: "expired_token" }], "expired", "expired"],
      [[{ error: "access_denied" }], "denied", "cancelled"],
      [[{ error: "device_flow_disabled" }], "failed", "Enable Device Flow"],
      [[{ error: "unsupported_grant_type" }], "failed", "refused"],
    ] as const) {
      const { github } = account(fakeGitHub({ polls: [...polls] }));
      expect((await github.connect("local")).ok).toBe(true);
      await github.settled();
      const view = await github.view();
      expect([state, view.connected, view.flow?.state]).toEqual([state, false, state]);
      expect(view.flow?.message).toContain(words);
      expect(await readGitHubCredential(base)).toBeUndefined();
    }
    // GitHub never answers yes: the node stops when the code's time is over.
    const { github } = account(fakeGitHub({}));
    await github.connect("local");
    await github.settled();
    expect((await github.view()).flow).toMatchObject({ state: "expired" });
  });

  test("t_clone_device_flow_refusals_at_the_start", async () => {
    const none = account(fakeGitHub({}), { clientId: async () => undefined }).github;
    expect(await none.view()).toEqual({ available: false, connected: false });
    expect(await none.connect("local")).toMatchObject({
      ok: false,
      status: 409,
      code: "github_unavailable",
    });
    const disabled = account(
      fakeGitHub({ device: { status: 400, body: { error: "device_flow_disabled" } } }),
    ).github;
    expect(await disabled.connect("local")).toMatchObject({
      ok: false,
      code: "github_device_flow_disabled",
    });
    const unknown = account(
      fakeGitHub({ device: { status: 404, body: { error: "Not Found" } } }),
    ).github;
    expect(await unknown.connect("local")).toMatchObject({
      ok: false,
      code: "github_bad_client_id",
    });
    const down = account(fakeGitHub({}), {
      fetch: (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
    }).github;
    expect(await down.connect("local")).toMatchObject({ ok: false, code: "github_unreachable" });
    // The environment's client id comes first; one that is no client id is none.
    expect(
      githubClientId(
        { KODEL_GITHUB_CLIENT_ID: "Ov23liAbCdEf" },
        { github: { client_id: "Iv1.registry00" } },
      ),
    ).toBe("Ov23liAbCdEf");
    expect(githubClientId({}, { github: { client_id: "Iv1.registry00" } })).toBe("Iv1.registry00");
    expect(githubClientId({ KODEL_GITHUB_CLIENT_ID: "a b" }, undefined)).toBeUndefined();
    expect(githubClientId({}, undefined)).toBe(KODEL_GITHUB_APP_CLIENT_ID);
  });

  test("t_clone_lists_the_repositories_page_by_page_only_on_github", async () => {
    await writeGitHubCredential(base, {
      token: TOKEN,
      login: "octo",
      scope: "repo",
      set_by: "local",
      set_at: 1,
    });
    const gh = fakeGitHub({
      pages: [
        {
          items: [
            repo("octo", "shop", { private: true, description: "Demo shop" }),
            repo("octo", "elsewhere", { clone_url: "https://evil.example/octo/elsewhere.git" }),
            { not: "a repository" },
          ],
          next: `${API}/next?page=2`,
        },
        { items: [repo("org", "lib")], next: "https://evil.example/steal?page=3" },
      ],
    });
    const { github } = account(gh);
    const listed = await github.repos();
    expect(listed).toEqual({
      ok: true,
      repos: [
        {
          full_name: "octo/shop",
          name: "shop",
          owner: "octo",
          private: true,
          description: "Demo shop",
          clone_url: `${WEB}/octo/shop.git`,
          updated_at: "2026-12-01T00:00:00Z",
        },
        {
          full_name: "org/lib",
          name: "lib",
          owner: "org",
          private: false,
          clone_url: `${WEB}/org/lib.git`,
          updated_at: "2026-12-01T00:00:00Z",
        },
      ],
    });
    // The token went to GitHub's API and nowhere else: the next page of another host is not followed.
    expect(gh.calls.map((c) => c.url)).toEqual([
      `${API}/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member`,
      `${API}/next?page=2`,
    ]);
    expect(gh.calls.every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
    const revoked = account(fakeGitHub({ reposStatus: 401 })).github;
    expect(await revoked.repos()).toMatchObject({ ok: false, code: "github_unauthorized" });
    await rm(githubCredentialFile(base));
    expect(await revoked.repos()).toMatchObject({ ok: false, code: "github_not_connected" });
  });

  test("t_clone_from_github_uses_the_node_token_only_for_github", async () => {
    const seen: Seen[] = [];
    const { github } = account(fakeGitHub({}));
    const admin = createNodeAdmin({ base, home, environment: {}, git: cloningGit(seen), github });
    const before = await admin.clone({
      url: "https://github.com/o/r.git",
      path: work,
      github: true,
    });
    expect(before).toMatchObject({ ok: false, status: 409, code: "github_not_connected" });
    await writeGitHubCredential(base, {
      token: TOKEN,
      login: "octo",
      scope: "repo",
      set_by: "local",
      set_at: 1,
    });
    const answer = await admin.clone({
      url: "https://github.com/o/r.git",
      path: work,
      github: true,
    });
    expect(answer).toEqual({
      ok: true,
      path: join(work, "r"),
      url: "https://github.com/o/r.git",
      secret: "GITHUB_TOKEN",
    });
    const clone = seen.find((c) => c.args.includes("clone"));
    expect(clone?.env?.KODEL_CLONE_TOKEN).toBe(TOKEN);
    expect(JSON.stringify(seen.map((c) => c.args))).not.toContain(TOKEN);
    for (const input of [
      { url: "https://gitlab.com/o/r.git", path: work, github: true },
      { url: "https://github.com.evil.example/o/r.git", path: work, github: true },
      { url: "https://github.com/o/x.git", path: work, github: true, token: "t" },
    ]) {
      const refused = await admin.clone(input);
      expect([input.url, refused.ok]).toEqual([input.url, false]);
    }
  });
});

describe("the token never leaves the node", () => {
  test("t_clone_no_answer_audit_or_log_holds_the_github_token", async () => {
    const state = base;
    const root = await mkdtemp(join(tmpdir(), "kodel-clone-root-"));
    try {
      await mkdir(join(root, ".kodel"), { recursive: true });
      await writeFile(join(root, ".kodel", "config.yaml"), "");
      const gh = fakeGitHub({
        polls: [{ access_token: TOKEN, scope: "repo" }],
        pages: [{ items: [repo("octo", "shop")] }],
      });
      const env = { KODEL_STATE_DIR: state, HOME: home };
      const { github } = account(gh, { changed: () => refreshWithheldVariables(state, env) });
      const seen: Seen[] = [];
      const audit: string[] = [];
      const devices = new DeviceStore(join(state, "web"));
      const handler = createHandler({
        source: sourceOf([{ id: "a", api: await demoApi(Date.now()) }]),
        devices,
        assets: { html: "<html></html>", js: "app()", css: "body{}" },
        secureCookie: false,
        audit: (line) => audit.push(line),
        admin: createNodeAdmin({
          base: state,
          home,
          environment: {},
          git: cloningGit(seen),
          github,
        }),
        plugins: nodePlugins({
          base: state,
          env,
          rootOf: async (id) => (id === "a" ? root : undefined),
        }),
      });
      const paired = await devices.redeemPairing((await devices.createPairing()).code, "phone");
      const call = (method: string, path: string, body?: unknown): Promise<WebResponse> => {
        const headers: WebRequest["headers"] = {
          host: "127.0.0.1:4317",
          cookie: `kodel_device=${paired?.credential ?? ""}`,
        };
        if (method !== "GET") {
          headers.origin = "http://127.0.0.1:4317";
          headers["content-type"] = "application/json";
        }
        const url = new URL(path, "http://127.0.0.1:4317");
        return handler.handle({
          method,
          path: url.pathname,
          query: url.searchParams,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          ip: "100.64.0.7",
          peer: "100.64.0.7",
        } as WebRequest);
      };
      const answers: WebResponse[] = [];
      const connected = await call("POST", "/v1/node/github/connect", {});
      answers.push(connected);
      expect(connected.status).toBe(200);
      await github.settled();
      for (const [method, path, body] of [
        ["GET", "/v1/node/github", undefined],
        ["GET", "/v1/node/settings", undefined],
        ["GET", "/v1/node/github/repos", undefined],
        [
          "POST",
          "/v1/projects/clone",
          { url: "https://github.com/octo/shop.git", path: work, github: true },
        ],
        ["POST", "/v1/projects/a/secrets", { name: "GITHUB_TOKEN", from: "github", agents: true }],
        ["GET", "/v1/projects/a/secrets", undefined],
      ] as const) {
        const answer = await call(method, path, body);
        expect([path, answer.status]).toEqual([path, 200]);
        answers.push(answer);
      }
      const github_ = JSON.parse(String(answers[1]?.body)) as { github: { login: string } };
      expect(github_.github.login).toBe("octo");
      for (const answer of answers) expect(String(answer.body)).not.toContain(TOKEN);
      expect(audit.join("\n")).not.toContain(TOKEN);
      expect(audit).toContain(
        `device ${paired?.device.id} (remote) set the secret GITHUB_TOKEN from the node's GitHub sign-in`,
      );
      // The project got a copy of the token, given to its agents.
      const listed = JSON.parse(String(answers[6]?.body)) as {
        secrets: { name: string; set: boolean; agents: boolean }[];
      };
      expect(listed.secrets.find((s) => s.name === "GITHUB_TOKEN")).toMatchObject({
        set: true,
        agents: true,
      });
      // The node redacts the token from everything it writes, as it does a project's secret.
      expect(redactText(`pushed with ${TOKEN}`)).not.toContain(TOKEN);
      // A secret from GitHub with no sign-in is refused, and so is a value beside it.
      await call("POST", "/v1/node/github/disconnect", {});
      const after = await call("POST", "/v1/projects/a/secrets", {
        name: "GITHUB_TOKEN",
        from: "github",
      });
      expect(after.status).toBe(409);
      const both = await call("POST", "/v1/projects/a/secrets", {
        name: "X",
        value: "v",
        from: "github",
      });
      expect(both.status).toBe(400);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
