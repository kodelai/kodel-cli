/**
 * A node that updates its own kodel (`kodel daemon run --self-update`, `docs/daemon.md`, "Updating the node"): only
 * `@kodel-ai/kodel` from npm's registry, at the version its channel names, checked against npm's integrity, put in
 * place whole with the program last; and the route, a paired device's and audited.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  createSelfUpdate,
  DIST_FILES,
  distOf,
  integrityMatches,
  PACKAGE,
  publishedOf,
  REGISTRY,
  type SelfUpdate,
  untar,
} from "../src/node/self-update";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebRequest } from "../src/web/handler";
import { sourceOf } from "./web-source";

/** A ustar archive of `entries`; a name over 100 bytes goes in a pax header, as npm writes it. */
function tarOf(entries: { name: string; body: string }[]): Uint8Array {
  const blocks: Uint8Array[] = [];
  const header = (name: string, size: number, type: string) => {
    const h = new Uint8Array(512);
    const put = (text: string, at: number) => h.set(new TextEncoder().encode(text), at);
    put(name.slice(0, 100), 0);
    put("0000644\0", 100);
    put(`${size.toString(8).padStart(11, "0")}\0`, 124);
    put(type, 156);
    put("ustar\0", 257);
    put("00", 263);
    put("        ", 148);
    const sum = h.reduce((a, b) => a + b, 0);
    put(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    return h;
  };
  const body = (bytes: Uint8Array) => {
    const padded = new Uint8Array(Math.ceil(bytes.length / 512) * 512);
    padded.set(bytes);
    return padded;
  };
  for (const entry of entries) {
    const bytes = new TextEncoder().encode(entry.body);
    if (entry.name.length > 100) {
      const record = ` path=${entry.name}\n`;
      const line = `${record.length + String(record.length + 3).length}${record}`;
      const pax = new TextEncoder().encode(line);
      blocks.push(header("PaxHeader", pax.length, "x"), body(pax));
    }
    blocks.push(header(entry.name, bytes.length, "0"), body(bytes));
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of blocks) {
    out.set(b, at);
    at += b.length;
  }
  return out;
}

const integrityOf = (bytes: Uint8Array) =>
  `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

function packageOf(version: string, files = DIST_FILES as readonly string[], name = PACKAGE) {
  return gzipSync(
    tarOf([
      { name: "package/package.json", body: JSON.stringify({ name, version }) },
      ...files.map((f) => ({ name: `package/dist/${f}`, body: `// ${f} of ${version}\n` })),
    ]),
  );
}

const tarballOf = (version: string) => `${REGISTRY}/${PACKAGE}/-/kodel-${version}.tgz`;

function registryOf(tags: Record<string, string>, packages: Record<string, Uint8Array>) {
  return {
    name: PACKAGE,
    "dist-tags": tags,
    versions: Object.fromEntries(
      Object.entries(packages).map(([v, bytes]) => [
        v,
        { dist: { tarball: tarballOf(v), integrity: integrityOf(bytes) } },
      ]),
    ),
  };
}

/** A fetch that serves the registry's document and the packages, and records what was asked. */
function fakeFetch(
  document: unknown,
  packages: Record<string, Uint8Array>,
  asked: string[] = [],
): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    asked.push(url);
    if (url === `${REGISTRY}/@kodel-ai%2fkodel`) return Response.json(document);
    for (const [v, bytes] of Object.entries(packages)) {
      if (url === tarballOf(v)) return new Response(new Uint8Array(bytes).buffer as ArrayBuffer);
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

let dir: string;
let dist: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-self-update-"));
  dist = join(dir, "lib", "dist");
  await mkdir(dist, { recursive: true });
  for (const f of DIST_FILES) await writeFile(join(dist, f), `// old ${f}\n`, { mode: 0o755 });
});
afterEach(async () => {
  await chmod(dist, 0o755).catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
});

