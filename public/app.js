import { Terminal } from "/static/vendor/xterm/xterm.mjs";
import { FitAddon } from "/static/vendor/xterm-addon-fit/addon-fit.mjs";

const tabsEl = document.querySelector("#tabs");
const termWrap = document.querySelector("#term-wrap");
const split = document.querySelector("#split");
const sash = document.querySelector("#sash");
const notesEl = document.querySelector("#notes");
const iconGrid = document.querySelector("#icon-grid");
const customIcon = document.querySelector("#custom-icon");
const statusEl = document.querySelector("#status-text");
const menu = document.querySelector("#menu");
const pasteDialog = document.querySelector("#paste-dialog");
const pasteText = document.querySelector("#paste-text");
const copyDialog = document.querySelector("#copy-dialog");
const copyText = document.querySelector("#copy-text");
const passwordDialog = document.querySelector("#password-dialog");
const helpDialog = document.querySelector("#help-dialog");

const term = new Terminal({
  cursorBlink: true,
  fontFamily: 'ui-monospace, "Cascadia Code", "Source Code Pro", Menlo, Consolas, monospace',
  fontSize: window.matchMedia("(max-width: 800px)").matches ? 13 : 15,
  scrollback: 10000,
  theme: {
    background: "#1e1e1e",
    foreground: "#e6e6e6",
    cursor: "#ffffff",
    selectionBackground: "#3a3d41",
  },
});
const fit = new FitAddon();
term.loadAddon(fit);
term.open(termWrap);

let ws = null;
let retryMs = 500;
let tabs = [];
let icons = [];
let activeId = null;
let notesTimer = 0;
let notesRatio = 0.3;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function setStatus(text) {
  statusEl.textContent = text;
}

function tabById(id) {
  return tabs.find((tab) => tab.id === id) ?? null;
}

function iconLabel(emoji) {
  const found = icons.find((item) => item.emoji === emoji);
  return found ? found.label : "Custom";
}

function tooltip(tab) {
  const trimmed = (tab.notes || "").trim();
  if (trimmed) {
    const lines = trimmed.split(/\r?\n/);
    const first = (lines[0] || "").trim();
    let tip = first ? `${tab.icon} ${first}` : `${tab.icon} ${iconLabel(tab.icon)}`;
    if (lines.length > 1) tip += "…";
    return tip;
  }
  return `${tab.icon} ${iconLabel(tab.icon)}`;
}

function send(obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(obj));
}

function sendInput(id, text) {
  if (!ws || ws.readyState !== WebSocket.OPEN || !id) return;
  const idBytes = encoder.encode(id);
  const data = encoder.encode(text);
  const out = new Uint8Array(1 + idBytes.length + data.length);
  out[0] = idBytes.length;
  out.set(idBytes, 1);
  out.set(data, 1 + idBytes.length);
  ws.send(out);
}

function renderTabs() {
  tabsEl.replaceChildren();
  for (const tab of tabs) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `tab${tab.id === activeId ? " active" : ""}`;
    btn.textContent = tab.icon || "💻";
    btn.title = tooltip(tab);
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", tab.id === activeId ? "true" : "false");
    btn.dataset.id = tab.id;
    btn.draggable = true;
    btn.addEventListener("click", () => selectTab(tab.id));
    btn.addEventListener("dblclick", () => {
      customIcon.focus();
      split.classList.remove("notes-hidden");
    });
    btn.addEventListener("dragstart", (event) => {
      event.dataTransfer?.setData("text/plain", tab.id);
    });
    btn.addEventListener("dragover", (event) => event.preventDefault());
    btn.addEventListener("drop", (event) => {
      event.preventDefault();
      const from = event.dataTransfer?.getData("text/plain");
      if (from) moveTab(from, tab.id);
    });
    tabsEl.append(btn);
  }
}

function updateTooltips() {
  for (const btn of tabsEl.querySelectorAll(".tab")) {
    const tab = tabById(btn.dataset.id);
    if (!tab) continue;
    btn.textContent = tab.icon || "💻";
    btn.title = tooltip(tab);
    btn.classList.toggle("active", tab.id === activeId);
    btn.setAttribute("aria-selected", tab.id === activeId ? "true" : "false");
  }
}

function markIcons(emoji) {
  for (const btn of iconGrid.querySelectorAll(".icon-btn")) {
    btn.classList.toggle("selected", btn.dataset.emoji === emoji);
  }
}

