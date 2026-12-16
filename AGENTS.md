# Agent notes

## Zero runtime dependencies

This app has no runtime npm dependencies. Do not add any.

- TypeScript runs via Node's type stripping (`node --experimental-strip-types`). There is no build step.
- Node's strip-only mode rejects TypeScript syntax that emits code, including constructor parameter properties and enums. Do not use those.
- HTTP, HTTPS, and WebSocket are Node's stdlib plus `server/websocket.ts` (a hand-written RFC 6455 parser).
- The PTY is `pty_helper.py` (Python 3 standard library only).
- Do not add `tsc` or `@types/node` unless a change truly needs a typecheck step, and never import them from code that runs.

## Vendored files

Third-party browser code lives in `public/vendor/` and is recorded in `VENDORED.md` (version, upstream tarball, SHA-256).

- Check the files in. Do not load them from a CDN.
- Keep vendored files byte-for-byte with the recorded hashes. If an upstream file must be patched, document the patch and both hashes in `VENDORED.md`.

## Secrets and state

Never write passwords, hashes, session cookies, `session.json`, or TLS keys and certificates inside the repository. They belong in `~/.config/terminal-notes/` or a `--config-dir` / `--cert` / `--key` path outside the repo. The server refuses config, cert, and key paths inside the repo. `.gitignore` is a backstop for files created in the tree by mistake.

## Run and test

```bash
./start.sh
node --experimental-strip-types --test test/*.test.ts
```

Node.js >= 22.6 and python3 are required. Tests must use a temporary config directory outside the repo (the test helpers do this).

## Change log

Every change adds a dated bullet to `change_log.txt` (`YYYY-MM-DD — summary`).
