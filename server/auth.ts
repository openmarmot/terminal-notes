import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import fs from "node:fs";

import { atomicWrite } from "./fsutil.ts";

/** OWASP-scale interactive scrypt. N must stay a power of two. */
export const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 } as const;

export type PasswordFile = {
  version: 1;
  algorithm: "scrypt";
  N: number;
  r: number;
  p: number;
  keylen: number;
  salt: string;
  hash: string;
};

const MIN_PASSWORD = 8;
const MAX_PASSWORD = 1024;

export function assertPasswordPolicy(password: string): void {
  if (password.length < MIN_PASSWORD || password.length > MAX_PASSWORD) {
    throw new Error(`Password must be ${MIN_PASSWORD} to ${MAX_PASSWORD} characters.`);
  }
}

export function writePasswordFile(file: string, password: string): void {
  assertPasswordPolicy(password);
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
  });
  const body: PasswordFile = {
    version: 1,
    algorithm: "scrypt",
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    keylen: SCRYPT.keylen,
    salt: salt.toString("base64"),
    hash: hash.toString("base64"),
  };
  atomicWrite(file, `${JSON.stringify(body, null, 2)}\n`, 0o600);
}

function loadPasswordFile(file: string): PasswordFile {
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<PasswordFile>;
  if (parsed.algorithm !== "scrypt" || parsed.version !== 1) {
    throw new Error("Unsupported password file.");
  }
  const { N, r, p, keylen } = parsed;
  if (
    typeof N !== "number" ||
    typeof r !== "number" ||
    typeof p !== "number" ||
    typeof keylen !== "number" ||
    N < 16384 ||
    N > 262144 ||
    (N & (N - 1)) !== 0 ||
    r < 1 ||
    r > 32 ||
    p < 1 ||
    p > 8 ||
    keylen < 16 ||
    keylen > 64 ||
    typeof parsed.salt !== "string" ||
    typeof parsed.hash !== "string"
  ) {
    throw new Error("Refusing password file with unexpected scrypt parameters.");
  }
  return parsed as PasswordFile;
}

/** scrypt + timingSafeEqual. Hash length is fixed, so the compare does not throw. */
export function verifyPassword(file: string, password: string): boolean {
  const stored = loadPasswordFile(file);
  const candidate = password.length > MAX_PASSWORD ? password.slice(0, MAX_PASSWORD) : password;
  const salt = Buffer.from(stored.salt, "base64");
  const expected = Buffer.from(stored.hash, "base64");
  const actual = scryptSync(candidate, salt, stored.keylen, {
    N: stored.N,
    r: stored.r,
    p: stored.p,
  });
  if (actual.length !== expected.length) return false;
  const match = timingSafeEqual(actual, expected);
  if (password.length > MAX_PASSWORD) return false;
  return match;
}

export type Session = {
  createdAt: number;
  expiresAt: number;
};

export class SessionStore {
  private sessions = new Map<string, Session>();
  private ttlMs: number;

  constructor(ttlMs = 12 * 60 * 60 * 1000) {
    this.ttlMs = ttlMs;
  }

  create(now = Date.now()): { token: string; session: Session } {
    const token = randomBytes(32).toString("base64url");
    const session = { createdAt: now, expiresAt: now + this.ttlMs };
    this.sessions.set(token, session);
    return { token, session };
  }

  get(token: string, now = Date.now()): Session | null {
    if (!/^[A-Za-z0-9_-]{20,128}$/.test(token)) return null;
    const session = this.sessions.get(token);
    if (!session) return null;
    if (session.expiresAt <= now) {
      this.sessions.delete(token);
      return null;
    }
    return session;
  }

  delete(token: string): void {
    this.sessions.delete(token);
  }

  deleteAll(): void {
    this.sessions.clear();
  }
}

export type RateGate = { ok: true } | { ok: false; retryAfterSec: number };

/**
 * After 5 failures, the next attempts wait 2s, 4s, 8s, … capped at 15 minutes.
 * A blocked attempt does not run scrypt and does not extend the window.
 */
export class LoginLimiter {
  private buckets = new Map<string, { fails: number; blockedUntil: number }>();
  private maxBeforeBlock: number;
  private capMs: number;

  constructor(maxBeforeBlock = 5, capMs = 15 * 60 * 1000) {
    this.maxBeforeBlock = maxBeforeBlock;
    this.capMs = capMs;
  }

  check(ip: string, now = Date.now()): RateGate {
    const bucket = this.buckets.get(ip);
    if (!bucket || bucket.blockedUntil <= now) return { ok: true };
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((bucket.blockedUntil - now) / 1000)) };
  }

  /** Returns the new block when this failure starts or extends one. */
  fail(ip: string, now = Date.now()): { retryAfterSec: number } | null {
    this.trim();
    const bucket = this.buckets.get(ip) ?? { fails: 0, blockedUntil: 0 };
    bucket.fails += 1;
    let blocked: { retryAfterSec: number } | null = null;
    if (bucket.fails >= this.maxBeforeBlock) {
      const exp = bucket.fails - (this.maxBeforeBlock - 1);
      const delay = Math.min(this.capMs, 1000 * 2 ** exp);
      bucket.blockedUntil = now + delay;
      blocked = { retryAfterSec: Math.max(1, Math.ceil(delay / 1000)) };
    }
    this.buckets.set(ip, bucket);
    return blocked;
  }

  success(ip: string): void {
    this.buckets.delete(ip);
  }

  private trim(): void {
    if (this.buckets.size <= 10000) return;
    const first = this.buckets.keys().next().value;
    if (first !== undefined) this.buckets.delete(first);
  }
}