function buildIcons() {
  iconGrid.replaceChildren();
  for (const item of icons) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "icon-btn";
    btn.textContent = item.emoji;
    btn.title = item.label;
    btn.setAttribute("aria-label", item.label);
    btn.dataset.emoji = item.emoji;
    btn.addEventListener("click", () => setIcon(item.emoji));
    iconGrid.append(btn);
  }
  const tab = tabById(activeId);
  if (tab) markIcons(tab.icon);
}

function syncNotesPane() {
  const tab = tabById(activeId);
  if (!tab) return;
  if (document.activeElement !== notesEl) notesEl.value = tab.notes || "";
  if (document.activeElement !== customIcon) {
    const known = icons.some((item) => item.emoji === tab.icon);
    customIcon.value = known ? "" : tab.icon;
  }
  markIcons(tab.icon);
}

function selectTab(id) {
  if (!id || !tabById(id)) return;
  activeId = id;
  updateTooltips();
  syncNotesPane();
  term.reset();
  send({ t: "select", id });
  scheduleFit();
  term.focus();
}

function setIcon(emoji) {
  const tab = tabById(activeId);
  if (!tab || !emoji) return;
  tab.icon = emoji;
  updateTooltips();
  markIcons(emoji);
  send({ t: "icon", id: tab.id, icon: emoji });
}

function moveTab(fromId, toId) {
  if (fromId === toId) return;
  const ids = tabs.map((tab) => tab.id);
  const from = ids.indexOf(fromId);
  const to = ids.indexOf(toId);
  if (from < 0 || to < 0) return;
  ids.splice(from, 1);
  ids.splice(to, 0, fromId);
  const byId = new Map(tabs.map((tab) => [tab.id, tab]));
  tabs = ids.map((id) => byId.get(id)).filter(Boolean);
  renderTabs();
  send({ t: "reorder", ids });
}

function applyTabs(next, closedId) {
  const previousActive = activeId;
  tabs = next;
  if (closedId && previousActive === closedId) activeId = tabs[0]?.id ?? null;
  if (!tabById(activeId)) activeId = tabs[0]?.id ?? null;
  renderTabs();
  syncNotesPane();
}

function doFit() {
  if (split.classList.contains("notes-hidden")) {
    termWrap.style.flex = "1 1 auto";
  }
  try {
    fit.fit();
  } catch {
    // The fit addon needs a laid-out cell size. A later resize retries.
  }
  if (ws && ws.readyState === WebSocket.OPEN && activeId && term.cols >= 2 && term.rows >= 1) {
    send({ t: "resize", id: activeId, cols: term.cols, rows: term.rows });
  }
}

let fitTimer = 0;
function scheduleFit() {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(doFit, 40);
}

function layoutNotes() {
  split.style.setProperty("--notes-size", `${Math.round(notesRatio * 100)}%`);
}

function narrow() {
  return window.matchMedia("(max-width: 800px)").matches;
}

sash.addEventListener("pointerdown", (event) => {
  sash.setPointerCapture(event.pointerId);
  const move = (ev) => {
    const rect = split.getBoundingClientRect();
    if (narrow()) {
      notesRatio = (rect.bottom - ev.clientY) / rect.height;
    } else {
      notesRatio = (rect.right - ev.clientX) / rect.width;
    }
    notesRatio = Math.min(0.7, Math.max(0.18, notesRatio));
    layoutNotes();
    scheduleFit();
  };
  const up = () => {
    sash.removeEventListener("pointermove", move);
    sash.removeEventListener("pointerup", up);
  };
  sash.addEventListener("pointermove", move);
  sash.addEventListener("pointerup", up);
});

new ResizeObserver(() => scheduleFit()).observe(termWrap);
window.addEventListener("resize", scheduleFit);
if (window.visualViewport) window.visualViewport.addEventListener("resize", scheduleFit);

term.onData((data) => {
  if (activeId) sendInput(activeId, data);
});

async function copySelection() {
  const text = term.getSelection();
  if (!text) {
    setStatus("Nothing selected");
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    setStatus("Copied");
  } catch {
    copyText.value = text;
    copyDialog.showModal();
    copyText.focus();
    copyText.select();
  }
}