describe("what npm names", () => {
  const pkg = packageOf("0.2.0-alpha.5");
  test("node_update_takes_the_channels_version_from_npms_own_package_file", () => {
    const doc = registryOf({ alpha: "0.2.0-alpha.5", latest: "0.1.0" }, { "0.2.0-alpha.5": pkg });
    expect(publishedOf(doc, "alpha")).toEqual({
      version: "0.2.0-alpha.5",
      tarball: tarballOf("0.2.0-alpha.5"),
      integrity: integrityOf(pkg),
    });
    // stable is npm's latest.
    expect(publishedOf(doc, "stable")).toMatch(/no package for 0\.1\.0/);
    expect(publishedOf(doc, "beta")).toMatch(/no beta version/);
  });

  test("node_update_refuses_another_package_or_a_file_from_elsewhere", () => {
    const doc = registryOf({ alpha: "0.2.0-alpha.5" }, { "0.2.0-alpha.5": pkg });
    expect(publishedOf({ ...doc, name: "@evil/kodel" }, "alpha")).toMatch(/another package/);
    const moved = structuredClone(doc);
    const entry = moved.versions["0.2.0-alpha.5"];
    if (entry) entry.dist.tarball = "https://evil.example/kodel-0.2.0-alpha.5.tgz";
    expect(publishedOf(moved, "alpha")).toMatch(/unexpected package file/);
    const sha1 = structuredClone(doc);
    const old = sha1.versions["0.2.0-alpha.5"];
    if (old) old.dist.integrity = "sha1-abc=";
    expect(publishedOf(sha1, "alpha")).toMatch(/no sha512/);
    expect(publishedOf({ ...doc, "dist-tags": { alpha: "../../x" } }, "alpha")).toMatch(
      /no alpha version/,
    );
  });

  test("node_update_reads_npms_archives_with_long_names", () => {
    const long = `package/${"d/".repeat(60)}file.js`;
    const files = untar(
      tarOf([
        { name: "package/a.txt", body: "a" },
        { name: long, body: "deep" },
      ]),
    );
    expect(new TextDecoder().decode(files.get("package/a.txt"))).toBe("a");
    expect(new TextDecoder().decode(files.get(long))).toBe("deep");
    expect(integrityMatches(pkg, integrityOf(pkg))).toBe(true);
    expect(integrityMatches(pkg, integrityOf(new Uint8Array([1])))).toBe(false);
  });
});

describe("the update", () => {
  const v = "0.2.0-alpha.5";
  const node = (packages: Record<string, Uint8Array>, tags = { alpha: v }, asked?: string[]) =>
    createSelfUpdate({
      channel: "alpha",
      current: "0.2.0-alpha.4",
      program: join(dist, "kodel.js"),
      fetch: fakeFetch(registryOf(tags, packages), packages, asked),
      now: () => 7,
    });

  test("node_update_puts_the_channels_kodel_in_place_of_its_own", async () => {
    const asked: string[] = [];
    const self = node({ [v]: packageOf(v) }, { alpha: v }, asked);
    const checked = await self.check();
    expect(checked).toEqual({
      ok: true,
      update: {
        channel: "alpha",
        current: "0.2.0-alpha.4",
        latest: v,
        available: true,
        checked_at: 7,
      },
    });
    expect(await self.install(v)).toEqual({ ok: true, version: v });
    for (const f of DIST_FILES) {
      expect(await readFile(join(dist, f), "utf8")).toBe(`// ${f} of ${v}\n`);
    }
    // Nothing is left beside the files, and only npm was asked.
    expect((await readdir(dist)).sort()).toEqual([...DIST_FILES].sort());
    expect(asked.every((url) => url.startsWith(`${REGISTRY}/`))).toBe(true);
    const after = await self.check();
    expect(after.ok && after.update.installed).toBe(v);
    expect(after.ok && after.update.available).toBe(false);
    const again = await self.install(v);
    expect(again.ok === false && again.code).toBe("update_done");
  });

  test("node_update_installs_only_what_the_channel_names_now", async () => {
    const self = node({ [v]: packageOf(v), "0.2.0-alpha.3": packageOf("0.2.0-alpha.3") });
    const r = await self.install("0.2.0-alpha.3");
    expect(r.ok === false && r.code).toBe("update_moved");
    expect(await readFile(join(dist, "kodel.js"), "utf8")).toBe("// old kodel.js\n");
  });

  test("node_update_refuses_a_package_that_is_not_what_npm_says", async () => {
    const real = packageOf(v);
    const tampered = Uint8Array.from(real);
    const at = tampered.length - 9;
    tampered[at] = (tampered[at] ?? 0) ^ 0xff;
    const fetchTampered = fakeFetch(registryOf({ alpha: v }, { [v]: real }), { [v]: tampered });
    const self = createSelfUpdate({
      channel: "alpha",
      current: "0.2.0-alpha.4",
      program: join(dist, "kodel.js"),
      fetch: fetchTampered,
      now: () => 7,
    });
    const r = await self.install(v);
    expect(r.ok === false && r.code).toBe("integrity_failed");
    expect(await readFile(join(dist, "kodel.js"), "utf8")).toBe("// old kodel.js\n");

    const lacking = packageOf(v, ["kodel.js"]);
    const r2 = await node({ [v]: lacking }).install(v);
    expect(r2.ok === false && r2.message).toMatch(/lacks kodel-hook\.js, kodel-plugin-host\.js/);
    const other = packageOf(v, DIST_FILES, "@evil/kodel");
    const r3 = await node({ [v]: other }).install(v);
    expect(r3.ok === false && r3.code).toBe("package_refused");
    expect(await readFile(join(dist, "kodel.js"), "utf8")).toBe("// old kodel.js\n");
  });

  test("node_update_says_why_a_node_cannot_update_itself_here", async () => {
    expect(await distOf(join(dir, "main.ts"))).toEqual({
      why: "the node's program file is not found",
    });
    await writeFile(join(dir, "main.ts"), "");
    expect(await distOf(join(dir, "main.ts"))).toEqual({
      why: "the node runs from source, not from a built kodel",
    });
    expect(await distOf(join(dist, "kodel.js"))).toBe(await realpath(dist));
    if (process.getuid?.() !== 0) {
      await chmod(dist, 0o555);
      const why = await distOf(join(dist, "kodel.js"));
      expect(typeof why === "object" && why.why).toMatch(/cannot write its own files/);
      const self = node({ [v]: packageOf(v) });
      const checked = await self.check();
      expect(checked.ok && checked.update.available).toBe(false);
      expect(checked.ok && checked.update.unavailable).toMatch(/cannot write/);
      const r = await self.install(v);
      expect(r.ok === false && r.code).toBe("update_unavailable");
    }
  });

  test("node_update_offers_an_older_release_of_a_channel_the_node_was_moved_to", async () => {
    const self = createSelfUpdate({
      channel: "beta",
      current: "0.2.0-alpha.9",
      program: join(dist, "kodel.js"),
      fetch: fakeFetch(
        registryOf({ beta: "0.1.0-beta.2" }, { "0.1.0-beta.2": packageOf("0.1.0-beta.2") }),
        {
          "0.1.0-beta.2": packageOf("0.1.0-beta.2"),
        },
      ),
      now: () => 7,
    });
    const checked = await self.check();
    expect(checked.ok && checked.update).toMatchObject({ available: true, older: true });
  });
});

