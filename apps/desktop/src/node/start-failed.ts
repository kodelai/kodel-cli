// What the window says when the app could not start the node of this computer: a heading and one sentence a person
// can act on. The shell's code and kodel's own line stay under "Details".

export interface StartFailedText {
  title: string;
  /** What to do, in a sentence. */
  text: string;
}

const PORT_TAKEN = /port (\d+) on (\S+) is taken/;

export function startFailedText(code: string, message: string): StartFailedText {
  const port = PORT_TAKEN.exec(message);
  if (port) {
    return {
      title: `Port ${port[1]} is busy`,
      text: `Another program listens on ${port[2]}:${port[1]}, often an SSH tunnel or a second kodel node. Close it and try again.`,
    };
  }
  switch (code) {
    case "KODEL_NOT_FOUND":
      return {
        title: "kodel was not found",
        text: "Install kodel, or point the app at it with KODEL_DESKTOP_KODEL, and try again.",
      };
    case "NODE_START_TIMEOUT":
      return {
        title: "The node did not come up in time",
        text: "It may still be starting. Try again in a moment; if it keeps failing, its log says why.",
      };
    case "NODE_NOT_ANSWERING":
      return {
        title: "The node does not answer",
        text: "A node runs here but does not reply. Stop it (kodel daemon stop) and try again.",
      };
    default:
      return {
        title: "The node did not start",
        text: "kodel stopped while starting. The details below say why.",
      };
  }
}