async function paste() {
  try {
    const text = await navigator.clipboard.readText();
    if (text && activeId) {
      sendInput(activeId, text);
      term.focus();
      return;
    }
  } catch {
    // Clipboard reads need a secure context. Fall through to the dialog.
  }
  pasteText.value = "";
  pasteDialog.showModal();
  pasteText.focus();
}

function hideMenu() {
  menu.hidden = true;
}

term.attachCustomKeyEventHandler((event) => {
  if (event.type === "keydown" && event.ctrlKey && event.shiftKey) {
    const key = event.key.toLowerCase();
    if (key === "c" || key === "v") return false;
  }
  return true;
});

termWrap.addEventListener("contextmenu", (event) => {
  event.preventDefault();
  menu.hidden = false;
  menu.style.left = `${Math.min(event.clientX, window.innerWidth - 180)}px`;
  menu.style.top = `${Math.min(event.clientY, window.innerHeight - 140)}px`;
});

menu.addEventListener("click", (event) => {
  const act = event.target?.dataset?.act;
  hideMenu();
  if (act === "copy") void copySelection();
  if (act === "paste") void paste();
  if (act === "restart") send({ t: "restart", id: activeId });
});

document.addEventListener("pointerdown", (event) => {
  if (!menu.hidden && !menu.contains(event.target)) hideMenu();
});

function onKey(event) {
  const key = event.key.toLowerCase();
  const altShift = event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey;
  const ctrlShift = event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey;
  if ((altShift || ctrlShift) && key === "t") {
    event.preventDefault();
    event.stopPropagation();
    send({ t: "new" });
    return;
  }
  if ((altShift || ctrlShift) && key === "w") {
    event.preventDefault();
    event.stopPropagation();
    closeTab();
    return;
  }
  if (altShift && key === "r") {
    event.preventDefault();
    event.stopPropagation();
    send({ t: "restart", id: activeId });
    return;
  }
  if (altShift && key === "i") {
    event.preventDefault();
    event.stopPropagation();
    split.classList.remove("notes-hidden");
    customIcon.focus();
    return;
  }
  if ((altShift || ctrlShift) && key === "s") {
    event.preventDefault();
    event.stopPropagation();
    send({ t: "save" });
    return;
  }
  if (ctrlShift && key === "c") {
    event.preventDefault();
    event.stopPropagation();
    void copySelection();
    return;
  }
  if (ctrlShift && key === "v") {
    event.preventDefault();
    event.stopPropagation();
    void paste();
    return;
  }
  const next = (event.altKey && event.key === "PageDown") || (event.ctrlKey && event.key === "PageDown") || (event.ctrlKey && event.altKey && event.key === "ArrowRight");
  const prev = (event.altKey && event.key === "PageUp") || (event.ctrlKey && event.key === "PageUp") || (event.ctrlKey && event.altKey && event.key === "ArrowLeft");
  if (next || prev) {
    event.preventDefault();
    event.stopPropagation();
    cycle(next ? 1 : -1);
  }
}

window.addEventListener("keydown", onKey, true);

function cycle(delta) {
  if (tabs.length === 0) return;
  const index = Math.max(0, tabs.findIndex((tab) => tab.id === activeId));
  const next = tabs[(index + delta + tabs.length) % tabs.length];
  if (next) selectTab(next.id);
}

function closeTab() {
  if (tabs.length <= 1) {
    const leave = window.confirm(
      "This is the last tab. Log out of this browser?\n\nThe shell keeps running on the server.",
    );
    if (leave) void logout();
    return;
  }
  send({ t: "close", id: activeId });
}

async function logout() {
  await fetch("/logout", { method: "POST" });
  location.assign("/login");
}

function handleTextMessage(msg) {
  if (msg.t === "hello") {
    icons = Array.isArray(msg.icons) ? msg.icons : [];
    buildIcons();
    applyTabs(msg.tabs || []);
    const id = tabById(activeId) ? activeId : msg.active;
    if (id) selectTab(id);
    setStatus("Connected");
    return;
  }
  if (msg.t === "tabs") {
    applyTabs(msg.tabs || [], msg.closed);
    return;
  }
  if (msg.t === "meta") {
    const tab = tabById(msg.id);
    if (!tab) return;
    tab.icon = msg.icon;
    tab.notes = msg.notes;
    updateTooltips();
    if (msg.id === activeId) syncNotesPane();
    return;
  }
  if (msg.t === "replay-begin") {
    activeId = msg.id;
    updateTooltips();
    syncNotesPane();
    term.reset();
    return;
  }
  if (msg.t === "replay-end" && msg.id === activeId) {
    scheduleFit();
    return;
  }
  if (msg.t === "reset" && msg.id === activeId) {
    term.reset();
    return;
  }
  if (msg.t === "saved") {
    setStatus("Notes saved");
    return;
  }
  if (msg.t === "error") {
    setStatus(msg.message || "Error");
  }
}

