#!/usr/bin/env python3
"""
Terminal Notes — tabbed system terminal with per-tab notes.

Each tab embeds a real VTE PTY (your $SHELL), so sudo, docker, kubectl,
opencode, and interactive TUIs work like a normal terminal. A notes pane
sits beside each terminal so you can label what is running where.
"""

from __future__ import annotations

import json
import os
import signal
import sys
from datetime import datetime, timezone
from pathlib import Path

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
gi.require_version("Vte", "2.91")
gi.require_version("Pango", "1.0")

from gi.repository import Gdk, GLib, Gtk, Pango, Vte  # noqa: E402

APP_NAME = "Terminal Notes"
APP_ID = "local.terminal-notes"
CONFIG_DIR = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "terminal-notes"
SESSION_FILE = CONFIG_DIR / "session.json"
DEFAULT_SHELL = os.environ.get("SHELL") or "/bin/bash"
DEFAULT_ICON = "💻"

# (emoji, short label) — tab bar shows only the emoji so many tabs stay scannable
TAB_ICONS: list[tuple[str, str]] = [
    ("💻", "Terminal"),
    ("🐳", "Docker"),
    ("☸️", "Kubernetes"),
    ("🚀", "Deploy"),
    ("🔧", "Dev / tools"),
    ("🌐", "Web / server"),
    ("🤖", "AI"),
    ("📦", "Packages"),
    ("🗄️", "Database"),
    ("🔍", "Debug / logs"),
    ("📝", "Notes / docs"),
    ("🔥", "Prod / hot"),
    ("🧪", "Test / staging"),
    ("⚙️", "Config"),
    ("🔐", "Root / secrets"),
    ("📡", "Network"),
    ("☁️", "Cloud"),
    ("📊", "Metrics"),
    ("📈", "Monitor"),
    ("🖥️", "System"),
    ("🏠", "Home / local"),
    ("⚡", "Quick task"),
    ("🐛", "Bugfix"),
    ("🎮", "Other"),
]
ICON_BY_EMOJI = {emoji: label for emoji, label in TAB_ICONS}
ICON_EMOJIS = [emoji for emoji, _ in TAB_ICONS]

# Comfortable dark terminal palette (close to common defaults)
FG = Gdk.RGBA()
FG.parse("#e6e6e6")
BG = Gdk.RGBA()
BG.parse("#1e1e1e")
CURSOR = Gdk.RGBA()
CURSOR.parse("#ffffff")


def normalize_icon(value: str | None) -> str:
    if not value:
        return DEFAULT_ICON
    # Prefer exact match; otherwise take first grapheme-ish token
    value = value.strip()
    if value in ICON_BY_EMOJI:
        return value
    # Allow saved custom emoji not in the palette
    if value:
        return value
    return DEFAULT_ICON


def icon_label(emoji: str) -> str:
    return ICON_BY_EMOJI.get(emoji, "Custom")


def ensure_config_dir() -> None:
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)


def load_session() -> list[dict]:
    ensure_config_dir()
    if not SESSION_FILE.exists():
        return []
    try:
        data = json.loads(SESSION_FILE.read_text(encoding="utf-8"))
        tabs = data.get("tabs", [])
        if isinstance(tabs, list):
            return tabs
    except (OSError, json.JSONDecodeError, TypeError):
        pass
    return []


def save_session(tabs: list[dict]) -> None:
    ensure_config_dir()
    payload = {
        "saved_at": datetime.now(timezone.utc).isoformat(),
        "tabs": tabs,
    }
    tmp = SESSION_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    tmp.replace(SESSION_FILE)


