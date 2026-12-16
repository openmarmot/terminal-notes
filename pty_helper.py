#!/usr/bin/env python3
"""PTY bridge for terminal-notes.

Node has no stdlib PTY and node-pty is a native npm module, so the server
talks to this helper instead. It is Python 3 stdlib only (the same interpreter
the old GTK app already required). One helper process owns one real PTY.

Framing on stdin and stdout (both binary, unbuffered):

    uint8  type
    uint32 length   big-endian
    bytes  payload

Node -> helper:
    1 data      write payload to the PTY master
    2 resize    payload is uint16be cols, uint16be rows; ioctl TIOCSWINSZ
                and SIGWINCH the shell's process group
    3 restart   kill the shell process group and spawn a new shell
    4 quit      kill the shell process group and exit

Helper -> node:
    1 data      bytes read from the PTY
    5 exited    int32be wait status, then a new shell is started
    6 info      utf-8 note, "restarted" after an explicit restart

stdin closing means the parent is gone: the shell process group is killed.
"""

from __future__ import annotations

import errno
import fcntl
import os
import select
import signal
import struct
import sys
import termios
import time

TYPE_DATA = 1
TYPE_RESIZE = 2
TYPE_RESTART = 3
TYPE_QUIT = 4
TYPE_EXITED = 5
TYPE_INFO = 6

MAX_FRAME = 1024 * 1024
MAX_QUEUE = 1024 * 1024

child_pid = 0
master_fd = -1
stdin_buf = bytearray()
stdout_buf = bytearray()
pty_write_buf = bytearray()
last_spawn = 0.0
running = True


def set_nonblock(fd: int) -> None:
    flags = fcntl.fcntl(fd, fcntl.F_GETFL)
    fcntl.fcntl(fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)


def queue_stdout(payload: bytes) -> None:
    stdout_buf.extend(payload)


def send_msg(typ: int, payload: bytes = b"") -> None:
    queue_stdout(bytes((typ,)) + struct.pack(">I", len(payload)) + payload)


def shell_argv() -> list[str]:
    shell = os.environ.get("SHELL") or "/bin/bash"
    if not os.path.isfile(shell) or not os.access(shell, os.X_OK):
        shell = "/bin/bash"
    base = os.path.basename(shell)
    if base in ("bash", "zsh", "sh", "dash"):
        return [shell, "-i"]
    return [shell]


def kill_child() -> None:
    """Kill the shell session. The child is a session leader (forkpty)."""
    global child_pid, master_fd
    pid = child_pid
    fd = master_fd
    child_pid = 0
    master_fd = -1
    if pid > 0:
        for sig in (signal.SIGHUP, signal.SIGTERM):
            try:
                os.killpg(pid, sig)
            except OSError:
                pass
        deadline = time.monotonic() + 0.3
        reaped = False
        while time.monotonic() < deadline:
            try:
                wpid, _status = os.waitpid(pid, os.WNOHANG)
            except OSError:
                reaped = True
                break
            if wpid == pid:
                reaped = True
                break
            time.sleep(0.02)
        if not reaped:
            try:
                os.killpg(pid, signal.SIGKILL)
            except OSError:
                pass
            try:
                os.waitpid(pid, 0)
            except OSError:
                pass
    if fd >= 0:
        try:
            os.close(fd)
        except OSError:
            pass


def resize(cols: int, rows: int) -> None:
    if master_fd < 0:
        return
    cols = max(1, min(1000, int(cols)))
    rows = max(1, min(1000, int(rows)))
    packed = struct.pack("HHHH", rows, cols, 0, 0)
    try:
        fcntl.ioctl(master_fd, termios.TIOCSWINSZ, packed)
    except OSError:
        return
    if child_pid > 0:
        try:
            os.killpg(child_pid, signal.SIGWINCH)
        except OSError:
            pass


def spawn_shell() -> None:
    global child_pid, master_fd, last_spawn
    now = time.monotonic()
    if now - last_spawn < 0.05:
        time.sleep(0.15)
    last_spawn = time.monotonic()
    argv = shell_argv()
    shell = argv[0]
    pid, fd = os.forkpty()
    if pid == 0:
        try:
            os.environ["TERM"] = "xterm-256color"
            os.environ["COLORTERM"] = "truecolor"
            home = os.path.expanduser("~")
            try:
                os.chdir(home)
            except OSError:
                pass
            os.execv(shell, argv)
        finally:
            os._exit(127)
    child_pid = pid
    master_fd = fd
    set_nonblock(fd)
    resize(80, 24)


