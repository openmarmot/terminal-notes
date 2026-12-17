import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { LoginLimiter, SessionStore, verifyPassword, writePasswordFile } from "../server/auth.ts";
import { originMatches } from "../server/security.ts";
import { repoRoot, runNode } from "./helpers.ts";

describe("auth", () => {
  test("scrypt hash verifies in constant-time compare and is mode 0600", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tn-auth-"));
    const file = path.join(dir, "auth.json");
    writePasswordFile(file, "correct-horse");
    const mode = fs.statSync(file).mode & 0o777;
    assert.equal(mode, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(verifyPassword(file, "correct-horse"), true);
    assert.equal(verifyPassword(file, "wrong-horse"), false);
    assert.equal(verifyPassword(file, "nope"), false);
    assert.equal(verifyPassword(file, ""), false);
  });

  test("sessions expire and the limiter backs off after five failures", () => {
    const store = new SessionStore(1000);
    const { token } = store.create(1_000);
    assert.ok(store.get(token, 1_500));
    assert.equal(store.get(token, 2_000), null);

    const limiter = new LoginLimiter();
    const now = 10_000;
    for (let i = 0; i < 4; i++) assert.equal(limiter.fail("1.2.3.4", now), null);
    const blocked = limiter.fail("1.2.3.4", now);
    assert.equal(blocked?.retryAfterSec, 2);
    assert.equal(limiter.check("1.2.3.4", now + 500).ok, false);
    assert.equal(limiter.check("1.2.3.4", now + 2_500).ok, true);
    limiter.success("1.2.3.4");
    assert.equal(limiter.check("1.2.3.4", now + 2_500).ok, true);
  });

  test("origin must match host and scheme", () => {
    assert.equal(originMatches("http://127.0.0.1:7681", "127.0.0.1:7681", false), true);
    assert.equal(originMatches("https://127.0.0.1:7681", "127.0.0.1:7681", false), false);
    assert.equal(originMatches("http://evil.example", "127.0.0.1:7681", false), false);
    assert.equal(originMatches(undefined, "127.0.0.1:7681", false), false);
    assert.equal(originMatches("null", "127.0.0.1:7681", false), false);
    assert.equal(originMatches("https://notes.lan", "notes.lan", true), true);
    assert.equal(originMatches("http://notes.lan", "notes.lan:80", false), true);
  });

  test("refuses to write a password hash inside the repository", async () => {
    const target = path.join(repoRoot, "should-not-be-created");
    const result = await runNode(["--set-password-stdin", "--config-dir", target], "abcdefgh");
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /Refusing to use the config directory inside the repository/);
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(path.join(repoRoot, "auth.json")), false);
  });
});
