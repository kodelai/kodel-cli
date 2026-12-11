/**
 * The errors of a node that updates its own kodel (review of 2026-12-11): npm that cannot be reached or answers an
 * error, a package too large or not an archive, two installs at once, and a file that cannot be put in place. Each
 * leaves the node's own files as they were.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fsp from "node:fs/promises";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  createSelfUpdate,
  DIST_FILES,
  PACKAGE,
  REGISTRY,
  type SelfUpdate,
} from "../src/node/self-update";

const V = "0.2.0-alpha.5";
const DOC_URL = `${REGISTRY}/@kodel-ai%2fkodel`;
const tarballOf = (version: string) => `${REGISTRY}/${PACKAGE}/-/kodel-${version}.tgz`;

/** A plain ustar archive of short names. */
function tarOf(entries: { name: string; body: string }[]): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const entry of entries) {
    const bytes = new TextEncoder().encode(entry.body);
    const h = new Uint8Array(512);
    const put = (text: string, at: number) => h.set(new TextEncoder().encode(text), at);
    put(entry.name, 0);
    put("0000644\0", 100);
    put(`${bytes.length.toString(8).padStart(11, "0")}\0`, 124);
    put("0", 156);
    put("ustar\0", 257);
    put("00", 263);
    blocks.push(h);
    const body = new Uint8Array(Math.ceil(bytes.length / 512) * 512);
    body.set(bytes);
    blocks.push(body);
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

const packageOf = (version: string, manifest: unknown = { name: PACKAGE, version }) =>
  gzipSync(
    tarOf([
      { name: "package/package.json", body: JSON.stringify(manifest) },
      ...DIST_FILES.map((f) => ({ name: `package/dist/${f}`, body: `// ${f} of ${version}\n` })),
    ]),
  );

const integrityOf = (bytes: Uint8Array) =>
  `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

const documentOf = (bytes: Uint8Array) => ({
  name: PACKAGE,
  "dist-tags": { alpha: V },
  versions: { [V]: { dist: { tarball: tarballOf(V), integrity: integrityOf(bytes) } } },
});

type Route = (url: string) => Promise<Response> | Response;

const fetchOf = (route: Route): typeof fetch =>
  (async (input: string | URL | Request) => route(String(input))) as typeof fetch;

let dir: string;
let dist: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-review-self-update-"));
  dist = join(dir, "lib", "dist");
  await mkdir(dist, { recursive: true });
  for (const f of DIST_FILES) await writeFile(join(dist, f), `// old ${f}\n`, { mode: 0o755 });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const nodeWith = (route: Route): SelfUpdate =>
  createSelfUpdate({
    channel: "alpha",
    current: "0.2.0-alpha.4",
    program: join(dist, "kodel.js"),
    fetch: fetchOf(route),
    now: () => 7,
  });

async function expectOldFiles(): Promise<void> {
  for (const f of DIST_FILES) expect(await readFile(join(dist, f), "utf8")).toBe(`// old ${f}\n`);
  expect((await readdir(dist)).sort()).toEqual([...DIST_FILES].sort());
}

describe("review: what npm answers", () => {
  test("review_node_update_says_npm_cannot_be_reached", async () => {
    const self = nodeWith(() => {
      throw new Error("getaddrinfo ENOTFOUND registry.npmjs.org");
    });
    const checked = await self.check();
    expect(checked).toMatchObject({ ok: false, status: 502, code: "registry_failed" });
    expect(checked.ok === false && checked.message).toContain("npm cannot be reached");
    const installed = await self.install(V);
    expect(installed).toMatchObject({ ok: false, code: "registry_failed" });
    await expectOldFiles();
  });

  test("review_node_update_says_what_npm_answered", async () => {
    const self = nodeWith(() => new Response("down", { status: 503 }));
    const checked = await self.check();
    expect(checked.ok === false && checked.message).toBe("npm answered 503");
  });

  test("review_node_update_refuses_an_answer_that_is_not_json", async () => {
    const self = nodeWith(() => new Response("<html>captive portal</html>"));
    const checked = await self.check();
    expect(checked).toMatchObject({ ok: false, code: "registry_failed" });
  });

  test("review_node_update_says_the_package_was_not_served", async () => {
    const bytes = packageOf(V);
    const self = nodeWith((url) =>
      url === DOC_URL ? Response.json(documentOf(bytes)) : new Response("gone", { status: 404 }),
    );
    const r = await self.install(V);
    expect(r.ok === false && r.message).toBe("npm answered 404 for the package");
    await expectOldFiles();
  });

  test("review_node_update_says_the_package_cannot_be_downloaded", async () => {
    const bytes = packageOf(V);
    const self = nodeWith((url) => {
      if (url === DOC_URL) return Response.json(documentOf(bytes));
      throw new Error("socket hang up");
    });
    const r = await self.install(V);
    expect(r.ok === false && r.message).toContain("the package cannot be downloaded");
    await expectOldFiles();
  });

  test("review_node_update_refuses_a_package_npm_says_is_too_large", async () => {
    const bytes = packageOf(V);
    const self = nodeWith((url) => {
      if (url === DOC_URL) return Response.json(documentOf(bytes));
      return new Response(bytes, {
        headers: { "content-length": String(65 * 1024 * 1024) },
      });
    });
    const r = await self.install(V);
    expect(r.ok === false && r.message).toBe("the package is too large");
    await expectOldFiles();
  });

  test("review_node_update_refuses_a_package_that_is_not_an_archive", async () => {
    // npm's integrity matches, but the bytes are no gzip: refused, not thrown.
    const bytes = new TextEncoder().encode("not a gzip archive at all");
    const self = nodeWith((url) =>
      url === DOC_URL ? Response.json(documentOf(bytes)) : new Response(bytes),
    );
    const r = await self.install(V);
    expect(r).toMatchObject({ ok: false, code: "package_refused" });
    expect(r.ok === false && r.message).toContain("the package cannot be read");
    await expectOldFiles();
  });

  test("review_node_update_refuses_a_package_whose_manifest_names_another_version", async () => {
    const bytes = packageOf(V, { name: PACKAGE, version: "9.9.9" });
    const self = nodeWith((url) =>
      url === DOC_URL ? Response.json(documentOf(bytes)) : new Response(bytes),
    );
    const r = await self.install(V);
    expect(r.ok === false && r.message).toBe(`the package is not ${PACKAGE} ${V}`);
    await expectOldFiles();
  });
});

describe("review: one install at a time", () => {
  test("review_node_update_refuses_a_second_install_while_one_is_in_hand", async () => {
    const bytes = packageOf(V);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const self = nodeWith(async (url) => {
      if (url === DOC_URL) return Response.json(documentOf(bytes));
      await held;
      return new Response(bytes);
    });
    const first = self.install(V);
    // The first holds at the download; the flag is set before anything is awaited.
    const second = await self.install(V);
    expect(second).toMatchObject({ ok: false, status: 409, code: "update_busy" });
    const checked = await self.check();
    expect(checked.ok && checked.update.installing).toBe(true);
    release();
    expect(await first).toEqual({ ok: true, version: V });
    const after = await self.check();
    expect(after.ok && after.update.installing).toBeUndefined();
  });

  test("review_node_update_can_be_tried_again_after_a_refusal", async () => {
    const bytes = packageOf(V);
    let up = false;
    const self = nodeWith((url) => {
      if (!up) return new Response("down", { status: 503 });
      return url === DOC_URL ? Response.json(documentOf(bytes)) : new Response(bytes);
    });
    expect(await self.install(V)).toMatchObject({ ok: false, code: "registry_failed" });
    up = true;
    expect(await self.install(V)).toEqual({ ok: true, version: V });
  });
});

describe("review: putting the files in place", () => {
  /** The program file cannot be renamed over: a folder named kodel.js stands where it is. */
  async function blockTheProgram(): Promise<void> {
    await rm(join(dist, "kodel.js"));
    await mkdir(join(dist, "kodel.js", "inner"), { recursive: true });
  }

  test("review_node_update_frees_its_lock_when_a_file_cannot_be_put_in_place", async () => {
    await blockTheProgram();
    const bytes = packageOf(V);
    const self = nodeWith((url) =>
      url === DOC_URL ? Response.json(documentOf(bytes)) : new Response(bytes),
    );
    // Today the failure is thrown, not answered; either way the next try is not refused as busy.
    const first = await self.install(V).catch((error: unknown) => error);
    const again = await self.install(V).catch((error: unknown) => error);
    expect(again).not.toMatchObject({ code: "update_busy" });
    expect(first).not.toMatchObject({ ok: true });
  });

  test("review_node_update_answers_a_failure_and_keeps_one_version_when_a_rename_fails", async () => {
    await blockTheProgram();
    const bytes = packageOf(V);
    const self = nodeWith((url) =>
      url === DOC_URL ? Response.json(documentOf(bytes)) : new Response(bytes),
    );
    const r = await self.install(V);
    expect(r.ok).toBe(false);
    expect(await readFile(join(dist, "kodel-hook.js"), "utf8")).toBe("// old kodel-hook.js\n");
    expect(await readFile(join(dist, "kodel-plugin-host.js"), "utf8")).toBe(
      "// old kodel-plugin-host.js\n",
    );
    expect((await readdir(dist)).filter((name) => name.includes(".update-"))).toEqual([]);
  });

  test("review_node_update_puts_the_renamed_files_back_when_the_last_rename_fails", async () => {
    const bytes = packageOf(V);
    const self = nodeWith((url) =>
      url === DOC_URL ? Response.json(documentOf(bytes)) : new Response(bytes),
    );
    // The program is renamed over last: the two files before it are already the new ones when it fails.
    const real = fsp.rename;
    const spy = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
      if (String(from).includes(".kodel.js.update-")) throw new Error("EXDEV: rename refused");
      return real(from, to);
    });
    try {
      const r = await self.install(V);
      expect(r).toMatchObject({ ok: false, code: "install_failed" });
      expect(r.ok === false && r.message).toContain("the installed version is kept");
    } finally {
      spy.mockRestore();
    }
    await expectOldFiles();
  });
});