describe("the route", () => {
  const req = (
    method: "GET" | "POST",
    headers: Record<string, string>,
    body?: unknown,
  ): WebRequest => ({
    method,
    path: "/v1/node/update",
    query: new URLSearchParams(),
    headers: {
      host: "node.example:4317",
      ...(body === undefined
        ? {}
        : { "content-type": "application/json", origin: "https://node.example:4317" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ip: "203.0.113.7",
    peer: "203.0.113.7",
  });

  async function served(selfUpdate?: SelfUpdate) {
    const devices = new DeviceStore(join(dir, "web"));
    const lines: string[] = [];
    const handler = createHandler({
      source: sourceOf([{ id: "a", api: await demoApi(Date.now()) }]),
      devices,
      assets: { html: "", js: "", css: "" },
      secureCookie: true,
      audit: (line) => lines.push(line),
      remoteUrl: true,
      publicUrl: new URL("https://node.example:4317"),
      ...(selfUpdate === undefined ? {} : { selfUpdate }),
    });
    const paired = await devices.redeemPairing((await devices.createPairing()).code, "laptop");
    if (!paired) throw new Error("the pairing failed");
    return { handler, lines, auth: { authorization: `Bearer ${paired.credential}` } };
  }

  const fake = (installs: string[]): SelfUpdate => ({
    channel: "alpha",
    check: async () => ({
      ok: true,
      update: {
        channel: "alpha",
        current: "1.0.0-alpha.1",
        latest: "1.0.0-alpha.2",
        available: true,
        checked_at: 1,
      },
    }),
    install: async (version) => {
      installs.push(version);
      return version === "1.0.0-alpha.2"
        ? { ok: true, version }
        : { ok: false, status: 409, code: "update_moved", message: "moved" };
    },
  });

  test("node_update_is_a_paired_devices_and_audited", async () => {
    const installs: string[] = [];
    const { handler, lines, auth } = await served(fake(installs));
    expect((await handler.handle(req("GET", {}))).status).toBe(401);
    expect((await handler.handle(req("POST", {}, { version: "1.0.0-alpha.2" }))).status).toBe(401);
    const read = await handler.handle(req("GET", auth));
    expect(read.status).toBe(200);
    expect(JSON.parse(String(read.body)).update.latest).toBe("1.0.0-alpha.2");
    const done = await handler.handle(req("POST", auth, { version: "1.0.0-alpha.2" }));
    expect(done.status).toBe(200);
    expect(JSON.parse(String(done.body))).toEqual({
      ok: true,
      version: "1.0.0-alpha.2",
      restarting: true,
    });
    const moved = await handler.handle(
      req("POST", auth, { version: "1.0.0-alpha.1\nforged line" }),
    );
    expect(moved.status).toBe(409);
    expect((await handler.handle(req("POST", auth, { version: 1 }))).status).toBe(400);
    expect((await handler.handle(req("POST", auth, { version: "1.0.0", url: "x" }))).status).toBe(
      400,
    );
    expect(installs).toEqual(["1.0.0-alpha.2", "1.0.0-alpha.1\nforged line"]);
    expect(lines.some((l) => l.includes("updated the node's kodel to 1.0.0-alpha.2 (alpha)"))).toBe(
      true,
    );
    expect(
      lines.some((l) => l.includes("was refused: update_moved (update the node to <invalid>)")),
    ).toBe(true);
    expect(lines.every((l) => !l.includes("forged"))).toBe(true);
  });

  test("node_update_is_not_found_where_the_node_does_not_update_itself", async () => {
    const { handler, auth } = await served();
    const read = await handler.handle(req("GET", auth));
    expect(read.status).toBe(404);
    expect(JSON.parse(String(read.body)).code).toBe("self_update_off");
    expect((await handler.handle(req("POST", auth, { version: "1.0.0" }))).status).toBe(404);
  });
});
