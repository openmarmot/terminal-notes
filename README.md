# Terminal Notes

A small GTK app that wraps a **real system terminal** in tabs, with a notes pane on each tab so you can remember what is running where.

Each tab embeds a [VTE](https://gitlab.gnome.org/GNOME/vte) pseudo-terminal running your `$SHELL`. That means full terminal behavior: `sudo su`, Docker, kubectl, interactive TUI apps, `opencode`, `opencode web`, etc.

## Why

When you juggle many long-running terminal sessions, it is easy to lose track of which window is the staging deploy, which is port-forwarding, and which is an agent session. This app keeps a labeled notes area next to each shell.

## Requirements

System packages (Ubuntu/Debian):

```bash
sudo apt install python3-gi gir1.2-gtk-3.0 gir1.2-vte-2.91
```

No pip dependencies.

## Run

```bash
./run.sh
# or
python3 main.py
```

## Features

| Action | How |
|--------|-----|
| New tab | **Ctrl+Shift+T** or File → New Tab |
| Close tab | **Ctrl+Shift+W** or Tabs → Close Tab |
| Change icon | Notes pane dropdown/grid, **Ctrl+Shift+I**, or double-click the tab emoji |
| Switch tabs | **Ctrl+PageUp / Ctrl+PageDown** |
| Restart shell | Tabs → Restart Shell (keeps notes) |
| Save session | Auto-saves; **Ctrl+Shift+S** forces save |
| Quit | **Ctrl+Q** |

- Tab bar shows a **large emoji icon** only (easy to scan with many tabs). Hover shows the notes summary.
- Icon + notes are stored in `~/.config/terminal-notes/session.json` and restored on next launch.
- Terminal processes themselves are **not** restored (only icons/notes). Re-run commands after open as needed.
- Right-click the terminal for Copy / Paste / Restart shell.

## Layout

Each tab is split:

```
┌─────────────────────────────┬──────────────────┐
│                             │ Tab icon (grid)  │
│   Real system shell (VTE)   │ Notes            │
│                             │                  │
└─────────────────────────────┴──────────────────┘
```

Drag the sash to resize. Pick a distinct emoji per concern (🐳 docker, ☸️ k8s, 🤖 AI, …).

## Tips

1. Open a tab per concern and assign a unique icon.
2. Write a short note (first line becomes the hover tooltip).
3. Run whatever you need in the shell — it is your normal interactive shell.

## Limitations

- Session restore does **not** reattach to old processes; only notes/titles come back.
- This is a thin GUI around VTE, not a full terminal emulator suite (no profiles UI, no splits beyond notes). For power splits, use tmux *inside* a tab.
