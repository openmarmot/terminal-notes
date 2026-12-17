import { spawn, type ChildProcess } from "node:child_process";

const TYPE_DATA = 1;
const TYPE_RESIZE = 2;
const TYPE_RESTART = 3;
const TYPE_QUIT = 4;
const TYPE_EXITED = 5;
const TYPE_INFO = 6;
const MAX_FRAME = 1024 * 1024;

/**
 * One Python PTY helper. Frames are uint8 type + uint32be length + payload.
 * The helper is its own session (`detached`) so shutting down this process
 * does not take the shell with it until we ask the helper to kill the group.
 */
export class PtySession {
  private child: ChildProcess;
  private buf = Buffer.alloc(0);
  private killed = false;
  alive = true;

  onData: ((data: Buffer) => void) | null = null;
  onInfo: ((text: string) => void) | null = null;
  onExit: ((status: number) => void) | null = null;
  onClose: (() => void) | null = null;

  constructor(helperPath: string) {
    this.child = spawn("python3", ["-u", helperPath], {
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
      env: process.env,
    });
    this.child.stdout?.on("data", (chunk: Buffer) => this.onStdout(chunk));
    this.child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text) console.error(`[pty] ${text}`);
    });
    this.child.on("error", (err) => {
      console.error("[pty] helper failed to start", err);
      this.alive = false;
      this.onClose?.();
    });
    this.child.on("exit", () => {
      this.alive = false;
      if (!this.killed) this.onClose?.();
    });
  }

  write(data: Buffer): void {
    this.send(TYPE_DATA, data);
  }

  resize(cols: number, rows: number): void {
    const payload = Buffer.alloc(4);
    payload.writeUInt16BE(Math.max(1, Math.min(1000, cols)), 0);
    payload.writeUInt16BE(Math.max(1, Math.min(1000, rows)), 2);
    this.send(TYPE_RESIZE, payload);
  }

  restart(): void {
    this.send(TYPE_RESTART, Buffer.alloc(0));
  }

  /** Ask the helper to kill its shell process group, then stop the helper. */
  kill(): void {
    if (this.killed) return;
    this.killed = true;
    try {
      this.send(TYPE_QUIT, Buffer.alloc(0));
    } catch {
      // The pipe may already be closed.
    }
    const pid = this.child.pid;
    const stdin = this.child.stdin;
    try {
      stdin?.end();
    } catch {
      // already closed
    }
    const termTimer = setTimeout(() => {
      if (pid && this.alive) {
        try {
          process.kill(-pid, "SIGTERM");
        } catch {
          // already gone
        }
      }
    }, 400);
    const killTimer = setTimeout(() => {
      if (pid && this.alive) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }, 1200);
    termTimer.unref();
    killTimer.unref();
    this.child.once("exit", () => {
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      this.alive = false;
    });
  }

  private send(typ: number, payload: Buffer): void {
    if (this.killed && typ !== TYPE_QUIT) return;
    const header = Buffer.alloc(5);
    header[0] = typ;
    header.writeUInt32BE(payload.length, 1);
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed) return;
    stdin.write(Buffer.concat([header, payload]));
  }

  private onStdout(chunk: Buffer): void {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 5) {
      const typ = this.buf[0] ?? 0;
      const len = this.buf.readUInt32BE(1);
      if (len > MAX_FRAME) {
        console.error("[pty] helper sent an oversized frame");
        this.kill();
        return;
      }
      if (this.buf.length < 5 + len) return;
      const payload = Buffer.from(this.buf.subarray(5, 5 + len));
      this.buf = Buffer.from(this.buf.subarray(5 + len));
      if (typ === TYPE_DATA) this.onData?.(payload);
      else if (typ === TYPE_INFO) this.onInfo?.(payload.toString("utf8"));
      else if (typ === TYPE_EXITED) this.onExit?.(payload.length >= 4 ? payload.readInt32BE(0) : 0);
    }
  }
}
