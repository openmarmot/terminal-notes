import { PtySession } from "./pty.ts";
import { DEFAULT_ICON, TAB_ICONS, normalizeIcon } from "./icons.ts";
import { newId, saveSession, type TabRecord } from "./session.ts";
import type { WebSocketConnection } from "./websocket.ts";

const SCROLLBACK_MAX = 512 * 1024;
const MAX_TABS = 30;
const MAX_NOTES = 100_000;
const MAX_INPUT = 256 * 1024;

export function packTabPayload(id: string, data: Buffer): Buffer {
  const idBuf = Buffer.from(id, "utf8");
  const out = Buffer.alloc(1 + idBuf.length + data.length);
  out[0] = idBuf.length;
  idBuf.copy(out, 1);
  data.copy(out, 1 + idBuf.length);
  return out;
}

export function unpackTabPayload(buf: Buffer): { id: string; data: Buffer } | null {
  if (buf.length < 1) return null;
  const n = buf[0] ?? 0;
  if (n === 0 || buf.length < 1 + n) return null;
  return {
    id: buf.subarray(1, 1 + n).toString("utf8"),
    data: Buffer.from(buf.subarray(1 + n)),
  };
}

class ByteRing {
  private chunks: Buffer[] = [];
  private size = 0;
  private max: number;

  constructor(max: number) {
    this.max = max;
  }

  push(buf: Buffer): void {
    if (buf.length === 0) return;
    if (buf.length >= this.max) {
      this.chunks = [Buffer.from(buf.subarray(buf.length - this.max))];
      this.size = this.max;
      return;
    }
    this.chunks.push(Buffer.from(buf));
    this.size += buf.length;
    while (this.size > this.max && this.chunks.length > 0) {
      const first = this.chunks[0];
      if (!first) break;
      const over = this.size - this.max;
      if (first.length <= over) {
        this.chunks.shift();
        this.size -= first.length;
      } else {
        this.chunks[0] = first.subarray(over);
        this.size -= over;
      }
    }
  }

  snapshot(): Buffer {
    return this.chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(this.chunks, this.size);
  }

  clear(): void {
    this.chunks = [];
    this.size = 0;
  }
}

type Tab = {
  id: string;
  icon: string;
  notes: string;
  cols: number;
  rows: number;
  dropping: boolean;
  scrollback: ByteRing;
  pty: PtySession;
  closed: boolean;
  startedAt: number;
  restarts: number;
};

type Client = {
  id: string;
  ws: WebSocketConnection;
  tabId: string | null;
};

export class Hub {
  private tabs = new Map<string, Tab>();
  private order: string[] = [];
  private clients = new Set<Client>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private shuttingDown = false;
  private helperPath: string;
  private sessionFile: string;

  constructor(helperPath: string, sessionFile: string) {
    this.helperPath = helperPath;
    this.sessionFile = sessionFile;
  }

  clientCount(): number {
    return this.clients.size;
  }

  aliveCount(): number {
    let n = 0;
    for (const tab of this.tabs.values()) {
      if (tab.pty.alive) n += 1;
    }
    return n;
  }

  openInitial(records: TabRecord[]): void {
    const list = records.length > 0 ? records : [{ id: newId(), icon: DEFAULT_ICON, notes: "" }];
    for (const rec of list.slice(0, MAX_TABS)) this.createTab(rec);
  }

  ping(): void {
    for (const client of this.clients) client.ws.sendPing(Buffer.from("tn"));
  }

  addClient(ws: WebSocketConnection): void {
    const client: Client = { id: newId(), ws, tabId: null };
    this.clients.add(client);
    ws.onText = (text) => {
      try {
        this.handleText(client, text);
      } catch (err) {
        console.error("client message failed", err);
      }
    };
    ws.onBinary = (data) => {
      try {
        this.handleBinary(client, data);
      } catch (err) {
        console.error("client input failed", err);
      }
    };
    ws.onClose = () => {
      this.clients.delete(client);
    };
    ws.sendText(
      JSON.stringify({
        t: "hello",
        tabs: this.snapshot(),
        icons: TAB_ICONS,
        active: this.order[0] ?? null,
      }),
    );
  }

