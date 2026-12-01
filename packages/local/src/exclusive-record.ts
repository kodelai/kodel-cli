/**
 * The file handling a record held by one process at a time shares (`kodel serve`'s record, the
 * node's): read it, write it so a reader sees the old text or the new, and remove a record whose
 * holder is gone behind a guard, only if its text is still what was judged.
 */
import { open, readFile, rename, rm, stat } from "node:fs/promises";

/** A takeover guard file older than this was left by a process that died while taking over. */
const GUARD_STALE_MS = 5_000;

export const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export const isBusy = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException).code;
  return (
    code === "EEXIST" ||
    (process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY"))
  );
};

export async function readText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/** Write so that a reader sees the old text or the new; Windows may refuse a rename over an open file for a moment. */
export async function writeAtomic(file: string, text: string, pid: number): Promise<void> {
  const tmp = `${file}.tmp-${pid}`;
  await rm(tmp, { force: true });
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(text);
  } finally {
    await handle.close();
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(tmp, file);
      return;
    } catch (error) {
      if (!isBusy(error) || attempt >= 5) {
        await rm(tmp, { force: true });
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}

/** Remove a record whose process is gone; one taker at a time, and only the text that was judged. */
export async function takeOver(file: string, judged: string): Promise<void> {
  const guard = `${file}.takeover`;
  let held: Awaited<ReturnType<typeof open>>;
  try {
    held = await open(guard, "wx");
  } catch (error) {
    if (!isBusy(error)) throw error;
    const modified = await stat(guard).then(
      (s) => s.mtimeMs,
      () => Date.now(),
    );
    if (Date.now() - modified > GUARD_STALE_MS) await rm(guard, { force: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    return;
  }
  try {
    await held.close();
    if ((await readText(file)) === judged) await rm(file, { force: true });
  } finally {
    await rm(guard, { force: true });
  }
}
