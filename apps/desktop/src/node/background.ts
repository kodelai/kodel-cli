/**
 * The nodes the window does not show, watched all the same: one stream of each paired node other than the open one,
 * so a gate, a pause or a failure on any of them is told (`notes.ts`) and counted in the tray while the window shows
 * another node, or none (it is hidden). The open node is watched through the stream its screens open (`watch.ts`):
 * never two streams of one node.
 */
import type { EventStream } from "@kodel-ai/node-client";

export class BackgroundWatch {
  private readonly streams = new Map<string, EventStream>();

  /** `open` starts the stream of a node; `fetchEvents` tries it again by itself until it is closed. */
  constructor(private readonly open: (node: string) => EventStream) {}

  /** Watches exactly `nodes`: opens a stream for each one not watched yet, closes those no longer named. */
  sync(nodes: readonly string[]): void {
    const keep = new Set(nodes);
    for (const [node, stream] of this.streams) {
      if (keep.has(node)) continue;
      stream.close();
      this.streams.delete(node);
    }
    for (const node of keep) {
      if (!this.streams.has(node)) this.streams.set(node, this.open(node));
    }
  }

  /** The nodes watched now. */
  watched(): string[] {
    return [...this.streams.keys()];
  }

  close(): void {
    this.sync([]);
  }
}
