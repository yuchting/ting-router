#!/usr/bin/env python3
"""Unix-domain-socket launcher for the official Headroom proxy app.

Serves `headroom.proxy.server.create_app_from_env()` strictly on a private UDS
socket (no TCP listener, no TCP fallback). Marks incoming UDS peers as loopback
so Headroom's local-only endpoints (including `/v1/retrieve/{hash}`) operate
without a TCP port.
"""

from __future__ import annotations

import argparse
import ctypes
import os
import signal
import stat
import sys
import threading
import time
from pathlib import Path
from typing import Any


class _LoopbackUdsWrapper:
    """ASGI wrapper that presents UDS connections as loopback peers."""

    def __init__(self, app: Any) -> None:
        self._app = app

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope.get("type") in ("http", "websocket"):
            wrapped = dict(scope)
            wrapped["client"] = ("127.0.0.1", 0)
            await self._app(wrapped, receive, send)
            return
        await self._app(scope, receive, send)


def _install_parent_death_signal(initial_ppid: int) -> None:
    """Ask Linux to SIGTERM this process if its parent exits unexpectedly."""
    if sys.platform != "linux":
        return
    try:
        libc = ctypes.CDLL("libc.so.6", use_errno=True)
        pr_set_pdeathsig = 1
        libc.prctl(pr_set_pdeathsig, signal.SIGTERM, 0, 0, 0)
    except OSError:
        return
    # Close the race where the parent exited before prctl ran.
    if os.getppid() != initial_ppid:
        os._exit(0)


def _start_stdin_watcher() -> None:
    """Exit cleanly when the parent process closes the stdin pipe."""

    def _watch() -> None:
        try:
            while True:
                chunk = sys.stdin.buffer.read(1)
                if not chunk:
                    break
        except Exception:
            pass
        try:
            os.kill(os.getpid(), signal.SIGTERM)
        except OSError:
            os._exit(0)
        time.sleep(3.0)
        os._exit(0)

    thread = threading.Thread(target=_watch, name="ting-stdin-watch", daemon=True)
    thread.start()


def _validate_socket_path(raw_path: str) -> Path:
    uds_path = Path(raw_path)
    if not uds_path.is_absolute():
        raise SystemExit("ERROR: --uds path must be absolute.")
    parent = uds_path.parent
    try:
        st = parent.stat()
    except OSError as exc:
        raise SystemExit(f"ERROR: socket directory is unavailable: {exc}") from exc
    if not stat.S_ISDIR(st.st_mode):
        raise SystemExit("ERROR: socket parent is not a directory.")
    if (st.st_mode & 0o077) != 0:
        raise SystemExit("ERROR: socket directory must have mode 0700 (no group/other access).")
    if uds_path.exists():
        raise SystemExit("ERROR: socket path already exists.")
    return uds_path


def _record_socket_inode(uds_path: Path, holder: dict[str, tuple[int, int] | None]) -> None:
    """Capture (st_dev, st_ino) once uvicorn creates the socket file."""

    def _poll() -> None:
        for _ in range(200):
            try:
                st = os.lstat(uds_path)
                if stat.S_ISSOCK(st.st_mode):
                    holder["id"] = (st.st_dev, st.st_ino)
                    return
            except OSError:
                pass
            time.sleep(0.05)

    thread = threading.Thread(target=_poll, name="ting-sock-ino", daemon=True)
    thread.start()


def _cleanup_socket(uds_path: Path, expected: tuple[int, int] | None) -> None:
    if expected is None:
        return
    try:
        st = os.lstat(uds_path)
        if stat.S_ISSOCK(st.st_mode) and (st.st_dev, st.st_ino) == expected:
            os.unlink(uds_path)
    except OSError:
        pass


def main() -> int:
    parser = argparse.ArgumentParser(description="ting-router Headroom UDS launcher")
    parser.add_argument("--uds", required=True, help="Absolute Unix domain socket path inside a 0700 directory.")
    parser.add_argument("--watch-stdin", action="store_true", help="Terminate when stdin reaches EOF.")
    args = parser.parse_args()

    initial_ppid = os.getppid()
    _install_parent_death_signal(initial_ppid)
    if args.watch_stdin:
        _start_stdin_watcher()

    uds_path = _validate_socket_path(args.uds)

    import uvicorn
    from headroom.proxy.server import create_app_from_env

    app = create_app_from_env()
    wrapped = _LoopbackUdsWrapper(app)

    holder: dict[str, tuple[int, int] | None] = {"id": None}
    _record_socket_inode(uds_path, holder)
    try:
        config = uvicorn.Config(
            wrapped,
            uds=str(uds_path),
            log_level="warning",
            access_log=False,
        )
        server = uvicorn.Server(config)
        server.run()
    finally:
        _cleanup_socket(uds_path, holder["id"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
