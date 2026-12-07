/** What `readHiddenLine` reads from: a terminal's input (`process.stdin` on a TTY). */
export interface HiddenInput {
  setRawMode?(raw: boolean): unknown;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

/**
 * Ask for one line at a terminal without echoing it (a secret's value): the question goes to `output`, the keys are
 * read in raw mode up to Enter, Backspace takes back the last character, and Ctrl-C or Ctrl-D on an empty line give up
 * (`undefined`).
 */
export function readHiddenLine(
  input: HiddenInput,
  output: { write(text: string): unknown },
  question: string,
): Promise<string | undefined> {
  output.write(question);
  return new Promise((resolve) => {
    let line = "";
    const done = (value: string | undefined) => {
      input.off("data", onData);
      input.setRawMode?.(false);
      input.pause();
      output.write("\n");
      resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      for (const ch of chunk.toString()) {
        if (ch === "\r" || ch === "\n") return done(line);
        if (ch === "\u0003") return done(undefined);
        if (ch === "\u0004") {
          if (line === "") return done(undefined);
          return done(line);
        }
        if (ch === "\u007f" || ch === "\b") line = [...line].slice(0, -1).join("");
        else if (ch >= " ") line += ch;
      }
    };
    input.setRawMode?.(true);
    input.on("data", onData);
    input.resume();
  });
}
