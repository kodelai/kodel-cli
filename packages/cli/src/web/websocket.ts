/**
 * The server side of a WebSocket (RFC 6455), as small as the node needs: the handshake, whole messages of text or
 * binary (fragments joined), ping and close. The node's one WebSocket is the voice of a manager (`docs/voice.md`); a
 * forwarded port's WebSocket is piped as bytes and never parsed here.
 */
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** The largest message taken from a client; more closes the connection (1009). */
export const WS_MAX_MESSAGE = 1024 * 1024;

/** How long a socket the node closed may take to close its side before it is cut. */
export const WS_CLOSE_WAIT_MS = 5_000;

/** A close code a peer may send (RFC 6455, 7.4): 1005, 1006, 1015 and the unassigned ones never come on the wire. */
export function peerCloseCode(code: number): boolean {
  return (
    (code >= 1000 && code <= 1003) ||
    (code >= 1007 && code <= 1011) ||
    (code >= 3000 && code <= 4999)
  );
}

export type WsMessage = { kind: "text"; text: string } | { kind: "binary"; data: Buffer };

export interface WsConnection {
  sendText(text: string): void;
  sendBinary(data: Uint8Array): void;
  /** Sends a close frame and ends the socket; a second call does nothing. */
  close(code?: number, reason?: string): void;
  onMessage(listener: (message: WsMessage) => void): void;
  /** Once, however the connection ended. */
  onClose(listener: (code: number) => void): void;
  readonly open: boolean;
}

/** Whether a request asks for a WebSocket, and its key when it does it right. */
export function websocketKey(req: IncomingMessage): string | undefined {
  if ((req.headers.upgrade ?? "").toLowerCase() !== "websocket") return undefined;
  if (req.headers["sec-websocket-version"] !== "13") return undefined;
  const key = req.headers["sec-websocket-key"];
  return typeof key === "string" && /^[A-Za-z0-9+/]{22}==$/.test(key) ? key : undefined;
}

export function acceptKey(key: string): string {
  return createHash("sha1")
    .update(key + GUID)
    .digest("base64");
}

/** Answers an upgrade with a plain HTTP response and ends the socket. */
export function refuseUpgrade(socket: Duplex, status: number, body: string): void {
  const text = Buffer.from(body);
  socket.end(
    `HTTP/1.1 ${status} ${status === 426 ? "Upgrade Required" : "Refused"}\r\n` +
      "content-type: application/json; charset=utf-8\r\n" +
      `content-length: ${text.length}\r\n` +
      "connection: close\r\n\r\n" +
      text.toString(),
  );
}

export function frame(opcode: number, payload: Uint8Array): Buffer {
  const length = payload.length;
  const head =
    length < 126 ? Buffer.alloc(2) : length < 65_536 ? Buffer.alloc(4) : Buffer.alloc(10);
  head[0] = 0x80 | opcode;
  if (length < 126) head[1] = length;
  else if (length < 65_536) {
    head[1] = 126;
    head.writeUInt16BE(length, 2);
  } else {
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([head, payload]);
}

/** Completes the handshake of a request `websocketKey` took, and reads and writes frames on its socket. */
export function acceptWebSocket(socket: Duplex, key: string, head: Buffer): WsConnection {
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n" +
      `sec-websocket-accept: ${acceptKey(key)}\r\n\r\n`,
  );
  const messages: ((message: WsMessage) => void)[] = [];
  const closes: ((code: number) => void)[] = [];
  let open = true;
  let buffered: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let parts: Buffer[] = [];
  let partsLength = 0;
  let partsOpcode = 0;

  const finish = (code: number) => {
    if (!open) return;
    open = false;
    for (const listener of closes) listener(code);
  };
  const close = (code = 1000, reason = "") => {
    if (!open) return;
    const body = Buffer.alloc(2 + Buffer.byteLength(reason));
    body.writeUInt16BE(code, 0);
    body.write(reason, 2);
    socket.end(frame(0x8, body));
    // A peer that keeps sending after the close is not read, and one that never closes its side is cut.
    setTimeout(() => socket.destroy(), WS_CLOSE_WAIT_MS).unref?.();
    finish(code);
  };
  const deliver = (opcode: number, payload: Buffer) => {
    const message: WsMessage =
      opcode === 0x1
        ? { kind: "text", text: payload.toString("utf8") }
        : { kind: "binary", data: payload };
    for (const listener of messages) listener(message);
  };

  const read = () => {
    while (open) {
      if (buffered.length < 2) return;
      const b0 = buffered[0] ?? 0;
      const b1 = buffered[1] ?? 0;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      // A client masks every frame (RFC 6455, 5.1): one that does not is not a browser's.
      if ((b1 & 0x80) === 0) return close(1002, "unmasked frame");
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffered.length < 4) return;
        length = buffered.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffered.length < 10) return;
        const big = buffered.readBigUInt64BE(2);
        if (big > BigInt(WS_MAX_MESSAGE)) return close(1009, "too big");
        length = Number(big);
        offset = 10;
      }
      if (length > WS_MAX_MESSAGE) return close(1009, "too big");
      if (buffered.length < offset + 4 + length) return;
      const mask = buffered.subarray(offset, offset + 4);
      const payload = Buffer.from(buffered.subarray(offset + 4, offset + 4 + length));
      for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
      buffered = buffered.subarray(offset + 4 + length);

      if (opcode === 0x8) {
        // No code is a plain close; a code no peer may send is a fault of the protocol, and the answer says so.
        if (payload.length < 2) close(1000);
        else {
          const code = payload.readUInt16BE(0);
          close(peerCloseCode(code) ? code : 1002);
        }
        return;
      }
      if (opcode === 0x9) {
        socket.write(frame(0xa, payload));
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x1 || opcode === 0x2) {
        if (parts.length > 0) return close(1002, "a new message before the last ended");
        if (fin) {
          deliver(opcode, payload);
          continue;
        }
        partsOpcode = opcode;
      } else if (opcode !== 0x0 || parts.length === 0) {
        return close(1002, "unknown frame");
      }
      parts.push(payload);
      partsLength += payload.length;
      if (partsLength > WS_MAX_MESSAGE) return close(1009, "too big");
      if (fin) {
        const whole = Buffer.concat(parts);
        parts = [];
        partsLength = 0;
        deliver(partsOpcode, whole);
      }
    }
  };

  socket.on("data", (chunk: Buffer) => {
    if (!open) return;
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
    read();
  });
  socket.on("close", () => finish(1006));
  socket.on("error", () => finish(1006));
  // The bytes that came with the upgrade are read once a listener can take their messages.
  queueMicrotask(read);

  return {
    sendText(text) {
      if (open) socket.write(frame(0x1, Buffer.from(text)));
    },
    sendBinary(data) {
      if (open) socket.write(frame(0x2, data));
    },
    close,
    onMessage(listener) {
      messages.push(listener);
    },
    onClose(listener) {
      closes.push(listener);
    },
    get open() {
      return open;
    },
  };
}
