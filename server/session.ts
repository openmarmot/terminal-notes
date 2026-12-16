import fs from "node:fs";
import { randomBytes } from "node:crypto";

import { atomicWrite } from "./fsutil.ts";
import { normalizeIcon } from "./icons.ts";

export type TabRecord = {
  id: string;
  icon: string;
  notes: string;
};

const MAX_NOTES = 100_000;

export function newId(): string {
  return randomBytes(8).toString("hex");
}

export type LoadResult = {
  tabs: TabRecord[];
  migrated: boolean;
  quarantined: boolean;
};

/**
 * Read ~/.config/terminal-notes/session.json.
 * The GTK app wrote `{ saved_at, tabs: [{ icon, notes, title? }] }`.
 * A title-only tab (other than the placeholder "Terminal") becomes notes.
 */
export function loadSession(file: string): LoadResult {
  if (!fs.existsSync(file)) return { tabs: [], migrated: false, quarantined: false };
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { tabs: [], migrated: false, quarantined: false };
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    quarantine(file);
    return { tabs: [], migrated: false, quarantined: true };
  }
  const tabsRaw =
    data && typeof data === "object" && Array.isArray((data as { tabs?: unknown }).tabs)
      ? (data as { tabs: unknown[] }).tabs
      : null;
  if (!tabsRaw) {
    quarantine(file);
    return { tabs: [], migrated: false, quarantined: true };
  }
  const tabs: TabRecord[] = [];
  let migrated = false;
  for (const item of tabsRaw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { id?: unknown; icon?: unknown; notes?: unknown; title?: unknown };
    let notes = typeof rec.notes === "string" ? rec.notes : "";
    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    if (!notes.trim() && title && title !== "Terminal") {
      notes = title;
      migrated = true;
    }
    if (notes.length > MAX_NOTES) {
      notes = notes.slice(0, MAX_NOTES);
      migrated = true;
    }
    let id = "";
    if (typeof rec.id === "string" && /^[A-Za-z0-9_-]{4,64}$/.test(rec.id)) id = rec.id;
    if (!id) {
      id = newId();
      migrated = true;
    }
    const icon = normalizeIcon(rec.icon);
    if (icon !== rec.icon) migrated = true;
    tabs.push({ id, icon, notes });
  }
  return { tabs, migrated, quarantined: false };
}

export function saveSession(file: string, tabs: TabRecord[]): void {
  const payload = {
    saved_at: new Date().toISOString(),
    tabs: tabs.map((tab) => ({ id: tab.id, icon: tab.icon, notes: tab.notes })),
  };
  atomicWrite(file, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
}

function quarantine(file: string): void {
  const dest = `${file}.corrupt`;
  try {
    fs.renameSync(file, dest);
  } catch (err) {
    console.error(`Could not quarantine unreadable session file ${file}: ${err}`);
  }
}
