import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";

export const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const MAX_FRAME_BYTES = 1024 * 1024;
export const MAX_MESSAGE_BYTES = 1024 * 1024;

export const OP_CONTINUATION = 0x0;
export const OP_TEXT = 0x1;
export const OP_BINARY = 0x2;
export const OP_CLOSE = 0x8;
export const OP_PING = 0x9;
export const OP_PONG = 0xa;

export type WsMessage = { opcode: number; payload: Buffer };
export type WsError = { code: number; reason: string };
export type DecodeResult = { messages: WsMessage[]; error?: WsError };

export type WsRole = "server" | "client";

/**
 * Incremental RFC 6455 frame parser.
 * Server mode requires masked frames. Client mode requires unmasked frames.
 * Fragmented data frames are reassembled. Control frames may arrive mid-message.
 */
export class FrameDecoder {
  private buf = Buffer.alloc(0);
  private dead = false;
  private fragOpcode = 0;
  private fragParts: Buffer[] = [];
  private fragLen = 0;
  private expectMasked: boolean;

  constructor(expectMasked: boolean) {
    this.expectMasked = expectMasked;
  }

  push(chunk: Buffer): DecodeResult {
    if (this.dead || chunk.length === 0) return { messages: [] };
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const messages: WsMessage[] = [];
    let o = 0;
    const avail = () => this.buf.length - o;

    while (avail() >= 2) {
      const b0 = this.buf[o] ?? 0;
      const b1 = this.buf[o + 1] ?? 0;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let header = 2;
      if (rsv !== 0) return this.die(messages, o, 1002, "Reserved bits set");
      if (masked !== this.expectMasked) return this.die(messages, o, 1002, "Bad mask bit");

      const isControl = (opcode & 0x8) !== 0;
      if (isControl) {
        if (!fin || len > 125) return this.die(messages, o, 1002, "Bad control frame");
        if (opcode !== OP_CLOSE && opcode !== OP_PING && opcode !== OP_PONG) {
          return this.die(messages, o, 1002, "Bad opcode");
        }
      } else if (opcode !== OP_CONTINUATION && opcode !== OP_TEXT && opcode !== OP_BINARY) {
        return this.die(messages, o, 1002, "Bad opcode");
      }

      if (len === 126) {
        if (avail() < 4) break;
        len = this.buf.readUInt16BE(o + 2);
        header = 4;
      } else if (len === 127) {
        if (avail() < 10) break;
        const hi = this.buf.readUInt32BE(o + 2);
        const lo = this.buf.readUInt32BE(o + 6);
        if (hi !== 0 || lo > MAX_FRAME_BYTES) return this.die(messages, o, 1009, "Message too big");
        len = lo;
        header = 10;
      }
      if (len > MAX_FRAME_BYTES) return this.die(messages, o, 1009, "Message too big");

      const maskLen = masked ? 4 : 0;
      const total = header + maskLen + len;
      if (avail() < total) break;

      let payload: Buffer;
      if (len === 0) {
        payload = Buffer.alloc(0);
      } else if (masked) {
        const mask = this.buf.subarray(o + header, o + header + 4);
        const raw = this.buf.subarray(o + header + 4, o + total);
        payload = Buffer.alloc(len);
        for (let i = 0; i < len; i++) payload[i] = (raw[i] ?? 0) ^ (mask[i & 3] ?? 0);
      } else {
        payload = Buffer.from(this.buf.subarray(o + header, o + total));
      }
      o += total;

      const absorbed = this.absorb(fin, opcode, payload);
      if (absorbed.error) return this.die(messages, o, absorbed.error.code, absorbed.error.reason);
      if (absorbed.message) messages.push(absorbed.message);
    }

    this.buf = o === 0 ? this.buf : o >= this.buf.length ? Buffer.alloc(0) : Buffer.from(this.buf.subarray(o));
    return { messages };
  }

  private absorb(
    fin: boolean,
    opcode: number,
    payload: Buffer,
  ): { message?: WsMessage; error?: WsError } {
    const isControl = (opcode & 0x8) !== 0;
    if (isControl) return { message: { opcode, payload } };
    if (opcode === OP_CONTINUATION) {
      if (this.fragOpcode === 0) return { error: { code: 1002, reason: "Unexpected continuation" } };
      if (this.fragLen + payload.length > MAX_MESSAGE_BYTES) {
        return { error: { code: 1009, reason: "Message too big" } };
      }
      this.fragParts.push(payload);
      this.fragLen += payload.length;
      if (!fin) return {};
      const full = Buffer.concat(this.fragParts, this.fragLen);
      const op = this.fragOpcode;
      this.fragOpcode = 0;
      this.fragParts = [];
      this.fragLen = 0;
      return { message: { opcode: op, payload: full } };
    }
    if (this.fragOpcode !== 0) return { error: { code: 1002, reason: "Fragment interrupted" } };
    if (payload.length > MAX_MESSAGE_BYTES) return { error: { code: 1009, reason: "Message too big" } };
    if (!fin) {
      this.fragOpcode = opcode;
      this.fragParts = [payload];
      this.fragLen = payload.length;
      return {};
    }
    return { message: { opcode, payload } };
  }

