/**
 * The screens never ask WebKit for an animated scroll (`behavior: "smooth"`, `scroll-behavior: smooth`). On macOS the
 * window's scrolling tree keeps the animation of a scroller that is removed while it runs as active for good; from
 * then on every frame makes the app's main thread wait on WebKit's scrolling thread, which waits on it in turn, and
 * the window stops answering (IPC, WebDriver) until the app is restarted. A scroll jumps; a flash shows where.
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOTS = [
  join(import.meta.dirname, "..", "..", "..", "packages", "ui", "src"),
  join(import.meta.dirname, "..", "src"),
];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return /\.(tsx?|css)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [path] : [];
  });
}

test("wkwebview_the_screens_ask_for_no_animated_scroll", () => {
  const animated = /behavior\s*:\s*["']smooth["']|scroll-behavior\s*:\s*smooth/;
  const found = ROOTS.flatMap(sources).flatMap((file) =>
    readFileSync(file, "utf8")
      .split("\n")
      .flatMap((line, i) =>
        animated.test(line) ? [`${relative(process.cwd(), file)}:${i + 1}`] : [],
      ),
  );
  expect(sources(ROOTS[0] ?? "").length).toBeGreaterThan(10);
  expect(found).toEqual([]);
});
