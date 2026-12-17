import type { Socket } from "node:net";

/** 12 hours, absolute from login. */
export const SESSION_TTL_SEC = 12 * 60 * 60;

export const SECURITY_HEADERS: Record<string, string> = {
  // xterm.js injects <style> elements for cell metrics and the scrollbar.
  // Scripts stay same-origin only: no inline script, no eval, no CDN.
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "connect-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "worker-src 'none'",
  ].join("; "),
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "X-DNS-Prefetch-Control": "off",
  // same-origin, not no-referrer. The login form is a navigation, not a CORS
  // fetch. no-referrer makes the browser send Origin: null on that POST, and
  // the origin check then rejects a correct password. same-origin keeps the
  // real Origin for a form on this host and still sends null cross-origin.
  "Referrer-Policy": "same-origin",
  "Cache-Control": "no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function clientIp(socket: Socket): string {
  const addr = socket.remoteAddress || "unknown";
  return addr.startsWith("::ffff:") ? addr.slice(7) : addr;
}

export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return null;
}

export function sessionCookie(token: string, tls: boolean, maxAgeSec: number): string {
  const parts = [
    `tn_session=${token}`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/",
    `Max-Age=${maxAgeSec}`,
  ];
  if (tls) parts.push("Secure");
  return parts.join("; ");
}

/**
 * WebSocket and state-changing requests must come from the page itself.
 * Compares the Origin host to the Host header and checks the scheme.
 */
export function originMatches(
  originHeader: string | undefined,
  hostHeader: string | undefined,
  tls: boolean,
): boolean {
  if (!originHeader || !hostHeader) return false;
  if (originHeader === "null") return false;
  let origin: URL;
  try {
    origin = new URL(originHeader);
  } catch {
    return false;
  }
  if (origin.username || origin.password) return false;
  if (origin.protocol !== (tls ? "https:" : "http:")) return false;
  const host = hostHeader.trim().toLowerCase();
  if (!host || /[\s@\\/]/.test(host)) return false;
  if (origin.host.toLowerCase() === host) return true;
  const name = origin.hostname.toLowerCase();
  if (!origin.port && tls && host === `${name}:443`) return true;
  if (!origin.port && !tls && host === `${name}:80`) return true;
  return false;
}