function handleBinary(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 2) return;
  const idLen = bytes[0];
  if (bytes.length < 1 + idLen) return;
  const id = decoder.decode(bytes.subarray(1, 1 + idLen));
  if (id !== activeId) return;
  term.write(bytes.subarray(1 + idLen));
}

function connect() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${proto}//${location.host}/ws`);
  socket.binaryType = "arraybuffer";
  ws = socket;
  let opened = false;
  socket.addEventListener("open", () => {
    opened = true;
    retryMs = 500;
    setStatus("Connected");
  });
  socket.addEventListener("message", (event) => {
    if (typeof event.data === "string") {
      try {
        handleTextMessage(JSON.parse(event.data));
      } catch {
        setStatus("Ignored a bad message");
      }
      return;
    }
    if (event.data instanceof ArrayBuffer) handleBinary(event.data);
  });
  socket.addEventListener("close", () => {
    if (ws !== socket) return;
    if (!opened) {
      fetch("/api/me").then((res) => {
        if (res.status === 401) location.assign("/login");
        else scheduleReconnect();
      }).catch(() => scheduleReconnect());
      return;
    }
    setStatus("Reconnecting…");
    scheduleReconnect();
  });
}

function scheduleReconnect() {
  const wait = retryMs;
  retryMs = Math.min(8000, retryMs * 2);
  setTimeout(connect, wait);
}

notesEl.addEventListener("input", () => {
  const tab = tabById(activeId);
  if (!tab) return;
  tab.notes = notesEl.value;
  updateTooltips();
  clearTimeout(notesTimer);
  notesTimer = setTimeout(() => {
    send({ t: "notes", id: tab.id, notes: notesEl.value });
  }, 300);
});

customIcon.addEventListener("change", () => {
  const value = customIcon.value.trim();
  if (value) setIcon(value);
});

document.querySelector("#btn-new").addEventListener("click", () => send({ t: "new" }));
document.querySelector("#btn-notes").addEventListener("click", () => {
  split.classList.toggle("notes-hidden");
  scheduleFit();
});
document.querySelector("#btn-copy").addEventListener("click", () => void copySelection());
document.querySelector("#btn-paste").addEventListener("click", () => void paste());
document.querySelector("#btn-restart").addEventListener("click", () => send({ t: "restart", id: activeId }));
document.querySelector("#btn-close").addEventListener("click", closeTab);
document.querySelector("#btn-save").addEventListener("click", () => send({ t: "save" }));
document.querySelector("#btn-logout").addEventListener("click", () => void logout());
document.querySelector("#btn-password").addEventListener("click", () => {
  document.querySelector("#pw-error").textContent = "";
  passwordDialog.showModal();
});
document.querySelector("#btn-help").addEventListener("click", () => helpDialog.showModal());
document.querySelector("#pw-cancel").addEventListener("click", () => passwordDialog.close());
document.querySelector("#help-close").addEventListener("click", () => helpDialog.close());
document.querySelector("#paste-cancel").addEventListener("click", () => pasteDialog.close());
document.querySelector("#copy-close").addEventListener("click", () => copyDialog.close());

document.querySelector("#paste-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (pasteText.value && activeId) sendInput(activeId, pasteText.value);
  pasteDialog.close();
  term.focus();
});

document.querySelector("#password-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const current = document.querySelector("#pw-current").value;
  const next = document.querySelector("#pw-next").value;
  const confirm = document.querySelector("#pw-confirm").value;
  const error = document.querySelector("#pw-error");
  if (next !== confirm) {
    error.textContent = "New passwords do not match.";
    return;
  }
  const res = await fetch("/api/password", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ current, next }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    error.textContent = data.error || "Could not change password.";
    return;
  }
  passwordDialog.close();
  setStatus("Password updated");
});

window.addEventListener("error", (event) => {
  setStatus(`Error: ${event.message}`);
});

if (narrow()) split.classList.add("notes-hidden");
layoutNotes();
scheduleFit();
connect();
