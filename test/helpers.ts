import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { packTabPayload, unpackTabPayload } from "../server/hub.ts";
import { connectWebSocket, type WebSocketConnection } from "../server/websocket.ts";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PASSWORD = "test-password-9";

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function runNode(
  args: string[],
  input?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", path.join(repoRoot, "server/main.ts"), ...args],
      { cwd: repoRoot, env: process.env, stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}

export async function setPassword(configDir: string, password = PASSWORD): Promise<void> {
  const result = await runNode(["--set-password-stdin", "--config-dir", configDir], password);
  if (result.code !== 0) {
    throw new Error(`set-password failed (${result.code}): ${result.stderr || result.stdout}`);
  }
}

export type RunningServer = {
  port: number;
  tls: boolean;
  stop: () => Promise<void>;
  output: () => string;
};

export async function startServer(options: {
  configDir: string;
  tlsCert?: string;
  tlsKey?: string;
  host?: string;
  port?: string;
}): Promise<RunningServer> {
  const args = [
    "--experimental-strip-types",
    path.join(repoRoot, "server/main.ts"),
    "--host",
    options.host ?? "127.0.0.1",
    "--port",
    options.port ?? "0",
    "--config-dir",
    options.configDir,
  ];
  if (options.tlsCert && options.tlsKey) {
    args.push("--cert", options.tlsCert, "--key", options.tlsKey);
  }
  const child: ChildProcess = spawn(process.execPath, args, {
    cwd: repoRoot,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    log += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    log += chunk.toString();
  });
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`server did not listen\n${log}`));
    }, 8000);
    const check = () => {
      const match = log.match(/LISTENING\s+(\d+)\s+tls=(\d+)/);
      if (match?.[1]) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    };
    child.stdout?.on("data", check);
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited ${code}\n${log}`));
    });
  });
  const tls = Boolean(options.tlsCert);
  return {
    port,
    tls,
    output: () => log,
    stop: async () => {
      if (child.exitCode !== null || child.signalCode) return;
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
        }, 4000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

export function originFor(port: number, tls: boolean): string {
  return `${tls ? "https" : "http"}://127.0.0.1:${port}`;
}

export function request(
  port: number,
  options: {
    tls?: boolean;
    method?: string;
    path?: string;
    body?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const tls = options.tls ?? false;
  const lib = tls ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        hostname: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path ?? "/",
        headers: options.headers,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body) req.end(options.body);
    else req.end();
  });
}

export async function login(
  port: number,
  password: string,
  tls = false,
): Promise<{ status: number; cookie: string | null; setCookie: string; body: string; headers: http.IncomingHttpHeaders }> {
  const origin = originFor(port, tls);
  const res = await request(port, {
    tls,
    method: "POST",
    path: "/login",
    body: new URLSearchParams({ password }).toString(),
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: origin,
      Host: `127.0.0.1:${port}`,
    },
  });
  const raw = res.headers["set-cookie"] ?? [];
  const line = raw.find((item) => item.startsWith("tn_session=")) ?? "";
  const cookie = line ? (line.split(";")[0] ?? null) : null;
  return { status: res.status, cookie, setCookie: line, body: res.body, headers: res.headers };
}

export class TermClient {
  texts: string[] = [];
  output = "";
  pongs: Buffer[] = [];
  closeInfo: { code: number; reason: string } | null = null;
  private textCursor = 0;
  readonly ws: WebSocketConnection;

  constructor(ws: WebSocketConnection) {
    this.ws = ws;
    ws.onText = (text) => {
      this.texts.push(text);
    };
    ws.onBinary = (buf) => {
      const unpacked = unpackTabPayload(buf);
      if (!unpacked) return;
      this.output += unpacked.data.toString("latin1");
    };
    ws.onPong = (buf) => {
      this.pongs.push(buf);
    };
    ws.onClose = (code, reason) => {
      this.closeInfo = { code, reason };
    };
  }

  send(obj: unknown): void {
    this.ws.sendText(JSON.stringify(obj));
  }

  sendInput(id: string, data: string): void {
    this.ws.sendBinary(packTabPayload(id, Buffer.from(data, "utf8")));
  }

  async waitText(pred: (msg: Record<string, unknown>) => boolean, timeout = 5000): Promise<Record<string, unknown>> {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      while (this.textCursor < this.texts.length) {
        const raw = this.texts[this.textCursor++] ?? "";
        try {
          const msg = JSON.parse(raw) as Record<string, unknown>;
          if (pred(msg)) return msg;
        } catch {
          // ignore non-json
        }
      }
      await delay(20);
    }
    throw new Error(`timed out waiting for a message; last=${this.texts.at(-1) ?? ""}`);
  }

  async waitOutput(needle: string | RegExp, timeout = 8000): Promise<string> {
    const start = Date.now();
    const mark = this.output.length;
    const hit = (slice: string) => (typeof needle === "string" ? slice.includes(needle) : needle.test(slice));
    while (Date.now() - start < timeout) {
      const slice = this.output.slice(mark);
      if (hit(slice)) return slice;
      await delay(30);
    }
    const shown = typeof needle === "string" ? JSON.stringify(needle) : String(needle);
    throw new Error(`timed out waiting for ${shown}\n---\n${this.output.slice(-800)}`);
  }

  async waitClose(timeout = 2000): Promise<{ code: number; reason: string }> {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (this.closeInfo) return this.closeInfo;
      await delay(20);
    }
    throw new Error("timed out waiting for websocket close");
  }
}

export async function openTerm(port: number, cookie: string, tls = false): Promise<TermClient> {
  const origin = originFor(port, tls);
  const ws = await connectWebSocket(`${tls ? "wss" : "ws"}://127.0.0.1:${port}/ws`, {
    Origin: origin,
    Cookie: cookie,
    Host: `127.0.0.1:${port}`,
  }, false);
  return new TermClient(ws);
}
