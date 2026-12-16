import assert from "node:assert/strict";
import http from "node:http";
import { describe, test } from "node:test";

import {
  FrameDecoder,
  MAX_FRAME_BYTES,
  OP_BINARY,
  OP_CONTINUATION,
  OP_PING,
  OP_TEXT,
  acceptWebSocket,
  connectWebSocket,
  encodeFrame,
} from "../server/websocket.ts";
import { delay } from "./helpers.ts";

describe("websocket frames", () => {
  test("reassembles a masked fragmented message split across chunks", () => {
    const decoder = new FrameDecoder(true);
    const first = encodeFrame(OP_TEXT, Buffer.from("hel"), true, false);
    const second = encodeFrame(OP_CONTINUATION, Buffer.from("lo"), true, true);
    const ping = encodeFrame(OP_PING, Buffer.from("z"), true, true);
    const head = decoder.push(first.subarray(0, 3));
    assert.equal(head.messages.length, 0);
    assert.equal(head.error, undefined);
    const rest = decoder.push(Buffer.concat([first.subarray(3), ping, second]));
    assert.equal(rest.error, undefined);
    const kinds = rest.messages.map((message) => message.opcode);
    assert.deepEqual(kinds, [OP_PING, OP_TEXT]);
    assert.equal(rest.messages[0]?.payload.toString(), "z");
    assert.equal(rest.messages[1]?.payload.toString(), "hello");
  });

  test("rejects an oversized frame from the header without buffering the payload", () => {
    const decoder = new FrameDecoder(true);
    const header = Buffer.alloc(14);
    header[0] = 0x82;
    header[1] = 0x80 | 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(MAX_FRAME_BYTES + 1, 6);
    header.writeUInt32BE(0x11223344, 10);
    const result = decoder.push(header);
    assert.equal(result.error?.code, 1009);
    assert.equal(result.messages.length, 0);
  });

  test("round-trips a 200 byte binary frame", () => {
    const payload = Buffer.alloc(200, 7);
    const frame = encodeFrame(OP_BINARY, payload, false, true);
    const decoder = new FrameDecoder(false);
    const result = decoder.push(frame);
    assert.equal(result.error, undefined);
    assert.equal(result.messages.length, 1);
    assert.ok(result.messages[0]?.payload.equals(payload));
  });

  test("echo server: fragmented text, ping/pong, and an oversize frame", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    server.on("upgrade", (req, socket, head) => {
      const ws = acceptWebSocket(req, socket, head);
      if (!ws) return;
      ws.onText = (text) => ws.sendText(text);
      ws.onBinary = (data) => ws.sendBinary(data);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const ws = await connectWebSocket(`ws://127.0.0.1:${port}/ws`);
      const texts: string[] = [];
      const pongs: string[] = [];
      let closeCode = 0;
      ws.onText = (text) => texts.push(text);
      ws.onPong = (data) => pongs.push(data.toString("utf8"));
      ws.onClose = (code) => {
        closeCode = code;
      };

      const payload = Buffer.from("fragmented-hello");
      ws.sendFrame(OP_TEXT, payload.subarray(0, 5), false);
      ws.sendFrame(OP_CONTINUATION, payload.subarray(5), true);
      ws.sendFrame(OP_PING, Buffer.from("xyz"), true);

      const start = Date.now();
      while ((texts.length === 0 || pongs.length === 0) && Date.now() - start < 2000) {
        await delay(20);
      }
      assert.deepEqual(texts, ["fragmented-hello"]);
      assert.deepEqual(pongs, ["xyz"]);

      const header = Buffer.alloc(14);
      header[0] = 0x81;
      header[1] = 0x80 | 127;
      header.writeUInt32BE(0, 2);
      header.writeUInt32BE(MAX_FRAME_BYTES + 1, 6);
      ws.socket.write(header);
      const started = Date.now();
      while (closeCode === 0 && Date.now() - started < 2000) await delay(20);
      assert.equal(closeCode, 1009);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
