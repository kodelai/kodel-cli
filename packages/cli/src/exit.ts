/**
 * Ends the process once what it wrote has left it. On a pipe Node writes stdout and stderr later, and `process.exit`
 * drops what is still queued: `kodel agent ls --json` was cut at 64 KiB, so whoever read it (`manager_start_task`,
 * `kodel serve`) got no JSON.
 */
export async function exitWhenFlushed(
  code: number,
  streams: readonly NodeJS.WriteStream[] = [process.stdout, process.stderr],
): Promise<never> {
  await Promise.all(streams.map(flushed));
  process.exit(code);
}

/** Resolves once every earlier write to `stream` is done: a write's callback comes after those queued before it. */
function flushed(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((done) => {
    // A closed reader (`kodel … | head`) is not ours to report: without a listener its `error` would end the process.
    if (stream.listenerCount("error") === 0) stream.on("error", () => {});
    try {
      stream.write("", () => done());
    } catch {
      done();
    }
  });
}
