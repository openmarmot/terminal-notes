import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { LoginLimiter, SessionStore, writePasswordFile } from "./auth.ts";
import { ensurePrivateDir } from "./fsutil.ts";
import { Hub } from "./hub.ts";
import { createServer } from "./http.ts";
import { assertOutsideRepo, repoRoot } from "./paths.ts";
import { loadSession } from "./session.ts";

const MIN_NODE = [22, 6, 0];

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function nodeIsNewEnough(): boolean {
  const parts = process.versions.node.split(".").map((part) => Number(part));
  for (let i = 0; i < 3; i++) {
    const cur = parts[i] ?? 0;
    const need = MIN_NODE[i] ?? 0;
    if (cur > need) return true;
    if (cur < need) return false;
  }
  return true;
}

function parsePort(value: string): number {
  if (!/^\d+$/.test(value)) fail(`Invalid port: ${value}`);
  const port = Number(value);
  if (port > 65535) fail(`Invalid port: ${value}`);
  return port;
}

function readStdinPassword(): string {
  const buf = fs.readFileSync(0);
  let end = buf.length;
  if (end > 0 && buf[end - 1] === 0x0a) {
    end -= 1;
    if (end > 0 && buf[end - 1] === 0x0d) end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function lanUrls(bindHost: string, port: number, tls: boolean): string[] {
  const scheme = tls ? "https" : "http";
  const urls: string[] = [];
  const push = (host: string) => {
    const pretty = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    const url = `${scheme}://${pretty}:${port}/`;
    if (!urls.includes(url)) urls.push(url);
  };
  if (bindHost === "0.0.0.0" || bindHost === "::") {
    for (const entries of Object.values(os.networkInterfaces())) {
      for (const entry of entries ?? []) {
        const family = entry.family;
        if (entry.internal) continue;
        if (family !== "IPv4" && family !== 4) continue;
        push(entry.address);
      }
    }
    push("127.0.0.1");
  } else {
    push(bindHost);
  }
  return urls;
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return pathToFileURL(path.resolve(entry)).href === import.meta.url;
}

export function main(): void {
  if (!nodeIsNewEnough()) {
    fail(`Node.js >= ${MIN_NODE.join(".")} is required (type stripping). Found ${process.versions.node}.`);
  }

  const { values } = parseArgs({
    options: {
      host: { type: "string" },
      port: { type: "string" },
      cert: { type: "string" },
      key: { type: "string" },
      "config-dir": { type: "string" },
      "set-password-stdin": { type: "boolean", default: false },
    },
    strict: true,
  });

  const configDir = assertOutsideRepo(
    values["config-dir"] || process.env.TN_CONFIG_DIR || path.join(os.homedir(), ".config", "terminal-notes"),
    "the config directory",
  );
  ensurePrivateDir(configDir);
  const authFile = path.join(configDir, "auth.json");
  const sessionFile = path.join(configDir, "session.json");

  if (values["set-password-stdin"]) {
    try {
      writePasswordFile(authFile, readStdinPassword());
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
    console.log(`Password saved in ${authFile}`);
    return;
  }

  const py = spawnSync("python3", ["-c", "import pty, fcntl, termios"], { encoding: "utf8" });
  if (py.status !== 0) {
    fail("python3 with the stdlib pty module is required to spawn shells.");
  }

  if (!fs.existsSync(authFile)) {
    fail(`No password is set (${authFile}). Run ./start.sh and it will ask for one.`);
  }

  const certPath = values.cert || process.env.TN_TLS_CERT || "";
  const keyPath = values.key || process.env.TN_TLS_KEY || "";
  if (Boolean(certPath) !== Boolean(keyPath)) fail("TLS needs both a certificate and a key.");
  let certPem: Buffer | undefined;
  let keyPem: Buffer | undefined;
  if (certPath && keyPath) {
    const cert = assertOutsideRepo(certPath, "the TLS certificate");
    const key = assertOutsideRepo(keyPath, "the TLS private key");
    if (!fs.existsSync(cert) || !fs.existsSync(key)) fail(`TLS file not found: ${cert} / ${key}`);
    certPem = fs.readFileSync(cert);
    keyPem = fs.readFileSync(key);
  }
  const tls = Boolean(certPem && keyPem);

  const host = values.host || process.env.TN_HOST || "0.0.0.0";
  const port = parsePort(values.port || process.env.TN_PORT || "7681");

  const loaded = loadSession(sessionFile);
  if (loaded.quarantined) {
    console.error(`Unreadable session file was moved aside (${sessionFile}.corrupt). Starting with a fresh tab.`);
  }
  const sessions = new SessionStore();
  const limiter = new LoginLimiter();
  const hub = new Hub(path.join(repoRoot, "pty_helper.py"), sessionFile);
  hub.openInitial(loaded.tabs);
  if (loaded.migrated || loaded.tabs.length === 0) hub.saveNow();

  const server = createServer({
    tls,
    publicDir: path.join(repoRoot, "public"),
    authFile,
    sessions,
    limiter,
    hub,
    certPem,
    keyPem,
  });

  let shuttingDown = false;
  const shutdown = (signalName: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signalName}: saving notes and stopping shells`);
    try {
      hub.saveNow();
    } catch (err) {
      console.error(err);
    }
    hub.killAll();
    server.close();
    const started = Date.now();
    const wait = setInterval(() => {
      if (hub.aliveCount() === 0 || Date.now() - started > 1500) {
        clearInterval(wait);
        process.exit(0);
      }
    }, 50);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  const pings = setInterval(() => hub.ping(), 30_000);
  pings.unref();

  server.on("error", (err: Error & { code?: string }) => {
    if (err.code === "EADDRINUSE") fail(`Port ${port} is already in use.`);
    fail(err.message);
  });

  server.listen(port, host, () => {
    const addr = server.address();
    const actual = typeof addr === "object" && addr ? addr.port : port;
    console.log(`LISTENING ${actual} tls=${tls ? 1 : 0}`);
    console.log(`config ${configDir}`);
    for (const url of lanUrls(host, actual, tls)) console.log(url);
    if (!tls) {
      console.warn("WARNING: TLS is off. The password and session cookie cross the network in cleartext.");
    }
  });
}

if (isDirectRun()) {
  try {
    main();
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}