  private die(messages: WsMessage[], _offset: number, code: number, reason: string): DecodeResult {
    this.dead = true;
    this.buf = Buffer.alloc(0);
    this.fragOpcode = 0;
    this.fragParts = [];
    this.fragLen = 0;
    return { messages, error: { code, reason } };
  }
}

export function encodeFrame(opcode: number, payload: Buffer, mask: boolean, fin = true): Buffer {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen = 4;
  else if (len > 0xffff) headerLen = 10;
  if (mask) headerLen += 4;
  const out = Buffer.alloc(headerLen + len);
  out[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  let offset = 2;
  const maskBit = mask ? 0x80 : 0;
  if (len < 126) {
    out[1] = maskBit | len;
  } else if (len <= 0xffff) {
    out[1] = maskBit | 126;
    out.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    out[1] = maskBit | 127;
    out.writeUInt32BE(0, 2);
    out.writeUInt32BE(len, 6);
    offset = 10;
  }
  if (mask) {
    const key = randomBytes(4);
    key.copy(out, offset);
    offset += 4;
    for (let i = 0; i < len; i++) out[offset + i] = (payload[i] ?? 0) ^ (key[i & 3] ?? 0);
  } else if (len > 0) {
    payload.copy(out, offset);
  }
  return out;
}

function closePayload(code: number, reason: string): Buffer {
  const reasonBuf = Buffer.from(reason).subarray(0, 120);
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  return payload;
}

function decodeUtf8(buf: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

function validCloseCode(code: number): boolean {
  if (code === 1004 || code === 1005 || code === 1006 || code === 1015) return false;
  if (code >= 1000 && code <= 1014) return true;
  return code >= 3000 && code <= 4999;
}

export class WebSocketConnection {
  private decoder: FrameDecoder;
  private failed = false;
  private emitted = false;
  readonly socket: Socket;
  readonly role: WsRole;

  onText: ((text: string) => void) | null = null;
  onBinary: ((data: Buffer) => void) | null = null;
  onPong: ((data: Buffer) => void) | null = null;
  onClose: ((code: number, reason: string) => void) | null = null;

  constructor(socket: Socket, role: WsRole) {
    this.socket = socket;
    this.role = role;
    this.decoder = new FrameDecoder(role === "server");
    socket.setNoDelay(true);
    socket.on("data", (chunk: Buffer) => {
      if (this.failed) return;
      try {
        this.ingest(chunk);
      } catch (err) {
        console.error("websocket error", err);
        this.fail(1011, "Internal error");
      }
    });
    socket.on("error", () => {
      this.emitClose(1006, "socket error");
    });
    socket.on("close", () => {
      this.emitClose(1006, "socket closed");
    });
  }

  ingest(chunk: Buffer): void {
    const { messages, error } = this.decoder.push(chunk);
    for (const message of messages) {
      if (this.failed) return;
      this.dispatch(message);
    }
    if (error && !this.failed) this.fail(error.code, error.reason);
  }

  sendText(text: string): void {
    this.sendData(OP_TEXT, Buffer.from(text, "utf8"));
  }

  sendBinary(data: Buffer): void {
    this.sendData(OP_BINARY, data);
  }

  sendPing(data = Buffer.alloc(0)): void {
    this.sendData(OP_PING, data);
  }

  /** Test helper: write one frame, optionally not final (for fragmentation). */
  sendFrame(opcode: number, payload: Buffer, fin = true): void {
    if (this.failed || this.socket.destroyed) return;
    this.socket.write(encodeFrame(opcode, payload, this.role === "client", fin));
  }

  private sendData(opcode: number, payload: Buffer): void {
    if (this.failed || this.socket.destroyed) return;
    if (this.socket.writableLength > 2 * 1024 * 1024) {
      this.fail(1008, "Slow consumer");
      return;
    }
    this.socket.write(encodeFrame(opcode, payload, this.role === "client", true));
  }

  close(code = 1000, reason = ""): void {
    this.fail(code, reason);
  }

  private dispatch(message: WsMessage): void {
    if (message.opcode === OP_TEXT) {
      const text = decodeUtf8(message.payload);
      if (text === null) {
        this.fail(1007, "Invalid UTF-8");
        return;
      }
      this.onText?.(text);
      return;
    }
    if (message.opcode === OP_BINARY) {
      this.onBinary?.(message.payload);
      return;
    }
    if (message.opcode === OP_PING) {
      if (!this.failed) this.socket.write(encodeFrame(OP_PONG, message.payload, this.role === "client"));
      return;
    }
    if (message.opcode === OP_PONG) {
      this.onPong?.(message.payload);
      return;
    }
    if (message.opcode === OP_CLOSE) this.handleClose(message.payload);
  }

  private handleClose(payload: Buffer): void {
    if (payload.length === 1) {
      this.fail(1002, "Bad close frame");
      return;
    }
    let code = 1000;
    let reason = "";
    if (payload.length >= 2) {
      code = payload.readUInt16BE(0);
      if (!validCloseCode(code)) {
        this.fail(1002, "Bad close code");
        return;
      }
      if (payload.length > 2) {
        const decoded = decodeUtf8(payload.subarray(2));
        if (decoded === null) {
          this.fail(1007, "Bad close reason");
          return;
        }
        reason = decoded;
      }
    }
    this.fail(code, reason);
  }

  private fail(code: number, reason: string): void {
    if (this.failed) return;
    this.failed = true;
    const frame = encodeFrame(OP_CLOSE, closePayload(code, reason), this.role === "client");
    try {
      if (!this.socket.destroyed) {
        this.socket.write(frame, () => {
          try {
            this.socket.end();
          } catch {
            // already closing
          }
        });
      }
    } catch {
      try {
        this.socket.destroy();
      } catch {
        // already gone
      }
    }
    this.emitClose(code, reason);
  }

  private emitClose(code: number, reason: string): void {
    if (this.emitted) return;
    this.emitted = true;
    this.onClose?.(code, reason);
  }
}

function headerHasToken(value: string | string[] | undefined, token: string): boolean {
  const raw = Array.isArray(value) ? value.join(",") : (value ?? "");
  return raw
    .toLowerCase()
    .split(",")
    .map((part) => part.trim())
    .includes(token.toLowerCase());
}

/** Complete a WebSocket handshake on an upgraded socket. Returns null and answers 400 on failure. */
export function acceptWebSocket(req: IncomingMessage, socket: Socket, head: Buffer): WebSocketConnection | null {
  if (!headerHasToken(req.headers.upgrade, "websocket") || !headerHasToken(req.headers.connection, "upgrade")) {
    rejectSocket(socket, 400, "Bad Upgrade");
    return null;
  }
  if (req.headers["sec-websocket-version"] !== "13") {
    rejectSocket(socket, 400, "Bad WebSocket version");
    return null;
  }
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || Buffer.from(key, "base64").length !== 16) {
    rejectSocket(socket, 400, "Bad WebSocket key");
    return null;
  }
  const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      "\r\n",
  );
  const ws = new WebSocketConnection(socket, "server");
  if (head.length > 0) ws.ingest(head);
  return ws;
}

