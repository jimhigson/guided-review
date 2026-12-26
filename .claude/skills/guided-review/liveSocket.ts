/* the one socket a page has with the server: a websocket, as small as one
   can be - the handshake, text frames each way (a long one in pieces, as a
   browser may send it), ping answered, close. Nothing else is needed of it:
   what goes over it is the review's state and its diffs one way
   (liveHub.ts), and the reader's actions the other. */

import { createHash } from "node:crypto";
import { type IncomingMessage } from "node:http";
import { type Duplex } from "node:stream";

export type LiveSocket = {
  send: (text: string) => void;
  close: () => void;
  onMessage: (listener: (text: string) => void) => void;
  onClose: (listener: () => void) => void;
};

const guid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const frame = (opcode: number, payload: Buffer): Buffer => {
  const length = payload.length;
  const head =
    length < 126 ? Buffer.from([0x80 | opcode, length])
    : length < 65_536 ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
    : (() => {
        const big = Buffer.alloc(10);
        big[0] = 0x80 | opcode;
        big[1] = 127;
        big.writeBigUInt64BE(BigInt(length), 2);
        return big;
      })();
  return Buffer.concat([head, payload]);
};

/** takes an upgrade request as a websocket - or refuses it, where it isn't
    one, or comes from a page some other site served */
export const acceptSocket = (request: IncomingMessage, socket: Duplex, host: string): LiveSocket | undefined => {
  const key = request.headers["sec-websocket-key"];
  const origin = request.headers.origin;
  // only the page this server served: another site's page can open a socket
  // to localhost as easily as it can post to it
  if (typeof key !== "string" || request.headers.upgrade?.toLowerCase() !== "websocket" || (origin !== undefined && new URL(origin).host !== host)) {
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return undefined;
  }
  const accept = createHash("sha1").update(key + guid).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  (socket as Duplex & { setNoDelay?: (on: boolean) => void }).setNoDelay?.(true);

  const messageListeners: ((text: string) => void)[] = [];
  const closeListeners: (() => void)[] = [];
  let open = true;
  let buffered = Buffer.alloc(0);
  let pieces: Buffer[] = [];

  const finish = (): void => {
    if (!open) {
      return;
    }
    open = false;
    for (const listener of closeListeners) {
      listener();
    }
  };

  socket.on("data", (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    for (;;) {
      if (buffered.length < 2) {
        return;
      }
      const first = buffered[0] ?? 0;
      const second = buffered[1] ?? 0;
      const final = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let at = 2;
      if (length === 126) {
        if (buffered.length < 4) return;
        length = buffered.readUInt16BE(2);
        at = 4;
      } else if (length === 127) {
        if (buffered.length < 10) return;
        length = Number(buffered.readBigUInt64BE(2));
        at = 10;
      }
      const mask = masked ? buffered.subarray(at, at + 4) : undefined;
      at += masked ? 4 : 0;
      if (buffered.length < at + length) {
        return;
      }
      const payload = Buffer.from(buffered.subarray(at, at + length));
      buffered = buffered.subarray(at + length);
      if (mask !== undefined) {
        for (let index = 0; index < payload.length; index += 1) {
          payload[index] = (payload[index] ?? 0) ^ (mask[index % 4] ?? 0);
        }
      }
      if (opcode === 0x8) {
        socket.end(frame(0x8, Buffer.alloc(0)));
        finish();
        return;
      }
      if (opcode === 0x9) {
        socket.write(frame(0xa, payload));
        continue;
      }
      if (opcode === 0x1 || opcode === 0x0) {
        pieces.push(payload);
        if (final) {
          const text = Buffer.concat(pieces).toString("utf8");
          pieces = [];
          for (const listener of messageListeners) {
            listener(text);
          }
        }
      }
    }
  });
  socket.on("close", finish);
  socket.on("end", finish);
  socket.on("error", finish);

  return {
    send: (text) => {
      if (open) {
        socket.write(frame(0x1, Buffer.from(text, "utf8")));
      }
    },
    close: () => {
      if (open) {
        socket.end(frame(0x8, Buffer.alloc(0)));
        finish();
      }
    },
    onMessage: (listener) => messageListeners.push(listener),
    onClose: (listener) => closeListeners.push(listener),
  };
};