  saveNow(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    saveSession(this.sessionFile, this.snapshot());
  }

  killAll(): void {
    this.shuttingDown = true;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    for (const tab of this.tabs.values()) {
      tab.closed = true;
      tab.pty.kill();
    }
  }

  private snapshot(): TabRecord[] {
    const out: TabRecord[] = [];
    for (const id of this.order) {
      const tab = this.tabs.get(id);
      if (tab) out.push({ id: tab.id, icon: tab.icon, notes: tab.notes });
    }
    return out;
  }

  private createTab(rec: TabRecord): Tab {
    const tab: Tab = {
      id: rec.id,
      icon: normalizeIcon(rec.icon),
      notes: rec.notes.slice(0, MAX_NOTES),
      cols: 80,
      rows: 24,
      dropping: false,
      scrollback: new ByteRing(SCROLLBACK_MAX),
      pty: undefined as unknown as PtySession,
      closed: false,
      startedAt: Date.now(),
      restarts: 0,
    };
    this.attachPty(tab);
    this.tabs.set(tab.id, tab);
    this.order.push(tab.id);
    return tab;
  }

  private attachPty(tab: Tab): void {
    const pty = new PtySession(this.helperPath);
    tab.pty = pty;
    tab.startedAt = Date.now();
    pty.onData = (data) => {
      if (tab.closed || tab.dropping || tab.pty !== pty) return;
      tab.scrollback.push(data);
      this.broadcastData(tab.id, data);
    };
    pty.onInfo = (text) => {
      if (tab.pty !== pty) return;
      if (text === "restarted") {
        tab.dropping = false;
        tab.scrollback.clear();
        const msg = JSON.stringify({ t: "reset", id: tab.id });
        for (const client of this.clients) {
          if (client.tabId === tab.id) client.ws.sendText(msg);
        }
      }
    };
    pty.onExit = () => {
      // The helper writes the "shell exited" notice into the data stream, then respawns.
    };
    pty.onClose = () => {
      if (tab.closed || this.shuttingDown || tab.pty !== pty) return;
      pty.onData = null;
      pty.onInfo = null;
      pty.onClose = null;
      tab.restarts += 1;
      if (tab.restarts > 5) {
        const notice = Buffer.from("\r\n\x1b[31m[pty helper crashed — shell stopped]\x1b[0m\r\n");
        tab.scrollback.push(notice);
        this.broadcastData(tab.id, notice);
        return;
      }
      const notice = Buffer.from("\r\n\x1b[31m[pty helper exited — restarting shell]\x1b[0m\r\n");
      tab.scrollback.push(notice);
      this.broadcastData(tab.id, notice);
      this.attachPty(tab);
    };
    pty.resize(tab.cols, tab.rows);
  }

  private broadcastData(id: string, data: Buffer): void {
    const frame = packTabPayload(id, data);
    for (const client of this.clients) {
      if (client.tabId === id) client.ws.sendBinary(frame);
    }
  }

