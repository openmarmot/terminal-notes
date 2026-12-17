# Terminal Notes

A small web app that keeps a **real shell** in each tab, with a notes pane beside it, and serves that UI on your LAN.

Shells run in the server process, not in the browser. Closing the tab, reloading, or opening the same server from a phone reattaches to the running shell and replays recent output. Several browsers can watch the same tab at once.

## Requirements

- Linux
- [Node.js](https://nodejs.org/) **22.6 or newer** (the server is TypeScript run with Node's type stripping; there is no build)
- `python3` (standard library only — it owns the PTY)
- `openssl` if you turn on TLS

No `npm install`. The app has no runtime npm packages. The terminal emulator in the browser is vendored xterm.js; see [VENDORED.md](VENDORED.md).

## Start

```bash
./start.sh
```

The first run asks for a password (8 characters or more) and stores a scrypt hash in `~/.config/terminal-notes/auth.json` with mode `0600`. It then listens on `0.0.0.0:7681` and prints the URLs.

Change the password later:

```bash
./start.sh --set-password
```

There is also a Password button in the app. That asks for the current password.

| Flag / variable | Meaning | Default |
| --- | --- | --- |
| `--host` / `TN_HOST` | Bind address | `0.0.0.0` |
| `--port` / `TN_PORT` | Port | `7681` |
| `--config-dir` / `TN_CONFIG_DIR` | Config directory | `~/.config/terminal-notes` |
| `--cert` / `TN_TLS_CERT` | TLS certificate | off |
| `--key` / `TN_TLS_KEY` | TLS private key | off |

`--cert` and `--key` must be passed together. The config directory, certificate, and key must sit **outside this repository**. The server refuses a path inside the repo.

## LAN access

`0.0.0.0` is the default because the point is to open the UI from another device. At startup the process prints one URL per local IPv4 address, plus loopback. Use the address of the machine that is running `start.sh`. The other device must be able to reach that port (check the host firewall).

Everyone who knows the password shares the same shells. Treat the password like SSH.

## TLS

Without TLS the server prints a warning: the password and the session cookie cross the network in cleartext. For anything but a trusted LAN, use TLS.

A self-signed certificate, kept in the config directory:

```bash
mkdir -p ~/.config/terminal-notes
openssl req -x509 -newkey rsa:2048 \
  -keyout ~/.config/terminal-notes/key.pem \
  -out ~/.config/terminal-notes/cert.pem \
  -days 825 -nodes \
  -subj "/CN=terminal-notes"
chmod 600 ~/.config/terminal-notes/key.pem ~/.config/terminal-notes/cert.pem
./start.sh \
  --cert ~/.config/terminal-notes/cert.pem \
  --key ~/.config/terminal-notes/key.pem
```

Browsers warn about a self-signed certificate until you accept it for that host. The cookie is marked `Secure` only when TLS is on.

## Security model

- The process will not listen until a password hash exists. There is no anonymous mode.
- The hash is scrypt (`N=16384`, `r=8`, `p=1`) in `auth.json`. The file and `session.json` are mode `0600`. The config directory is mode `0700`.
- Password checks use `crypto.timingSafeEqual` on the derived keys.
- Five failed logins from one address start a backoff of 2s, 4s, 8s, … capped at 15 minutes. A locked-out attempt is rejected before the password is checked, including a correct password.
- A successful login sets `tn_session`: random, `HttpOnly`, `SameSite=Strict`, `Path=/`, 12-hour absolute expiry, and `Secure` when TLS is on. Sessions live in server memory only.
- State-changing requests must send an `Origin` whose host matches `Host` and whose scheme matches the server (http or https). `Referrer-Policy` is `same-origin` so the login form still sends that `Origin`. `no-referrer` makes the browser send `Origin: null` on a form POST, and the check rejects it.
- WebSocket upgrades need a valid session cookie **and** that same Origin check, so a page on another site cannot attach to your shell.
- Logged-out requests get the login page and its stylesheet and icon. The app, xterm.js, and the WebSocket are refused.
- Responses send `Content-Security-Policy` (`script-src 'self'`, no inline script), `frame-ancestors 'none'`, `X-Frame-Options: DENY`, and `X-Content-Type-Options: nosniff`. `style-src` allows inline style because xterm.js injects `<style>` elements for cell size and the scrollbar.
- Shells, scrollback, and login sessions stay in the server process. On SIGINT/SIGTERM the server saves notes and asks each PTY helper to kill its shell process group.
- The password hash, `session.json`, and any TLS certificate or key belong in `~/.config/terminal-notes/` (or a path you pass). They are not written into this repo. `.gitignore` also ignores `auth.json`, `session.json`, and common key and certificate names so a file dropped in the working tree is not committed by mistake.

## Using it

Each tab shows a large emoji. Hover the emoji to see the first line of that tab's notes. The notes pane has the same icon grid as the old GTK app, plus a box for any other emoji. Drag the sash to resize. On a narrow screen the notes pane starts hidden; the Notes button brings it back.

| Action | How |
| --- | --- |
| New tab | **+** or **Alt+Shift+T** (also Ctrl+Shift+T when the browser does not take it) |
| Close tab | **Close** or **Alt+Shift+W**. The last tab stays open. Logging out leaves the shells running. |
| Switch tab | Click, or **Alt+PageUp** / **Alt+PageDown** |
| Change icon | Click an emoji, double-click the tab, or **Alt+Shift+I** |
| Restart shell | **Restart** or **Alt+Shift+R**. Notes and the icon stay. The terminal is cleared. |
| Save notes | Automatic, or **Save** / **Alt+Shift+S** |
| Copy / paste | **Ctrl+Shift+C** / **Ctrl+Shift+V**, the buttons, or right-click. **Ctrl+C** still interrupts the foreground process. On plain HTTP the Paste button opens a box because browsers only expose the clipboard on HTTPS or localhost. |
| Log out | **Log out**. Shells keep running. |

Notes and icons are stored in `~/.config/terminal-notes/session.json`. A file written by the old GTK app is read as-is. A tab that only had a `title` (other than the placeholder `Terminal`) gets that title as its notes.

## Tests

```bash
node --experimental-strip-types --test test/*.test.ts
```

## Limitations

- Stopping the server kills the shells. Reloading the browser does not. A later start restores icons and notes, then starts new shells.
- Reattach replays a bounded ring (512 KiB per tab), not the full xterm scrollback.
- If two clients view one tab at different sizes, the last resize wins.
- This is one shared session for everyone who has the password, not a multi-user host.
- The shell inherits the environment of the process that ran `start.sh`.
- Extra splits still mean tmux inside a tab. There is no profile editor.
- The PTY helper uses Python's `forkpty` and is aimed at a Linux workstation.

## Breaking changes from the GTK app

- `main.py` and `run.sh` are gone. The entry point is `start.sh`.
- GTK, VTE, and a local display are no longer required. Node.js >= 22.6 is required. `python3` still is.
- A password is required. The app listens on the network instead of opening a local window.
- Terminal processes used to die when the window closed. They now live until the server stops.
