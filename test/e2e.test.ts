import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { MAX_FRAME_BYTES, OP_CONTINUATION, OP_PING, OP_TEXT } from "../server/websocket.ts";
import {
  PASSWORD,
  delay,
  login,
  openTerm,
  originFor,
  request,
  setPassword,
  startServer,
  type RunningServer,
  type TermClient,
} from "./helpers.ts";

async function boot(extra: { session?: string; tls?: { cert: string; key: string } } = {}): Promise<{
  dir: string;
  server: RunningServer;
}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tn-e2e-"));
  await setPassword(dir);
  if (extra.session) fs.writeFileSync(path.join(dir, "session.json"), extra.session);
  const server = await startServer({
    configDir: dir,
    tlsCert: extra.tls?.cert,
    tlsKey: extra.tls?.key,
  });
  return { dir, server };
}

describe("server", { concurrency: false }, () => {
  test("login, rate limit, cookie flags, and unauthenticated refusals", { timeout: 30_000 }, async () => {
    const { server } = await boot();
    try {
      const port = server.port;
      const app = await request(port, { path: "/static/app.js" });
      assert.equal(app.status, 401);
      assert.equal(app.body, "Unauthorized\n");
      assert.equal(app.headers["x-content-type-options"], "nosniff");
      assert.equal(app.headers["x-frame-options"], "DENY");
      assert.match(String(app.headers["content-security-policy"]), /script-src 'self'/);
      assert.match(String(app.headers["content-security-policy"]), /frame-ancestors 'none'/);
      assert.equal(app.headers["referrer-policy"], "same-origin");

      const loginPage = await request(port, { path: "/" });
      assert.equal(loginPage.status, 200);
      assert.match(loginPage.body, /name="password"/);
      assert.doesNotMatch(loginPage.body, /xterm\.mjs/);

      const css = await request(port, { path: "/static/login.css" });
      assert.equal(css.status, 200);
      assert.match(css.body, /color-scheme/);

      const wrong = await login(port, "not-the-password");
      assert.equal(wrong.status, 401);
      assert.equal(wrong.cookie, null);
      assert.match(wrong.body, /Wrong password/);

      let last = wrong;
      for (let i = 0; i < 4; i++) last = await login(port, "not-the-password");
      assert.equal(last.status, 429);
      assert.match(String(last.headers["retry-after"]), /^\d+$/);

      const blocked = await login(port, PASSWORD);
      assert.equal(blocked.status, 429);

      const waitSec = Number(last.headers["retry-after"] ?? 2);
      await delay((waitSec + 1) * 1000);
      const ok = await login(port, PASSWORD);
      assert.equal(ok.status, 303);
      assert.ok(ok.cookie?.startsWith("tn_session="));
      assert.match(ok.setCookie, /HttpOnly/);
      assert.match(ok.setCookie, /SameSite=Strict/);
      assert.doesNotMatch(ok.setCookie, /Secure/);

      const authed = await request(port, { path: "/", headers: { Cookie: ok.cookie ?? "" } });
      assert.equal(authed.status, 200);
      assert.match(authed.body, /\/static\/app\.js/);
      assert.match(authed.body, /xterm\.css/);

      const me = await request(port, { path: "/api/me" });
      assert.equal(me.status, 401);

      let wsStatus = 0;
      try {
        await openTerm(port, "tn_session=nope");
      } catch (err) {
        wsStatus = (err as { statusCode?: number }).statusCode ?? 0;
      }
      assert.equal(wsStatus, 401);

      let originStatus = 0;
      try {
        const { connectWebSocket } = await import("../server/websocket.ts");
        await connectWebSocket(`ws://127.0.0.1:${port}/ws`, {
          Origin: "http://evil.example",
          Cookie: ok.cookie ?? "",
          Host: `127.0.0.1:${port}`,
        });
      } catch (err) {
        originStatus = (err as { statusCode?: number }).statusCode ?? 0;
      }
      assert.equal(originStatus, 403);

      const client = await openTerm(port, ok.cookie ?? "");
      const hello = await client.waitText((msg) => msg.t === "hello");
      assert.equal(Array.isArray(hello.tabs), true);
    } finally {
      await server.stop();
    }
  });

  test("shell, resize, vim, ctrl-c, reattach, and a second client", { timeout: 40_000 }, async () => {
    const { server } = await boot();
    try {
      const port = server.port;
      const auth = await login(port, PASSWORD);
      assert.ok(auth.cookie);
      const client = await openTerm(port, auth.cookie);
      const hello = await client.waitText((msg) => msg.t === "hello");
      const tabs = hello.tabs as Array<{ id: string }>;
      const tabId = String(tabs[0]?.id ?? hello.active ?? "");
      assert.ok(tabId);
      client.send({ t: "select", id: tabId });
      await client.waitText((msg) => msg.t === "replay-end");

      client.sendInput(tabId, "printf 'READY_%s\\n' $$\n");
      const ready = await client.waitOutput(/READY_\d+/);
      const pid = Number(/READY_(\d+)/.exec(ready)?.[1] ?? "0");
      assert.ok(pid > 1);

      client.send({ t: "resize", id: tabId, cols: 73, rows: 21 });
      await delay(200);
      client.sendInput(tabId, "printf 'SIZE=%s,%s\\n' \"$(tput cols)\" \"$(tput lines)\"\n");
      await client.waitOutput("SIZE=73,21");

      client.sendInput(
        tabId,
        "vim -Nu NONE -n -c 'set shortmess+=I' -c 'call setline(1,\"VIM_RENDER_\" . \"OK\")' -c 'redraw'\n",
      );
      await client.waitOutput("VIM_RENDER_OK", 10_000);
      client.sendInput(tabId, "\u001b:q!\r");
      await delay(400);
      client.sendInput(tabId, "printf 'AFTER_VIM\\n'\n");
      await client.waitOutput("AFTER_VIM");

      client.sendInput(tabId, "sleep 30\n");
      await client.waitOutput("sleep 30");
      await delay(200);
      client.sendInput(tabId, "\u0003");
      await delay(200);
      client.sendInput(tabId, "printf 'INTERRUPT_%s\\n' OK\n");
      await client.waitOutput("INTERRUPT_OK", 4000);

      client.sendInput(tabId, "printf 'PERSIST_TOKEN\\n'\n");
      await client.waitOutput("PERSIST_TOKEN");
      client.sendInput(tabId, "sleep 0.4; printf 'LATER_%s\\n' TOKEN\n");
      await delay(100);
      client.ws.close(1000, "bye");
      await delay(900);

      const again = await openTerm(port, auth.cookie);
      await again.waitText((msg) => msg.t === "hello");
      again.send({ t: "select", id: tabId });
      const replay = await again.waitOutput("PERSIST_TOKEN");
      assert.match(replay, /LATER_TOKEN/);

      const second = await openTerm(port, auth.cookie);
      await second.waitText((msg) => msg.t === "hello");
      second.send({ t: "select", id: tabId });
      await second.waitText((msg) => msg.t === "replay-end" && msg.id === tabId);
      const secondAt = second.output.length;
      again.sendInput(tabId, "printf 'SHARED_%s\\n' TOKEN\n");
      await again.waitOutput("SHARED_TOKEN");
      const sharedStart = Date.now();
      while (!second.output.slice(secondAt).includes("SHARED_TOKEN") && Date.now() - sharedStart < 4000) {
        await delay(30);
      }
      assert.match(second.output.slice(secondAt), /SHARED_TOKEN/);

      again.send({ t: "icon", id: tabId, icon: "🐳" });
      again.send({ t: "notes", id: tabId, notes: "staging deploy\nkeep this" });
      again.send({ t: "save" });
      await again.waitText((msg) => msg.t === "saved");

      assert.match(server.output(), /cleartext/);
    } finally {
      await server.stop();
    }
  });

  test("notes survive a restart and an old session.json is imported", { timeout: 25_000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tn-persist-"));
    await setPassword(dir);
    const first = await startServer({ configDir: dir });
    let shellPid = 0;
    try {
      const auth = await login(first.port, PASSWORD);
      const client = await openTerm(first.port, auth.cookie ?? "");
      const hello = await client.waitText((msg) => msg.t === "hello");
      const tabId = String((hello.tabs as Array<{ id: string }>)[0]?.id ?? "");
      client.send({ t: "select", id: tabId });
      await client.waitText((msg) => msg.t === "replay-end");
      client.sendInput(tabId, "printf 'PID_%s\\n' $$\n");
      const ready = await client.waitOutput(/PID_\d+/);
      shellPid = Number(/PID_(\d+)/.exec(ready)?.[1] ?? "0");
      client.send({ t: "icon", id: tabId, icon: "🤖" });
      client.send({ t: "notes", id: tabId, notes: "agent session\nsecond line" });
      client.send({ t: "save" });
      await client.waitText((msg) => msg.t === "saved");
      const saved = JSON.parse(fs.readFileSync(path.join(dir, "session.json"), "utf8")) as {
        tabs: Array<{ icon: string; notes: string }>;
      };
      assert.equal(saved.tabs[0]?.icon, "🤖");
      assert.equal(saved.tabs[0]?.notes, "agent session\nsecond line");
      assert.equal(fs.statSync(path.join(dir, "session.json")).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(dir, "auth.json")).mode & 0o777, 0o600);
    } finally {
      await first.stop();
    }
    await delay(200);
    if (shellPid > 1) {
      let alive = true;
      try {
        process.kill(shellPid, 0);
      } catch {
        alive = false;
      }
      assert.equal(alive, false, "shell was still running after the server stopped");
    }

    fs.writeFileSync(
      path.join(dir, "session.json"),
      JSON.stringify({
        saved_at: "2020-01-01T00:00:00.000Z",
        tabs: [
          { icon: "🐳", title: "docker build", notes: "" },
          { icon: "☸️", notes: "prod cluster\nport-forward" },
        ],
      }),
    );
    const second = await startServer({ configDir: dir });
    try {
      const auth = await login(second.port, PASSWORD);
      const client = await openTerm(second.port, auth.cookie ?? "");
      const hello = await client.waitText((msg) => msg.t === "hello");
      const tabs = hello.tabs as Array<{ icon: string; notes: string }>;
      assert.equal(tabs[0]?.icon, "🐳");
      assert.equal(tabs[0]?.notes, "docker build");
      assert.equal(tabs[1]?.icon, "☸️");
      assert.match(tabs[1]?.notes ?? "", /prod cluster/);
      const hover = `${tabs[0]?.icon} ${tabs[0]?.notes.split("\n")[0]}`;
      assert.equal(hover, "🐳 docker build");
    } finally {
      await second.stop();
    }
  });

  test("fragmented message, ping, and an oversize frame on the real server", { timeout: 20_000 }, async () => {
    const { server } = await boot();
    try {
      const auth = await login(server.port, PASSWORD);
      const client = await openTerm(server.port, auth.cookie ?? "");
      await client.waitText((msg) => msg.t === "hello");
      const payload = Buffer.from('{"t":"save"}');
      client.ws.sendFrame(OP_TEXT, payload.subarray(0, 4), false);
      client.ws.sendFrame(OP_CONTINUATION, payload.subarray(4), true);
      await client.waitText((msg) => msg.t === "saved");
      client.ws.sendFrame(OP_PING, Buffer.from("xyz"), true);
      const start = Date.now();
      while (client.pongs.length === 0 && Date.now() - start < 2000) await delay(20);
      assert.equal(client.pongs[0]?.toString("utf8"), "xyz");

      const header = Buffer.alloc(14);
      header[0] = 0x82;
      header[1] = 0x80 | 127;
      header.writeUInt32BE(0, 2);
      header.writeUInt32BE(MAX_FRAME_BYTES + 1, 6);
      client.ws.socket.write(header);
      const closed = await client.waitClose();
      assert.equal(closed.code, 1009);
    } finally {
      await server.stop();
    }
  });

  test("TLS login and a shell over wss", { timeout: 25_000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tn-tls-"));
    const cert = path.join(dir, "cert.pem");
    const key = path.join(dir, "key.pem");
    const made = spawnSync(
      "openssl",
      ["req", "-x509", "-newkey", "rsa:2048", "-keyout", key, "-out", cert, "-days", "1", "-nodes", "-subj", "/CN=terminal-notes"],
      { encoding: "utf8" },
    );
    assert.equal(made.status, 0, made.stderr);
    await setPassword(dir);
    const server = await startServer({ configDir: dir, tlsCert: cert, tlsKey: key });
    try {
      assert.doesNotMatch(server.output(), /WARNING: TLS is off/);
      assert.match(server.output(), /tls=1/);
      const wrong = await login(server.port, "not-the-password", true);
      assert.equal(wrong.status, 401);
      const ok = await login(server.port, PASSWORD, true);
      assert.equal(ok.status, 303);
      assert.match(ok.setCookie, /Secure/);
      assert.match(ok.setCookie, /HttpOnly/);
      assert.match(ok.setCookie, /SameSite=Strict/);
      const page = await request(server.port, {
        tls: true,
        path: "/",
        headers: { Cookie: ok.cookie ?? "" },
      });
      assert.equal(page.status, 200);
      const client = await openTerm(server.port, ok.cookie ?? "", true);
      const hello = await client.waitText((msg) => msg.t === "hello");
      const tabId = String((hello.tabs as Array<{ id: string }>)[0]?.id ?? "");
      client.send({ t: "select", id: tabId });
      await client.waitText((msg) => msg.t === "replay-end");
      client.sendInput(tabId, "printf 'TLS_OK\\n'\n");
      await client.waitOutput("TLS_OK");
      assert.equal(originFor(server.port, true).startsWith("https://"), true);
    } finally {
      await server.stop();
    }
  });
});