class TerminalTab(Gtk.Box):
    """One tab: VTE terminal + notes side panel."""

    def __init__(
        self,
        app: "TerminalNotesApp",
        icon: str = DEFAULT_ICON,
        notes: str = "",
        title: str = "",
    ) -> None:
        super().__init__(orientation=Gtk.Orientation.HORIZONTAL, spacing=0)
        self.app = app
        self._icon = normalize_icon(icon)
        # Keep legacy title only as fallback tooltip if notes are empty
        self._legacy_title = (title or "").strip()
        self._closed = False
        self._spawned = False
        self._icon_buttons: dict[str, Gtk.RadioButton] = {}
        self._icon_syncing = False

        self.paned = Gtk.Paned(orientation=Gtk.Orientation.HORIZONTAL)
        self.pack_start(self.paned, True, True, 0)

        # --- Terminal ---
        term_frame = Gtk.Frame(label=None)
        term_frame.set_shadow_type(Gtk.ShadowType.IN)
        scrolled_term = Gtk.ScrolledWindow()
        scrolled_term.set_policy(Gtk.PolicyType.AUTOMATIC, Gtk.PolicyType.AUTOMATIC)
        scrolled_term.set_overlay_scrolling(False)

        self.terminal = Vte.Terminal()
        self.terminal.set_cursor_blink_mode(Vte.CursorBlinkMode.SYSTEM)
        self.terminal.set_mouse_autohide(True)
        self.terminal.set_scroll_on_output(False)
        self.terminal.set_scroll_on_keystroke(True)
        self.terminal.set_scrollback_lines(10000)
        self.terminal.set_font(Pango.FontDescription("Monospace 11"))
        self.terminal.set_colors(FG, BG, None)
        self.terminal.set_color_cursor(CURSOR)
        self.terminal.connect("child-exited", self._on_child_exited)
        self.terminal.connect("button-press-event", self._on_term_button)

        scrolled_term.add(self.terminal)
        term_frame.add(scrolled_term)
        self.paned.pack1(term_frame, True, True)

        # --- Notes / icon picker ---
        notes_box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        notes_box.set_margin_start(6)
        notes_box.set_margin_end(6)
        notes_box.set_margin_top(4)
        notes_box.set_margin_bottom(4)
        notes_box.set_size_request(280, -1)

        icon_header = Gtk.Label(label="Tab icon")
        icon_header.set_halign(Gtk.Align.START)
        icon_header.get_style_context().add_class("dim-label")
        notes_box.pack_start(icon_header, False, False, 0)

        # Dropdown for keyboard-friendly selection
        self.icon_combo = Gtk.ComboBoxText()
        for emoji, name in TAB_ICONS:
            self.icon_combo.append(emoji, f"{emoji}  {name}")
        if self._icon in ICON_BY_EMOJI:
            self.icon_combo.set_active_id(self._icon)
        else:
            # Custom / unknown: add a temporary entry
            self.icon_combo.append(self._icon, f"{self._icon}  Custom")
            self.icon_combo.set_active_id(self._icon)
        self.icon_combo.connect("changed", self._on_icon_combo_changed)
        notes_box.pack_start(self.icon_combo, False, False, 0)

        # Visual radio grid of emojis (easy click targets)
        icon_scroll = Gtk.ScrolledWindow()
        icon_scroll.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
        icon_scroll.set_min_content_height(120)
        icon_scroll.set_max_content_height(180)
        icon_scroll.set_shadow_type(Gtk.ShadowType.IN)

        flow = Gtk.FlowBox()
        flow.set_valign(Gtk.Align.START)
        flow.set_max_children_per_line(6)
        flow.set_min_children_per_line(4)
        flow.set_selection_mode(Gtk.SelectionMode.NONE)
        flow.set_homogeneous(True)
        flow.set_column_spacing(2)
        flow.set_row_spacing(2)
        flow.set_margin_start(4)
        flow.set_margin_end(4)
        flow.set_margin_top(4)
        flow.set_margin_bottom(4)

        group: Gtk.RadioButton | None = None
        for emoji, name in TAB_ICONS:
            btn = Gtk.RadioButton.new_from_widget(group)
            if group is None:
                group = btn
            btn.set_mode(False)  # draw as toggle, not classic radio
            btn.set_tooltip_text(name)
            btn.set_relief(Gtk.ReliefStyle.NONE)
            lbl = Gtk.Label()
            lbl.set_markup(f'<span size="large">{emoji}</span>')
            btn.add(lbl)
            btn.connect("toggled", self._on_icon_radio_toggled, emoji)
            self._icon_buttons[emoji] = btn
            flow.add(btn)

        if self._icon in self._icon_buttons:
            self._icon_syncing = True
            self._icon_buttons[self._icon].set_active(True)
            self._icon_syncing = False

        icon_scroll.add(flow)
        notes_box.pack_start(icon_scroll, False, False, 0)

        notes_label = Gtk.Label(label="Notes")
        notes_label.set_halign(Gtk.Align.START)
        notes_label.get_style_context().add_class("dim-label")
        notes_box.pack_start(notes_label, False, False, 0)

        hint = Gtk.Label(
            label="Describe what this terminal is for.\nHover a tab icon to see this text."
        )
        hint.set_halign(Gtk.Align.START)
        hint.set_line_wrap(True)
        hint.get_style_context().add_class("dim-label")
        notes_box.pack_start(hint, False, False, 0)

        scrolled_notes = Gtk.ScrolledWindow()
        scrolled_notes.set_policy(Gtk.PolicyType.AUTOMATIC, Gtk.PolicyType.AUTOMATIC)
        scrolled_notes.set_shadow_type(Gtk.ShadowType.IN)
        scrolled_notes.set_vexpand(True)

        self.notes_view = Gtk.TextView()
        self.notes_view.set_wrap_mode(Gtk.WrapMode.WORD_CHAR)
        self.notes_view.set_left_margin(6)
        self.notes_view.set_right_margin(6)
        self.notes_view.set_top_margin(4)
        self.notes_view.set_bottom_margin(4)
        self.notes_buffer = self.notes_view.get_buffer()
        if notes:
            self.notes_buffer.set_text(notes)
        elif self._legacy_title and self._legacy_title != "Terminal":
            # Migrate old title-only sessions into notes
            self.notes_buffer.set_text(self._legacy_title)
        self.notes_buffer.connect("changed", self._on_notes_changed)
        scrolled_notes.add(self.notes_view)
        notes_box.pack_start(scrolled_notes, True, True, 0)

        self.paned.pack2(notes_box, False, True)

        self.show_all()
        # Give terminal ~70% width after widgets are realized
        GLib.idle_add(self._set_initial_paned_position)

    def _set_initial_paned_position(self) -> bool:
        alloc = self.get_allocated_width()
        if alloc > 100:
            self.paned.set_position(int(alloc * 0.72))
        return False

    @property
    def icon(self) -> str:
        return self._icon

    @icon.setter
    def icon(self, value: str) -> None:
        emoji = normalize_icon(value)
        if emoji == self._icon:
            return
        self._icon = emoji
        self._sync_icon_widgets()
        self.app.update_tab_label(self)

    def _sync_icon_widgets(self) -> None:
        self._icon_syncing = True
        try:
            if self.icon_combo.get_active_id() != self._icon:
                if self.icon_combo.set_active_id(self._icon) is False:
                    self.icon_combo.append(self._icon, f"{self._icon}  Custom")
                    self.icon_combo.set_active_id(self._icon)
            btn = self._icon_buttons.get(self._icon)
            if btn is not None and not btn.get_active():
                btn.set_active(True)
        finally:
            self._icon_syncing = False

    def _on_icon_combo_changed(self, combo: Gtk.ComboBoxText) -> None:
        if self._icon_syncing:
            return
        active_id = combo.get_active_id()
        if active_id:
            self.icon = active_id

    def _on_icon_radio_toggled(self, button: Gtk.RadioButton, emoji: str) -> None:
        if self._icon_syncing or not button.get_active():
            return
        self.icon = emoji

    def get_notes(self) -> str:
        start, end = self.notes_buffer.get_bounds()
        return self.notes_buffer.get_text(start, end, False)

    def tooltip_text(self) -> str:
        notes = self.get_notes().strip()
        if notes:
            first = notes.splitlines()[0].strip()
            more = len(notes.splitlines()) > 1
            label = icon_label(self._icon)
            tip = f"{self._icon} {label}"
            if first:
                tip = f"{self._icon} {first}"
            if more:
                tip += "…"
            return tip
        if self._legacy_title:
            return f"{self._icon} {self._legacy_title}"
        return f"{self._icon} {icon_label(self._icon)}"

    def spawn_shell(self, cwd: str | None = None) -> None:
        if self._spawned:
            return
        shell = DEFAULT_SHELL
        argv = [shell]
        # Login-ish interactive shell so PATH / profiles match a normal terminal
        if os.path.basename(shell) in ("bash", "zsh", "sh"):
            argv = [shell, "-i"]

        env = os.environ.copy()
        env.setdefault("TERM", "xterm-256color")
        env.setdefault("COLORTERM", "truecolor")
        # Flat list of KEY=VALUE for VTE
        envv = [f"{k}={v}" for k, v in env.items()]

        working_dir = cwd or os.path.expanduser("~")
        if not os.path.isdir(working_dir):
            working_dir = os.path.expanduser("~")

        def _spawn_callback(terminal, pid, error, user_data=None):
            if error is not None:
                msg = error.message if hasattr(error, "message") else str(error)
                self.terminal.feed(
                    f"\r\n\x1b[31mFailed to start shell: {msg}\x1b[0m\r\n".encode()
                )
                return
            self._spawned = True

        self.terminal.spawn_async(
            Vte.PtyFlags.DEFAULT,
            working_dir,
            argv,
            envv,
            GLib.SpawnFlags.DEFAULT,
            None,  # child_setup
            None,  # child_setup_data
            -1,  # timeout
            None,  # cancellable
            _spawn_callback,
            None,
        )

    def _on_child_exited(self, terminal, status) -> None:
        if self._closed:
            return
        self._spawned = False
        # Keep the tab (and notes); spawn a fresh shell so the pane stays useful
        self.terminal.feed(
            "\r\n\x1b[33m[shell exited — starting a new shell…]\x1b[0m\r\n".encode()
        )
        GLib.timeout_add(150, self._respawn_after_exit)

    def _respawn_after_exit(self) -> bool:
        if not self._closed and not self._spawned:
            self.spawn_shell()
        return False

    def restart_shell(self) -> None:
        if self._spawned:
            # Try to hang up the child; VTE will fire child-exited
            try:
                pty = self.terminal.get_pty()
                if pty is not None:
                    fd = pty.get_fd()
                    # Best-effort: send SIGHUP to foreground process group
                    os.write(fd, b"\x04")  # EOT if at prompt; otherwise ignore
            except OSError:
                pass
        self._spawned = False
        # Clear and respawn
        self.terminal.reset(True, True)
        self.spawn_shell()

    def _on_notes_changed(self, _buffer) -> None:
        self.app.update_tab_tooltip(self)
        self.app.schedule_save()

    def _on_term_button(self, widget, event) -> bool:
        # Middle-click paste is built-in; right-click context menu
        if event.type == Gdk.EventType.BUTTON_PRESS and event.button == 3:
            menu = Gtk.Menu()
            items = [
                ("Copy", self._copy),
                ("Paste", self._paste),
                ("—", None),
                ("Restart shell", lambda: self.restart_shell()),
            ]
            for label, handler in items:
                if label == "—":
                    menu.append(Gtk.SeparatorMenuItem())
                    continue
                item = Gtk.MenuItem(label=label)
                item.connect("activate", lambda _i, h=handler: h())
                menu.append(item)
            menu.show_all()
            menu.popup_at_pointer(event)
            return True
        return False

    def _copy(self) -> None:
        self.terminal.copy_clipboard_format(Vte.Format.TEXT)

    def _paste(self) -> None:
        self.terminal.paste_clipboard()

    def close(self) -> None:
        self._closed = True


