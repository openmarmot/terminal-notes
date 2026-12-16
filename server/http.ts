import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import path from "node:path";

import { verifyPassword, writePasswordFile, type LoginLimiter, type SessionStore } from "./auth.ts";
import type { Hub } from "./hub.ts";
import {
  SECURITY_HEADERS,
  SESSION_TTL_SEC,
  clientIp,
  escapeHtml,
  originMatches,
  readCookie,
  sessionCookie,
} from "./security.ts";
import { acceptWebSocket, rejectSocket } from "./websocket.ts";

const MAX_CLIENTS = 32;

type StaticFile = { file: string; auth: boolean };

const STATIC: Record<string, StaticFile> = {
  "/static/login.css": { file: "login.css", auth: false },
  "/static/favicon.svg": { file: "favicon.svg", auth: false },
  "/favicon.ico": { file: "favicon.svg", auth: false },
  "/static/app.css": { file: "app.css", auth: true },
  "/static/app.js": { file: "app.js", auth: true },
  "/static/vendor/xterm/xterm.mjs": { file: "vendor/xterm/xterm.mjs", auth: true },
  "/static/vendor/xterm/xterm.css": { file: "vendor/xterm/xterm.css", auth: true },
  "/static/vendor/xterm-addon-fit/addon-fit.mjs": { file: "vendor/xterm-addon-fit/addon-fit.mjs", auth: true },
};

const TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".html": "text/html; charset=utf-8",
};

export type ServerOptions = {
  tls: boolean;
  publicDir: string;
  authFile: string;
  sessions: SessionStore;
  limiter: LoginLimiter;
  hub: Hub;
  certPem?: Buffer;
  keyPem?: Buffer;
};

export function createServer(opts: ServerOptions): http.Server | https.Server {
  let loginTemplate: string | null = null;
  const template = () => {
    if (loginTemplate === null) {
      loginTemplate = fs.readFileSync(path.join(opts.publicDir, "login.html"), "utf8");
    }
    return loginTemplate;
  };
  let appPage: Buffer | null = null;
  const appHtml = () => {
    if (appPage === null) appPage = fs.readFileSync(path.join(opts.publicDir, "app.html"));
    return appPage;
  };

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    void handleRequest(opts, req, res, template, appHtml).catch((err: unknown) => {
      const status =
        typeof err === "object" && err && "status" in err ? Number((err as { status: number }).status) : 500;
      if (res.headersSent || res.writableEnded) return;
      const message = status === 413 ? "Request too large\n" : "Server error\n";
      sendRaw(res, status === 413 ? 413 : 500, Buffer.from(message), "text/plain; charset=utf-8");
      if (status !== 413) console.error(err);
    });
  };

  const server =
    opts.tls && opts.certPem && opts.keyPem
      ? https.createServer({ cert: opts.certPem, key: opts.keyPem }, handler)
      : http.createServer(handler);

  // timeout 0: an idle terminal WebSocket must not be cut off by the HTTP server.
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.timeout = 0;
  server.keepAliveTimeout = 5_000;

  server.on("upgrade", (req, socket, head) => {
    onUpgrade(opts, req, socket, head);
  });
  return server;
}

function onUpgrade(opts: ServerOptions, req: IncomingMessage, socket: Socket, head: Buffer): void {
  const host = headerOne(req.headers.host);
  const origin = headerOne(req.headers.origin);
  let pathname = "/";
  try {
    pathname = new URL(req.url || "/", "http://localhost").pathname;
  } catch {
    rejectSocket(socket, 400, "Bad request");
    return;
  }
  if (pathname !== "/ws") {
    rejectSocket(socket, 404, "Not found");
    return;
  }
  if (!originMatches(origin, host, opts.tls)) {
    rejectSocket(socket, 403, "Origin rejected");
    return;
  }
  const token = readCookie(headerOne(req.headers.cookie), "tn_session");
  if (!token || !opts.sessions.get(token)) {
    rejectSocket(socket, 401, "Unauthorized");
    return;
  }
  if (opts.hub.clientCount() >= MAX_CLIENTS) {
    rejectSocket(socket, 503, "Too many connections");
    return;
  }
  const ws = acceptWebSocket(req, socket, head);
  if (!ws) return;
  opts.hub.addClient(ws);
}