export function rejectSocket(socket: Socket, status: number, message: string): void {
  const reason = status === 401 ? "Unauthorized" : status === 403 ? "Forbidden" : status === 404 ? "Not Found" : "Bad Request";
  const body = `${message}\n`;
  const head =
    `HTTP/1.1 ${status} ${reason}\r\n` +
    "Content-Type: text/plain; charset=utf-8\r\n" +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    "Connection: close\r\n" +
    "X-Content-Type-Options: nosniff\r\n" +
    "\r\n";
  try {
    socket.write(head + body, () => {
      socket.end();
    });
  } catch {
    socket.destroy();
  }
}

export function connectWebSocket(
  urlStr: string,
  headers: Record<string, string> = {},
  rejectUnauthorized = true,
): Promise<WebSocketConnection> {
  const url = new URL(urlStr);
  const isTls = url.protocol === "wss:" || url.protocol === "https:";
  const key = randomBytes(16).toString("base64");
  const lib = isTls ? https : http;
  const port = url.port ? Number(url.port) : isTls ? 443 : 80;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        protocol: isTls ? "https:" : "http:",
        hostname: url.hostname,
        port,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": key,
          ...headers,
        },
        rejectUnauthorized,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const err = new Error(
            `WebSocket upgrade failed: ${res.statusCode} ${Buffer.concat(chunks).toString("utf8").slice(0, 300)}`,
          ) as Error & { statusCode?: number };
          err.statusCode = res.statusCode;
          reject(err);
        });
      },
    );
    req.on("upgrade", (res, socket, head) => {
      const accept = res.headers["sec-websocket-accept"];
      const expected = createHash("sha1").update(key + WS_GUID).digest("base64");
      if (accept !== expected) {
        socket.destroy();
        reject(new Error("Bad Sec-WebSocket-Accept"));
        return;
      }
      const ws = new WebSocketConnection(socket, "client");
      if (head.length > 0) ws.ingest(head);
      resolve(ws);
    });
    req.on("error", reject);
    req.end();
  });
}