class TerminalNotesApp(Gtk.Application):
    def __init__(self) -> None:
        super().__init__(application_id=APP_ID)
        self.window: Gtk.ApplicationWindow | None = None
        self.notebook: Gtk.Notebook | None = None
        self._save_timeout_id = 0
        self._tabs: list[TerminalTab] = []

    def do_activate(self) -> None:
        if self.window is not None:
            self.window.present()
            return

        self.window = Gtk.ApplicationWindow(application=self, title=APP_NAME)
        self.window.set_default_size(1280, 800)
        self.window.set_icon_name("utilities-terminal")
        self.window.connect("delete-event", self._on_delete)

        # Accelerators
        accel = Gtk.AccelGroup()
        self.window.add_accel_group(accel)

        vbox = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=0)
        self.window.add(vbox)

        vbox.pack_start(self._build_menu_bar(accel), False, False, 0)

        self.notebook = Gtk.Notebook()
        self.notebook.set_scrollable(True)
        self.notebook.set_show_border(True)
        self.notebook.connect("page-removed", self._on_page_removed)
        vbox.pack_start(self.notebook, True, True, 0)

        status = Gtk.Statusbar()
        self.status_ctx = status.get_context_id("main")
        status.push(
            self.status_ctx,
            "Ctrl+Shift+T new tab · Ctrl+Shift+I change icon · Ctrl+Shift+W close · notes persist on exit",
        )
        vbox.pack_end(status, False, False, 0)

        # Restore previous session or open one tab
        session = load_session()
        if session:
            for entry in session:
                icon = entry.get("icon") or DEFAULT_ICON
                notes = entry.get("notes") or ""
                title = entry.get("title") or ""
                self.add_tab(icon=icon, notes=notes, title=title, focus=False)
            self.notebook.set_current_page(0)
        else:
            self.add_tab(icon=DEFAULT_ICON, notes="", focus=True)

        self.window.show_all()
        # Focus the first terminal
        if self._tabs:
            self._tabs[0].terminal.grab_focus()

    def _build_menu_bar(self, accel: Gtk.AccelGroup) -> Gtk.MenuBar:
        menubar = Gtk.MenuBar()

        # File
        file_menu = Gtk.Menu()
        file_item = Gtk.MenuItem(label="_File")
        file_item.set_submenu(file_menu)
        file_item.set_use_underline(True)
        menubar.append(file_item)

        new_tab = Gtk.MenuItem(label="New Tab")
        new_tab.connect("activate", lambda *_: self.add_tab())
        new_tab.add_accelerator(
            "activate", accel, Gdk.KEY_T, Gdk.ModifierType.CONTROL_MASK | Gdk.ModifierType.SHIFT_MASK, Gtk.AccelFlags.VISIBLE
        )
        file_menu.append(new_tab)

        save_item = Gtk.MenuItem(label="Save Session Now")
        save_item.connect("activate", lambda *_: self.save_now())
        save_item.add_accelerator(
            "activate", accel, Gdk.KEY_S, Gdk.ModifierType.CONTROL_MASK | Gdk.ModifierType.SHIFT_MASK, Gtk.AccelFlags.VISIBLE
        )
        file_menu.append(save_item)

        file_menu.append(Gtk.SeparatorMenuItem())

        quit_item = Gtk.MenuItem(label="Quit")
        quit_item.connect("activate", lambda *_: self.quit_app())
        quit_item.add_accelerator(
            "activate", accel, Gdk.KEY_Q, Gdk.ModifierType.CONTROL_MASK, Gtk.AccelFlags.VISIBLE
        )
        file_menu.append(quit_item)

        # Tabs
        tabs_menu = Gtk.Menu()
        tabs_item = Gtk.MenuItem(label="_Tabs")
        tabs_item.set_submenu(tabs_menu)
        tabs_item.set_use_underline(True)
        menubar.append(tabs_item)

        change_icon = Gtk.MenuItem(label="Change Icon…")
        change_icon.connect("activate", lambda *_: self.change_current_icon())
        change_icon.add_accelerator(
            "activate",
            accel,
            Gdk.KEY_I,
            Gdk.ModifierType.CONTROL_MASK | Gdk.ModifierType.SHIFT_MASK,
            Gtk.AccelFlags.VISIBLE,
        )
        tabs_menu.append(change_icon)

        tabs_menu.append(Gtk.SeparatorMenuItem())

        close_tab = Gtk.MenuItem(label="Close Tab")
        close_tab.connect("activate", lambda *_: self.close_current_tab())
        close_tab.add_accelerator(
            "activate",
            accel,
            Gdk.KEY_W,
            Gdk.ModifierType.CONTROL_MASK | Gdk.ModifierType.SHIFT_MASK,
            Gtk.AccelFlags.VISIBLE,
        )
        tabs_menu.append(close_tab)

        restart = Gtk.MenuItem(label="Restart Shell in Current Tab")
        restart.connect("activate", lambda *_: self.restart_current_shell())
        tabs_menu.append(restart)

        next_tab = Gtk.MenuItem(label="Next Tab")
        next_tab.connect("activate", lambda *_: self.cycle_tab(1))
        next_tab.add_accelerator(
            "activate", accel, Gdk.KEY_Page_Down, Gdk.ModifierType.CONTROL_MASK, Gtk.AccelFlags.VISIBLE
        )
        tabs_menu.append(next_tab)

        prev_tab = Gtk.MenuItem(label="Previous Tab")
        prev_tab.connect("activate", lambda *_: self.cycle_tab(-1))
        prev_tab.add_accelerator(
            "activate", accel, Gdk.KEY_Page_Up, Gdk.ModifierType.CONTROL_MASK, Gtk.AccelFlags.VISIBLE
        )
        tabs_menu.append(prev_tab)

        # Help
        help_menu = Gtk.Menu()
        help_item = Gtk.MenuItem(label="_Help")
        help_item.set_submenu(help_menu)
        help_item.set_use_underline(True)
        menubar.append(help_item)

        about = Gtk.MenuItem(label="About")
        about.connect("activate", self._on_about)
        help_menu.append(about)

        return menubar

    def add_tab(
        self,
        icon: str = DEFAULT_ICON,
        notes: str = "",
        title: str = "",
        focus: bool = True,
    ) -> TerminalTab:
        assert self.notebook is not None
        tab = TerminalTab(self, icon=icon, notes=notes, title=title)
        self._tabs.append(tab)

        label_box = self._make_tab_label(tab)
        page_idx = self.notebook.append_page(tab, label_box)
        self.notebook.set_tab_reorderable(tab, True)
        tab.spawn_shell()

        if focus:
            self.notebook.set_current_page(page_idx)
            GLib.idle_add(tab.terminal.grab_focus)

        self.schedule_save()
        return tab

    def _make_tab_label(self, tab: TerminalTab) -> Gtk.Box:
        box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=0)
        box.set_margin_start(4)
        box.set_margin_end(4)

        label = Gtk.Label()
        label.set_markup(f'<span size="xx-large">{GLib.markup_escape_text(tab.icon)}</span>')
        label.set_tooltip_text(tab.tooltip_text())
        # Double-click tab icon to open the icon picker
        event_box = Gtk.EventBox()
        event_box.add(label)
        event_box.set_tooltip_text(tab.tooltip_text())
        event_box.connect(
            "button-press-event",
            lambda _w, e, t=tab: self._on_tab_label_click(t, e),
        )
        box.pack_start(event_box, True, True, 0)

        box.show_all()
        box._icon_label = label  # type: ignore[attr-defined]
        box._event_box = event_box  # type: ignore[attr-defined]
        tab._label_widget = box  # type: ignore[attr-defined]
        return box

    def _on_tab_label_click(self, tab: TerminalTab, event) -> bool:
        if event.type == Gdk.EventType._2BUTTON_PRESS:
            self.change_icon(tab)
            return True
        return False

    def update_tab_label(self, tab: TerminalTab) -> None:
        label_box = getattr(tab, "_label_widget", None)
        if label_box is None:
            return
        icon_label_w = getattr(label_box, "_icon_label", None)
        if icon_label_w is not None:
            icon_label_w.set_markup(
                f'<span size="xx-large">{GLib.markup_escape_text(tab.icon)}</span>'
            )
        self.update_tab_tooltip(tab)
        self.schedule_save()

    def update_tab_tooltip(self, tab: TerminalTab) -> None:
        label_box = getattr(tab, "_label_widget", None)
        if label_box is None:
            return
        tip = tab.tooltip_text()
        icon_label_w = getattr(label_box, "_icon_label", None)
        event_box = getattr(label_box, "_event_box", None)
        if icon_label_w is not None:
            icon_label_w.set_tooltip_text(tip)
        if event_box is not None:
            event_box.set_tooltip_text(tip)

    def close_tab(self, tab: TerminalTab) -> None:
        assert self.notebook is not None
        if len(self._tabs) <= 1:
            # Keep at least one tab; restart instead of closing the app accidentally
            dialog = Gtk.MessageDialog(
                transient_for=self.window,
                modal=True,
                message_type=Gtk.MessageType.QUESTION,
                buttons=Gtk.ButtonsType.YES_NO,
                text="Close the last tab and quit?",
            )
            dialog.format_secondary_text("Session notes will be saved.")
            response = dialog.run()
            dialog.destroy()
            if response == Gtk.ResponseType.YES:
                self.quit_app()
            return

        page_num = self.notebook.page_num(tab)
        if page_num < 0:
            return
        tab.close()
        if tab in self._tabs:
            self._tabs.remove(tab)
        self.notebook.remove_page(page_num)
        self.schedule_save()

    def close_current_tab(self) -> None:
        tab = self.current_tab()
        if tab:
            self.close_tab(tab)

    def current_tab(self) -> TerminalTab | None:
        assert self.notebook is not None
        page = self.notebook.get_current_page()
        if page < 0:
            return None
        child = self.notebook.get_nth_page(page)
        if isinstance(child, TerminalTab):
            return child
        return None

    def change_current_icon(self) -> None:
        tab = self.current_tab()
        if tab:
            self.change_icon(tab)

    def change_icon(self, tab: TerminalTab) -> None:
        """Modal icon picker (also available in the notes pane)."""
        dialog = Gtk.Dialog(
            title="Change Tab Icon",
            transient_for=self.window,
            modal=True,
            destroy_with_parent=True,
        )
        dialog.add_buttons(
            Gtk.STOCK_CANCEL,
            Gtk.ResponseType.CANCEL,
            Gtk.STOCK_OK,
            Gtk.ResponseType.OK,
        )
        dialog.set_default_response(Gtk.ResponseType.OK)
        box = dialog.get_content_area()
        box.set_spacing(8)
        box.set_margin_top(12)
        box.set_margin_bottom(12)
        box.set_margin_start(12)
        box.set_margin_end(12)

        box.pack_start(Gtk.Label(label="Pick an icon for this tab:", xalign=0), False, False, 0)

        combo = Gtk.ComboBoxText()
        for emoji, name in TAB_ICONS:
            combo.append(emoji, f"{emoji}  {name}")
        if tab.icon in ICON_BY_EMOJI:
            combo.set_active_id(tab.icon)
        else:
            combo.append(tab.icon, f"{tab.icon}  Custom")
            combo.set_active_id(tab.icon)
        box.pack_start(combo, False, False, 0)

        flow = Gtk.FlowBox()
        flow.set_max_children_per_line(6)
        flow.set_selection_mode(Gtk.SelectionMode.NONE)
        flow.set_homogeneous(True)
        radios: dict[str, Gtk.RadioButton] = {}
        group: Gtk.RadioButton | None = None
        selected = {"emoji": tab.icon}

        def on_toggle(button: Gtk.RadioButton, emoji: str) -> None:
            if button.get_active():
                selected["emoji"] = emoji
                combo.set_active_id(emoji)

        def on_combo(_c: Gtk.ComboBoxText) -> None:
            aid = combo.get_active_id()
            if not aid:
                return
            selected["emoji"] = aid
            btn = radios.get(aid)
            if btn is not None and not btn.get_active():
                btn.set_active(True)

        combo.connect("changed", on_combo)

        for emoji, name in TAB_ICONS:
            btn = Gtk.RadioButton.new_from_widget(group)
            if group is None:
                group = btn
            btn.set_mode(False)
            btn.set_tooltip_text(name)
            lbl = Gtk.Label()
            lbl.set_markup(f'<span size="xx-large">{emoji}</span>')
            btn.add(lbl)
            btn.connect("toggled", on_toggle, emoji)
            radios[emoji] = btn
            flow.add(btn)
        if tab.icon in radios:
            radios[tab.icon].set_active(True)

        box.pack_start(flow, True, True, 0)
        dialog.set_default_size(360, 320)
        dialog.show_all()
        response = dialog.run()
        if response == Gtk.ResponseType.OK:
            tab.icon = selected["emoji"]
        dialog.destroy()

    def restart_current_shell(self) -> None:
        tab = self.current_tab()
        if tab:
            tab.restart_shell()
            tab.terminal.grab_focus()

    def cycle_tab(self, delta: int) -> None:
        assert self.notebook is not None
        n = self.notebook.get_n_pages()
        if n <= 0:
            return
        page = (self.notebook.get_current_page() + delta) % n
        self.notebook.set_current_page(page)
        tab = self.current_tab()
        if tab:
            tab.terminal.grab_focus()

    def _on_page_removed(self, _notebook, _child, _page_num) -> None:
        pass

    def collect_session(self) -> list[dict]:
        # Preserve notebook order
        assert self.notebook is not None
        result = []
        for i in range(self.notebook.get_n_pages()):
            child = self.notebook.get_nth_page(i)
            if isinstance(child, TerminalTab):
                result.append({"icon": child.icon, "notes": child.get_notes()})
        return result

    def schedule_save(self) -> None:
        if self._save_timeout_id:
            GLib.source_remove(self._save_timeout_id)
        self._save_timeout_id = GLib.timeout_add(800, self._do_save)

    def _do_save(self) -> bool:
        self._save_timeout_id = 0
        try:
            save_session(self.collect_session())
        except OSError as exc:
            print(f"Failed to save session: {exc}", file=sys.stderr)
        return False

    def save_now(self) -> None:
        if self._save_timeout_id:
            GLib.source_remove(self._save_timeout_id)
            self._save_timeout_id = 0
        save_session(self.collect_session())
        if self.window:
            # brief flash in title
            self.window.set_title(f"{APP_NAME} — session saved")
            GLib.timeout_add(1500, lambda: self.window and self.window.set_title(APP_NAME) or False)

    def _on_delete(self, *_args) -> bool:
        self.save_now()
        return False  # allow destroy

    def quit_app(self) -> None:
        self.save_now()
        self.quit()

    def _on_about(self, *_args) -> None:
        dialog = Gtk.AboutDialog(
            transient_for=self.window,
            modal=True,
            program_name=APP_NAME,
            version="1.0",
            comments=(
                "Tabbed system terminal with per-tab notes.\n"
                "Each tab is a real VTE PTY — sudo, docker, kubectl, opencode, etc. work.\n\n"
                f"Session file: {SESSION_FILE}"
            ),
            license_type=Gtk.License.MIT_X11,
        )
        dialog.run()
        dialog.destroy()


def main() -> int:
    # Make Ctrl+C work when launched from a parent terminal
    signal.signal(signal.SIGINT, signal.SIG_DFL)
    app = TerminalNotesApp()
    return app.run(sys.argv)


if __name__ == "__main__":
    sys.exit(main())