async function handleRequest(
  opts: ServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
  loginTemplate: () => string,
  appHtml: () => Buffer,
): Promise<void> {
  const method = req.method || "GET";
  let pathname = "/";
  try {
    pathname = decodeURIComponent(new URL(req.url || "/", "http://localhost").pathname);
  } catch {
    sendRaw(res, 400, Buffer.from("Bad request\n"), "text/plain; charset=utf-8");
    return;
  }
  const token = readCookie(headerOne(req.headers.cookie), "tn_session");
  const authed = Boolean(token && opts.sessions.get(token));

  if (method === "GET" && pathname === "/api/me") {
    if (!authed) {
      sendRaw(res, 401, Buffer.from("Unauthorized\n"), "text/plain; charset=utf-8");
      return;
    }
    sendRaw(res, 200, Buffer.from('{"ok":true}\n'), "application/json; charset=utf-8");
    return;
  }

  if (method === "POST" && (pathname === "/login" || pathname === "/logout" || pathname === "/api/password")) {
    if (!originOk(opts, req)) {
      sendRaw(res, 403, Buffer.from("Origin rejected\n"), "text/plain; charset=utf-8");
      return;
    }
  }

  if (method === "POST" && pathname === "/login") {
    await postLogin(opts, req, res, loginTemplate);
    return;
  }
  if (method === "POST" && pathname === "/logout") {
    if (token) opts.sessions.delete(token);
    sendRaw(res, 303, Buffer.from("Redirecting\n"), "text/plain; charset=utf-8", {
      Location: "/login",
      "Set-Cookie": sessionCookie("", opts.tls, 0),
    });
    return;
  }
  if (method === "POST" && pathname === "/api/password") {
    if (!authed) {
      sendRaw(res, 401, Buffer.from('{"error":"Unauthorized"}\n'), "application/json; charset=utf-8");
      return;
    }
    await postPassword(opts, req, res);
    return;
  }

  if (method === "GET" || method === "HEAD") {
    const file = STATIC[pathname];
    if (file) {
      if (file.auth && !authed) {
        sendRaw(res, 401, Buffer.from("Unauthorized\n"), "text/plain; charset=utf-8");
        return;
      }
      await sendStatic(opts, res, file, method === "HEAD");
      return;
    }
    if (pathname === "/" || pathname === "/login" || pathname === "/app") {
      if (pathname === "/login" && authed) {
        sendRaw(res, 303, Buffer.from("Redirecting\n"), "text/plain; charset=utf-8", { Location: "/" });
        return;
      }
      if ((pathname === "/" || pathname === "/app") && authed) {
        const body = appHtml();
        sendRaw(res, 200, method === "HEAD" ? Buffer.alloc(0) : body, "text/html; charset=utf-8", {
          "Content-Length": String(body.length),
        });
        return;
      }
      const html = Buffer.from(renderLogin(loginTemplate(), null));
      sendRaw(res, 200, method === "HEAD" ? Buffer.alloc(0) : html, "text/html; charset=utf-8", {
        "Content-Length": String(html.length),
      });
      return;
    }
  }

  if (!authed) {
    sendRaw(res, 401, Buffer.from("Unauthorized\n"), "text/plain; charset=utf-8");
    return;
  }
  sendRaw(res, 404, Buffer.from("Not found\n"), "text/plain; charset=utf-8");
}

function originOk(opts: ServerOptions, req: IncomingMessage): boolean {
  const fetchSite = headerOne(req.headers["sec-fetch-site"]);
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return false;
  return originMatches(headerOne(req.headers.origin), headerOne(req.headers.host), opts.tls);
}

async function postLogin(
  opts: ServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
  loginTemplate: () => string,
): Promise<void> {
  const ip = clientIp(req.socket);
  const gate = opts.limiter.check(ip);
  if (!gate.ok) {
    sendHtml(res, 429, renderLogin(loginTemplate(), `Too many attempts. Try again in ${gate.retryAfterSec}s.`), {
      "Retry-After": String(gate.retryAfterSec),
    });
    return;
  }
  const body = await readBody(req, 8192);
  let password = "";
  try {
    password = parsePassword(headerOne(req.headers["content-type"]) ?? "", body);
  } catch {
    sendHtml(res, 400, renderLogin(loginTemplate(), "Could not read that login request."));
    return;
  }
  let ok = false;
  try {
    ok = verifyPassword(opts.authFile, password);
  } catch (err) {
    console.error("password file unreadable", err);
    sendHtml(res, 500, renderLogin(loginTemplate(), "The password file cannot be read."));
    return;
  }
  if (!ok) {
    const blocked = opts.limiter.fail(ip);
    if (blocked) {
      sendHtml(res, 429, renderLogin(loginTemplate(), `Too many attempts. Try again in ${blocked.retryAfterSec}s.`), {
        "Retry-After": String(blocked.retryAfterSec),
      });
      return;
    }
    console.error(`login failed ip=${ip}`);
    sendHtml(res, 401, renderLogin(loginTemplate(), "Wrong password."));
    return;
  }
  opts.limiter.success(ip);
  const { token } = opts.sessions.create();
  sendRaw(res, 303, Buffer.from("Redirecting\n"), "text/plain; charset=utf-8", {
    Location: "/",
    "Set-Cookie": sessionCookie(token, opts.tls, SESSION_TTL_SEC),
  });
}

