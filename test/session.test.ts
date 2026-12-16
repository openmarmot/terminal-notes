import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { loadSession, saveSession } from "../server/session.ts";

describe("session file", () => {
  test("imports a GTK session, including title-only tabs", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tn-session-"));
    const file = path.join(dir, "session.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        saved_at: "2024-01-01T00:00:00.000Z",
        tabs: [
          { icon: "🐳", title: "docker build", notes: "" },
          { icon: "☸️", notes: "prod cluster\nport-forward" },
          { icon: "💻", title: "Terminal", notes: "" },
          { icon: "🔥", title: "ignored when notes exist", notes: "keep me" },
        ],
      }),
    );
    const loaded = loadSession(file);
    assert.equal(loaded.quarantined, false);
    assert.equal(loaded.migrated, true);
    assert.equal(loaded.tabs.length, 4);
    assert.equal(loaded.tabs[0]?.icon, "🐳");
    assert.equal(loaded.tabs[0]?.notes, "docker build");
    assert.equal(loaded.tabs[1]?.notes, "prod cluster\nport-forward");
    assert.equal(loaded.tabs[2]?.notes, "");
    assert.equal(loaded.tabs[3]?.notes, "keep me");
    assert.ok(loaded.tabs.every((tab) => /^[a-f0-9]{16}$/.test(tab.id)));

    saveSession(file, loaded.tabs);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const again = loadSession(file);
    assert.equal(again.migrated, false);
    assert.equal(again.tabs[0]?.notes, "docker build");
    assert.equal(again.tabs[1]?.icon, "☸️");
  });

  test("quarantines unreadable JSON instead of overwriting it in place", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tn-session-bad-"));
    const file = path.join(dir, "session.json");
    fs.writeFileSync(file, "{not json");
    const loaded = loadSession(file);
    assert.equal(loaded.quarantined, true);
    assert.equal(loaded.tabs.length, 0);
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(`${file}.corrupt`), true);
    assert.match(fs.readFileSync(`${file}.corrupt`, "utf8"), /not json/);
  });
});