def note_exit(status: int) -> None:
    send_msg(TYPE_EXITED, struct.pack(">i", int(status)))
    notice = "\r\n\x1b[33m[shell exited — starting a new shell…]\x1b[0m\r\n".encode()
    send_msg(TYPE_DATA, notice)
    spawn_shell()


def reap_if_exited() -> None:
    global child_pid
    if child_pid <= 0:
        return
    try:
        wpid, status = os.waitpid(child_pid, os.WNOHANG)
    except OSError:
        return
    if wpid == 0:
        return
    # The master fd often returns EIO once the slave is gone. Drop it.
    fd = master_fd
    child_pid = 0
    if fd >= 0:
        try:
            os.close(fd)
        except OSError:
            pass
    globals()["master_fd"] = -1
    note_exit(status)


def handle_message(typ: int, payload: bytes) -> None:
    global running
    if typ == TYPE_DATA:
        pty_write_buf.extend(payload)
    elif typ == TYPE_RESIZE and len(payload) == 4:
        cols, rows = struct.unpack(">HH", payload)
        resize(cols, rows)
    elif typ == TYPE_RESTART:
        kill_child()
        send_msg(TYPE_INFO, b"restarted")
        spawn_shell()
    elif typ == TYPE_QUIT:
        kill_child()
        running = False
    else:
        send_msg(TYPE_INFO, f"ignored type {typ}".encode())


def parse_stdin() -> None:
    while len(stdin_buf) >= 5:
        typ = stdin_buf[0]
        length = struct.unpack(">I", stdin_buf[1:5])[0]
        if length > MAX_FRAME:
            os._exit(1)
        if len(stdin_buf) < 5 + length:
            return
        payload = bytes(stdin_buf[5 : 5 + length])
        del stdin_buf[: 5 + length]
        handle_message(typ, payload)


def flush_stdout(writable: bool) -> None:
    if not writable or not stdout_buf:
        return
    try:
        n = os.write(1, stdout_buf)
    except BlockingIOError:
        return
    except OSError:
        raise
    if n > 0:
        del stdout_buf[:n]


def flush_pty() -> None:
    if master_fd < 0 or not pty_write_buf:
        return
    try:
        n = os.write(master_fd, pty_write_buf)
    except BlockingIOError:
        return
    except OSError as exc:
        if exc.errno in (errno.EIO, errno.EBADF):
            return
        raise
    if n > 0:
        del pty_write_buf[:n]


def read_pty() -> None:
    if master_fd < 0:
        return
    try:
        data = os.read(master_fd, 65536)
    except BlockingIOError:
        return
    except OSError as exc:
        if exc.errno in (errno.EIO, errno.EBADF):
            reap_if_exited()
            return
        raise
    if data:
        send_msg(TYPE_DATA, data)
    else:
        reap_if_exited()


def on_signal(_signum: int, _frame: object) -> None:
    kill_child()
    os._exit(0)


def main() -> int:
    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    set_nonblock(0)
    set_nonblock(1)
    try:
        spawn_shell()
    except OSError as exc:
        sys.stderr.write(f"pty spawn failed: {exc}\n")
        return 1

    global running
    while running:
        readable = [0]
        writable = []
        if master_fd >= 0 and len(stdout_buf) < MAX_QUEUE:
            readable.append(master_fd)
        if stdout_buf:
            writable.append(1)
        if master_fd >= 0 and pty_write_buf:
            writable.append(master_fd)
        try:
            ready_r, ready_w, _ = select.select(readable, writable, [], 0.2)
        except InterruptedError:
            continue
        try:
            if 1 in ready_w:
                flush_stdout(True)
            if master_fd >= 0 and master_fd in ready_w:
                flush_pty()
            if master_fd >= 0 and master_fd in ready_r:
                read_pty()
            if 0 in ready_r and len(pty_write_buf) < MAX_QUEUE:
                try:
                    incoming = os.read(0, 65536)
                except BlockingIOError:
                    incoming = None
                except OSError:
                    incoming = b""
                if incoming == b"":
                    kill_child()
                    return 0
                if incoming:
                    stdin_buf.extend(incoming)
                    parse_stdin()
            else:
                reap_if_exited()
        except OSError as exc:
            sys.stderr.write(f"pty helper: {exc}\n")
            kill_child()
            return 1
    # Best-effort flush of the quit path's last frames.
    try:
        flush_stdout(True)
    except OSError:
        pass
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    finally:
        kill_child()