async function postPassword(opts: ServerOptions, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const ip = clientIp(req.socket);
  const gate = opts.limiter.check(ip);
  if (!gate.ok) {
    sendRaw(
      res,
      429,
      Buffer.from(`{"error":"Too many attempts. Try again in ${gate.retryAfterSec}s."}\n`),
      "application/json; charset=utf-8",
      { "Retry-After": String(gate.retryAfterSec) },
    );
    return;
  }
  const body = await readBody(req, 8192);
  let current = "";
  let next = "";
  try {
    const parsed = JSON.parse(body.toString("utf8")) as { current?: unknown; next?: unknown };
    current = typeof parsed.current === "string" ? parsed.current : "";
    next = typeof parsed.next === "string" ? parsed.next : "";
  } catch {
    sendRaw(res, 400, Buffer.from('{"error":"Bad request"}\n'), "application/json; charset=utf-8");
    return;
  }
  if (next.length < 8 || next.length > 1024) {
    sendRaw(
      res,
      400,
      Buffer.from('{"error":"New password must be 8 to 1024 characters."}\n'),
      "application/json; charset=utf-8",
    );
    return;
  }
  let ok = false;
  try {
    ok = verifyPassword(opts.authFile, current);
  } catch (err) {
    console.error("password file unreadable", err);
    sendRaw(res, 500, Buffer.from('{"error":"Password file unreadable"}\n'), "application/json; charset=utf-8");
    return;
  }
  if (!ok) {
    const blocked = opts.limiter.fail(ip);
    const message = blocked ? `Too many attempts. Try again in ${blocked.retryAfterSec}s.` : "Wrong current password.";
    const status = blocked ? 429 : 401;
    const extra = blocked ? { "Retry-After": String(blocked.retryAfterSec) } : {};
    sendRaw(res, status, Buffer.from(`${JSON.stringify({ error: message })}\n`), "application/json; charset=utf-8", extra);
    return;
  }
  writePasswordFile(opts.authFile, next);
  opts.limiter.success(ip);
  opts.sessions.deleteAll();
  const created = opts.sessions.create();
  sendRaw(res, 200, Buffer.from('{"ok":true}\n'), "application/json; charset=utf-8", {
    "Set-Cookie": sessionCookie(created.token, opts.tls, SESSION_TTL_SEC),
  });
}

function parsePassword(contentType: string, body: Buffer): string {
  const text = body.toString("utf8");
  if (contentType.includes("application/json")) {
    const parsed = JSON.parse(text) as { password?: unknown };
    return typeof parsed.password === "string" ? parsed.password : "";
  }
  return new URLSearchParams(text).get("password") ?? "";
}

function renderLogin(template: string, error: string | null): string {
  const block = error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : "";
  return template.replace("<!--ERROR-->", block);
}

function sendHtml(res: ServerResponse, status: number, html: string, extra: Record<string, string> = {}): void {
  sendRaw(res, status, Buffer.from(html), "text/html; charset=utf-8", extra);
}

async function sendStatic(opts: ServerOptions, res: ServerResponse, file: StaticFile, head: boolean): Promise<void> {
  const full = path.resolve(opts.publicDir, file.file);
  const root = path.resolve(opts.publicDir);
  if (full !== root && !full.startsWith(`${root}${path.sep}`)) {
    sendRaw(res, 404, Buffer.from("Not found\n"), "text/plain; charset=utf-8");
    return;
  }
  const data = await fs.promises.readFile(full);
  const type = TYPES[path.extname(file.file)] ?? "application/octet-stream";
  sendRaw(res, 200, head ? Buffer.alloc(0) : data, type, { "Content-Length": String(data.length) });
}

function sendRaw(
  res: ServerResponse,
  status: number,
  body: Buffer,
  contentType: string,
  extra: Record<string, string> = {},
): void {
  const headers: Record<string, string | number> = {
    ...SECURITY_HEADERS,
    "Content-Type": contentType,
    "Content-Length": extra["Content-Length"] ?? body.length,
  };
  for (const [key, value] of Object.entries(extra)) headers[key] = value;
  res.writeHead(status, headers);
  res.end(body);
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        reject(Object.assign(new Error("too large"), { status: 413 }));
        req.destroy();
        return;
      }
      parts.push(chunk);
    });
    req.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(parts));
      }
    });
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function headerOne(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}
