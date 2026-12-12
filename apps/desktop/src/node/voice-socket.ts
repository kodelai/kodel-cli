// The socket of a talk in the window (`docs/voice.md`): Rust opens the node's WebSocket and carries it through a
// channel (`src-tauri/src/node/voice.rs`), since the window reaches the node only through Rust. This gives the screens
// the part of a browser's WebSocket they use (`VoiceSocket` of `@kodel-ai/ui`).
import type { VoiceSocket } from "@kodel-ai/ui";
import { Channel } from "@tauri-apps/api/core";
import * as bridge from "../bridge.ts";

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

/** The calls the socket makes; the bridge's own, or a test's. */
export interface VoiceBridge {
  voiceOpen(path: string, channel: Channel<bridge.VoiceMessage>): Promise<number>;
  voiceSend(id: number, message: { text: string } | { audio: string }): Promise<void>;
  voiceClose(id: number): Promise<void>;
}

export function base64Of(data: ArrayBuffer): string {
  const bytes = new Uint8Array(data);
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(text);
}

export function bytesOf(base64: string): ArrayBuffer {
  const text = atob(base64);
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out.buffer;
}

export class IpcVoiceSocket implements VoiceSocket {
  binaryType = "arraybuffer";
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  #state = CONNECTING;
  #id: number | undefined;
  // What came before the open was answered: delivered after `onopen`, as a browser would.
  #early: bridge.VoiceMessage[] = [];
  #closeAsked = false;

  constructor(
    path: string,
    private readonly calls: VoiceBridge = bridge,
  ) {
    const channel = new Channel<bridge.VoiceMessage>((message) => {
      if (this.#state === CONNECTING) this.#early.push(message);
      else this.#deliver(message);
    });
    calls.voiceOpen(path, channel).then(
      (id) => {
        this.#id = id;
        if (this.#closeAsked) {
          this.#state = CLOSING;
          // As `close` does: a close Rust refuses comes on no channel, so the socket says it here.
          void calls.voiceClose(id).catch(() => this.#closed(1006));
        } else {
          this.#state = OPEN;
          this.onopen?.();
        }
        for (const message of this.#early.splice(0)) this.#deliver(message);
      },
      () => this.#closed(1006),
    );
  }

  get readyState(): number {
    return this.#state;
  }

  send(data: string | ArrayBuffer): void {
    const id = this.#id;
    if (this.#state !== OPEN || id === undefined) return;
    const message = typeof data === "string" ? { text: data } : { audio: base64Of(data) };
    // A piece that cannot be sent is lost, as on a socket that broke; its close follows on the channel.
    void this.calls.voiceSend(id, message).catch(() => undefined);
  }

  close(): void {
    if (this.#state === CLOSING || this.#state === CLOSED) return;
    if (this.#id === undefined) {
      this.#closeAsked = true;
      return;
    }
    this.#state = CLOSING;
    void this.calls.voiceClose(this.#id).catch(() => this.#closed(1006));
  }

  #deliver(message: bridge.VoiceMessage): void {
    if (this.#state === CLOSED) return;
    if (message.kind === "closed") this.#closed(message.code);
    else if (message.kind === "text") this.onmessage?.({ data: message.text });
    else this.onmessage?.({ data: bytesOf(message.data) });
  }

  #closed(code: number): void {
    if (this.#state === CLOSED) return;
    this.#state = CLOSED;
    this.onclose?.({ code });
  }
}