  private broadcast(obj: unknown): void {
    const text = JSON.stringify(obj);
    for (const client of this.clients) client.ws.sendText(text);
  }

  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        this.saveNow();
      } catch (err) {
        console.error("session save failed", err);
      }
    }, 800);
  }

  private replay(client: Client, id: string): void {
    const tab = this.tabs.get(id);
    if (!tab) return;
    client.tabId = id;
    client.ws.sendText(JSON.stringify({ t: "replay-begin", id }));
    const snap = tab.scrollback.snapshot();
    const chunk = 32 * 1024;
    for (let i = 0; i < snap.length; i += chunk) {
      client.ws.sendBinary(packTabPayload(id, snap.subarray(i, Math.min(snap.length, i + chunk))));
    }
    client.ws.sendText(JSON.stringify({ t: "replay-end", id, cols: tab.cols, rows: tab.rows }));
  }

  private handleBinary(client: Client, data: Buffer): void {
    const unpacked = unpackTabPayload(data);
    if (!unpacked || unpacked.data.length > MAX_INPUT) return;
    const tab = this.tabs.get(unpacked.id);
    if (!tab || tab.closed) return;
    client.tabId = unpacked.id;
    tab.pty.write(unpacked.data);
  }

  private handleText(client: Client, raw: string): void {
    if (raw.length > MAX_NOTES + 1024) return;
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object") return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const kind = msg.t;
    if (kind === "select") {
      const id = String(msg.id ?? "");
      if (!this.tabs.has(id)) return;
      this.replay(client, id);
      return;
    }
    if (kind === "resize") {
      const tab = this.tabs.get(String(msg.id ?? ""));
      const cols = Number(msg.cols);
      const rows = Number(msg.rows);
      if (!tab || !Number.isInteger(cols) || !Number.isInteger(rows)) return;
      if (cols < 2 || cols > 500 || rows < 1 || rows > 500) return;
      tab.cols = cols;
      tab.rows = rows;
      tab.pty.resize(cols, rows);
      return;
    }
    if (kind === "input") {
      const tab = this.tabs.get(String(msg.id ?? ""));
      if (!tab || typeof msg.data !== "string" || msg.data.length > MAX_INPUT) return;
      tab.pty.write(Buffer.from(msg.data, "utf8"));
      return;
    }
    if (kind === "new") {
      if (this.order.length >= MAX_TABS) {
        client.ws.sendText(JSON.stringify({ t: "error", message: "Tab limit reached." }));
        return;
      }
      const tab = this.createTab({
        id: newId(),
        icon: normalizeIcon(msg.icon ?? DEFAULT_ICON),
        notes: "",
      });
      this.scheduleSave();
      this.broadcast({ t: "tabs", tabs: this.snapshot() });
      this.replay(client, tab.id);
      return;
    }
    if (kind === "close") {
      const id = String(msg.id ?? "");
      if (!this.tabs.has(id)) return;
      if (this.order.length <= 1) {
        client.ws.sendText(
          JSON.stringify({
            t: "error",
            message: "The last tab stays open so its shell keeps running. Log out to leave this browser.",
          }),
        );
        return;
      }
      this.closeTab(id);
      return;
    }
    if (kind === "restart") {
      const tab = this.tabs.get(String(msg.id ?? ""));
      if (!tab) return;
      tab.dropping = true;
      tab.pty.restart();
      return;
    }
    if (kind === "icon") {
      const tab = this.tabs.get(String(msg.id ?? ""));
      if (!tab) return;
      tab.icon = normalizeIcon(msg.icon);
      this.scheduleSave();
      this.broadcast({ t: "meta", id: tab.id, icon: tab.icon, notes: tab.notes });
      return;
    }
    if (kind === "notes") {
      const tab = this.tabs.get(String(msg.id ?? ""));
      if (!tab || typeof msg.notes !== "string") return;
      tab.notes = msg.notes.slice(0, MAX_NOTES);
      this.scheduleSave();
      this.broadcast({ t: "meta", id: tab.id, icon: tab.icon, notes: tab.notes });
      return;
    }
    if (kind === "reorder") {
      if (!Array.isArray(msg.ids)) return;
      const ids = msg.ids.map((id) => String(id));
      if (ids.length !== this.order.length || new Set(ids).size !== ids.length) return;
      if (!ids.every((id) => this.tabs.has(id))) return;
      this.order = ids;
      this.scheduleSave();
      this.broadcast({ t: "tabs", tabs: this.snapshot() });
      return;
    }
    if (kind === "save") {
      this.saveNow();
      client.ws.sendText(JSON.stringify({ t: "saved", at: new Date().toISOString() }));
      return;
    }
  }

  private closeTab(id: string): void {
    const tab = this.tabs.get(id);
    if (!tab) return;
    tab.closed = true;
    tab.pty.kill();
    this.tabs.delete(id);
    this.order = this.order.filter((item) => item !== id);
    const next = this.order[0] ?? null;
    for (const client of this.clients) {
      if (client.tabId === id) {
        client.tabId = next;
        if (next) this.replay(client, next);
      }
    }
    this.broadcast({ t: "tabs", tabs: this.snapshot(), closed: id });
    this.scheduleSave();
  }
}
