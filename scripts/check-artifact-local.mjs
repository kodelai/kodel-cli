// The local sign-in of the node on a built kodel (`<state base>/run/node.sock`): a node started from the
// artifact listens on the socket (folder 0700, socket 0600), answers over it with no cookie, closes the
// manager's endpoint and the pairing there, answers 401 at its TCP address to the same request, leaves a
// socket behind when it is killed, replaces that leftover at the next start, and removes its socket when it
// stops. Used by check-artifact.mjs against the artifact, under plain Node.
//
// It needs a unix socket and a node that is allowed to start: where either cannot be had (a sandbox that
// forbids binding a unix socket, a kodel agent session, where `kodel daemon run` refuses) the check is
// skipped and says why; `KODEL_REQUIRE_SOCKET=1` (the CI job sets it) makes a skip a failure.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WAIT_MS = 30_000;

/** A short folder that can be written: the path of a unix socket is limited to about a hundred bytes. */
function shortDir() {
  for (const root of ["/tmp", tmpdir()]) {
    try {
      const made = mkdtempSync(join(root, "kodel-ls-"));
      if (Buffer.byteLength(join(made, "run", "node.sock")) <= 100) return made;
      rmSync(made, { recursive: true, force: true });
    } catch {
      // the next root
    }
  }
  return undefined;
}

function canBindUnix(dir) {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", (error) => resolve(error.message));
    probe.listen(join(dir, "probe.sock"), () => probe.close(() => resolve(undefined)));
  });
}

function over(socketPath, method, path, body) {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        socketPath,
        method,
        path,
        headers: text === undefined ? {} : { "content-type": "application/json" },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.end(text);
  });
}

/** Starts the artifact as a node and waits for its answer about the socket. */
function startNode(artifact, runtime, base) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("KODEL_") && !key.startsWith("CLAUDE"),
    ),
  );
  const child = spawn(runtime, [artifact, "daemon", "run", "--host", "127.0.0.1", "--port", "0"], {
    env: { ...env, KODEL_STATE_DIR: base },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  const take = (d) => {
    out += d.toString();
  };
  child.stdout.on("data", take);
  child.stderr.on("data", take);
  const exited = new Promise((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  let timer;
  let look;
  const answer = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ kind: "timeout" }), WAIT_MS);
    look = setInterval(() => {
      const on = /local sign-in: (\S+)/.exec(out);
      const off = /local sign-in is off: (.*)/.exec(out);
      const tcp = /\n {2}(http:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (on && tcp) resolve({ kind: "on", path: on[1], url: tcp[1] });
      else if (off) resolve({ kind: "off", reason: off[1] });
    }, 50);
    exited.then((how) => resolve({ kind: "exited", ...how }));
  }).finally(() => {
    clearTimeout(timer);
    clearInterval(look);
  });
  return { child, exited, output: () => out, answer };
}

export async function checkLocalSignin(artifact, { fail, runtime = process.execPath }) {
  const required = process.env.KODEL_REQUIRE_SOCKET === "1";
  const skip = (why) => {
    if (required) fail(`the local sign-in check cannot run: ${why}`);
    console.log(`skipped: the local sign-in check: ${why}`);
    return { skipped: why };
  };
  if (process.platform === "win32") return skip("there are no unix sockets on Windows");
  const base = shortDir();
  if (base === undefined) return skip("no short folder that can be written");
  const children = [];
  try {
    const bind = await canBindUnix(base);
    if (bind !== undefined) return skip(`a unix socket cannot be bound here (${bind})`);
    mkdirSync(join(base, "web"), { recursive: true, mode: 0o700 });

    // 1. A node listens on the socket, with the modes the rule asks for.
    const first = startNode(artifact, runtime, base);
    children.push(first.child);
    const one = await first.answer;
    if (one.kind === "exited" && one.code === 78) {
      return skip(`kodel daemon run refused here (${first.output().trim().split("\n").at(-1)})`);
    }
    if (one.kind !== "on")
      fail(
        `the node did not announce the local sign-in: ${JSON.stringify(one)}\n${first.output()}`,
      );
    const path = join(base, "run", "node.sock");
    if (one.path !== path) fail(`the socket is at ${one.path}, expected ${path}`);
    if ((statSync(join(base, "run")).mode & 0o777) !== 0o700) fail("the run folder is not 0700");
    if (!lstatSync(path).isSocket() || (statSync(path).mode & 0o777) !== 0o600) {
      fail("the node's socket is not a socket with mode 0600");
    }

    // 2. Over it: no cookie and no Origin; the manager's endpoint and the pairing are closed.
    const projects = await over(path, "GET", "/v1/projects");
    if (projects.status !== 200 || JSON.parse(projects.body).ok !== true) {
      fail(`GET /v1/projects over the socket answered ${projects.status}: ${projects.body}`);
    }
    for (const [method, route] of [
      ["POST", "/mcp"],
      ["POST", "/v1/projects/x/mcp"],
    ]) {
      const mcp = await over(path, method, route, {});
      if (mcp.status !== 401) fail(`${method} ${route} over the socket answered ${mcp.status}`);
    }
    const pair = await over(path, "POST", "/v1/pair", { code: "x", name: "y" });
    if (pair.status !== 404) fail(`POST /v1/pair over the socket answered ${pair.status}`);

    // 3. The same read at the TCP address is not signed in.
    const tcp = await fetch(`${one.url}/v1/projects`);
    if (tcp.status !== 401) fail(`GET /v1/projects at the TCP address answered ${tcp.status}`);

    // 4. A node that is killed leaves its socket; the next one replaces it.
    first.child.kill("SIGKILL");
    await first.exited;
    if (!existsSync(path) || !lstatSync(path).isSocket())
      fail("a killed node left no socket to replace");
    // The record of the killed node is stale: the next node takes it over.
    const second = startNode(artifact, runtime, base);
    children.push(second.child);
    const two = await second.answer;
    if (two.kind !== "on")
      fail(`the node did not replace a dead socket: ${JSON.stringify(two)}\n${second.output()}`);
    const again = await over(path, "GET", "/v1/projects");
    if (again.status !== 200) fail(`the replaced socket answered ${again.status}`);

    // 5. A stop removes its own socket.
    second.child.kill("SIGTERM");
    const stopped = await second.exited;
    if (stopped.code !== 0)
      fail(`the node stopped with ${JSON.stringify(stopped)}\n${second.output()}`);
    if (existsSync(path)) fail("a stopped node left its socket behind");
    return { skipped: undefined };
  } finally {
    for (const child of children) child.kill("SIGKILL");
    rmSync(base, { recursive: true, force: true });
  }
}
