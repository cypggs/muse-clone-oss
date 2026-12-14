#!/usr/bin/env python3
"""hatch-execd — Muse Clone sandbox execution daemon.

Minimal, zero-third-party-dependency asyncio Unix Domain Socket (UDS) daemon.
It is the ONLY capability entrypoint of the sandbox container:

  * Listens exclusively on /run/hatch/execd/execd.sock (mode 0660) — zero
    TCP/UDP listening sockets inside the container.
  * Speaks NDJSON RPC (one JSON request line -> one JSON response line) as
    defined in shared/CONTRACTS.md Part F.
  * Executes shell commands with a fully sanitized environment (no control
    plane secrets can ever leak in), in an isolated process group, with a
    hard timeout and 64 KiB output truncation.
  * read_file / write_file / list_dir are path-confined to /home/hatch and
    /tmp/sessions (defense against directory traversal).
  * status reports proof-artifact readiness and a zero-listen-ports audit of
    /proc/net/{tcp,tcp6,udp,udp6}.
  * reset_volatile wipes /tmp/sessions/*, bumps handoff-epoch and refreshes
    the execution-ready marker while preserving /home/hatch untouched.

All paths are env-tunable (HATCH_EXECD_SOCK, HATCH_RESUME_DIR, HATCH_HOME_DIR,
HATCH_VOLATILE_DIR, HATCH_CDC_DIR) for host-side unit testing; in the
container the docker-compose environment pins them to the real mount layout.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import re
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone

# ---------------------------------------------------------------------------
# Configuration (env-tunable for tests)
# ---------------------------------------------------------------------------

SOCK_PATH = os.environ.get("HATCH_EXECD_SOCK", "/run/hatch/execd/execd.sock")
RESUME_DIR = os.environ.get("HATCH_RESUME_DIR", "/run/hatch/resume")
HOME_DIR = os.environ.get("HATCH_HOME_DIR", "/home/hatch")
VOLATILE_DIR = os.environ.get("HATCH_VOLATILE_DIR", "/tmp/sessions")
CDC_DIR = os.environ.get("HATCH_CDC_DIR", os.path.join(HOME_DIR, ".hatch-db-change-signals"))
WORKSPACE_DIR = os.path.join(HOME_DIR, "workspace")

EXEC_TIMEOUT_DEFAULT_SEC = 30
EXEC_TIMEOUT_MAX_SEC = 120
OUTPUT_LIMIT_BYTES = 65_536
READ_FILE_MAX_BYTES = 262_144

READY_MARKER = os.path.join(RESUME_DIR, "execution-ready.marker")
HANDOFF_EPOCH_FILE = os.path.join(RESUME_DIR, "handoff-epoch")
HOTSET_MANIFEST = os.path.join(RESUME_DIR, "hotset.manifest")

SESSION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")

STARTED_AT = time.monotonic()
BOOTED_AT = datetime.now(timezone.utc)

REQ_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _is_within(path: str, allowed_roots: tuple[str, ...]) -> bool:
    """True iff realpath of `path` is inside one of `allowed_roots`."""
    real = os.path.realpath(path)
    for root in allowed_roots:
        root_real = os.path.realpath(root)
        if real == root_real or real.startswith(root_real.rstrip("/") + "/"):
            return True
    return False


def _safe_rel(path: str) -> str:
    return path if _is_within(path, (HOME_DIR, VOLATILE_DIR)) else ""


def _err(code: str, message: str) -> dict:
    return {"ok": False, "error": {"code": code, "message": message}}


# ---------------------------------------------------------------------------
# /proc listening-socket audit (zero inbound capability proof)
# ---------------------------------------------------------------------------

_TCP_LISTEN_STATE = "0A"  # TCP_LISTEN
# Docker user-defined bridge networks inject an embedded DNS resolver bound on
# 127.0.0.11 (owned by uid 0) inside the container's netns. Exclude ONLY that
# daemon-injected loopback DNS address (uid 0) while counting all container sockets.
_DOCKER_EMBEDDED_DNS_HEX = f"{struct.unpack('=I', socket.inet_aton('127.0.0.11'))[0]:08X}"


def _count_listening_sockets(proc_net_dir: "str | None" = None) -> int:
    base = proc_net_dir or os.environ.get("HATCH_PROC_NET_DIR", "/proc/net")
    count = 0
    for table, is_tcp in ((os.path.join(base, "tcp"), True),
                          (os.path.join(base, "tcp6"), True),
                          (os.path.join(base, "udp"), False),
                          (os.path.join(base, "udp6"), False)):
        try:
            with open(table, "r", encoding="ascii") as fh:
                lines = fh.readlines()[1:]  # skip header
        except OSError:
            continue
        for line in lines:
            parts = line.split()
            if len(parts) < 4:
                continue
            local = parts[1].upper()
            st = parts[3]
            uid = parts[7] if len(parts) >= 8 else ""
            if local == "00000000:0000" or local == "0:0":
                continue  # closed/unbound placeholder
            if local.startswith(_DOCKER_EMBEDDED_DNS_HEX + ":") and uid == "0":
                continue  # Docker bridge embedded DNS resolver (host-managed)
            if is_tcp:
                if st.upper() == _TCP_LISTEN_STATE:
                    count += 1
            else:
                # UDP has no LISTEN state; any bound socket shows up here.
                # (hatch-execd binds none.)
                count += 1
    return count


def _self_rss_kb() -> int:
    try:
        with open("/proc/self/status", "r", encoding="ascii") as fh:
            for line in fh:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1])
    except OSError:
        pass
    return 0


def _home_disk_used_bytes() -> int:
    total = 0
    for root, _dirs, files in os.walk(HOME_DIR):
        for name in files:
            try:
                total += os.path.getsize(os.path.join(root, name))
            except OSError:
                continue
    return total


def _latest_cdc_signals(limit: int = 20) -> list:
    try:
        names = sorted(os.listdir(CDC_DIR))
    except OSError:
        return []
    return names[-limit:]


def _read_artifacts() -> list:
    try:
        return sorted(os.listdir(RESUME_DIR))
    except OSError:
        return []


def _read_handoff_epoch() -> int:
    try:
        with open(HANDOFF_EPOCH_FILE, "r", encoding="ascii") as fh:
            return int(fh.read().strip() or "0")
    except (OSError, ValueError):
        return 0


def _read_ready_timestamp() -> "str | None":
    try:
        with open(READY_MARKER, "r", encoding="utf-8") as fh:
            return fh.read().strip() or None
    except OSError:
        return None


# ---------------------------------------------------------------------------
# RPC method implementations
# ---------------------------------------------------------------------------

def _sanitized_env(session_id: str) -> dict:
    """Completely sanitized environment — never inherit control plane secrets."""
    return {
        "HOME": HOME_DIR,
        "USER": "hatch",
        "PATH": "/opt/hatch/bin:/usr/local/bin:/usr/bin:/bin",
        "SESSION_SCRATCH": os.path.join(VOLATILE_DIR, session_id),
        "LANG": "C.UTF-8",
    }


async def _read_limited(stream: "asyncio.StreamReader", limit: int) -> tuple:
    chunks: list[bytes] = []
    total = 0
    truncated = False
    while True:
        chunk = await stream.read(65536)
        if not chunk:
            break
        total += len(chunk)
        if total > limit:
            chunks.append(chunk[: limit - (total - len(chunk))])
            truncated = True
            # drain the rest so the pipe does not wedge the child
            while await stream.read(65536):
                pass
            break
        chunks.append(chunk)
    data = b"".join(chunks)
    text = data.decode("utf-8", errors="replace")
    return text, truncated


async def _method_exec(params: dict) -> dict:
    session_id = str(params.get("sessionId", ""))
    command = params.get("command")
    if not command or not isinstance(command, str):
        return _err("INVALID_PARAMS", "command is required")
    if not SESSION_ID_RE.match(session_id) or ".." in session_id:
        return _err("INVALID_PARAMS", "invalid sessionId")

    timeout_raw = params.get("timeoutSec", EXEC_TIMEOUT_DEFAULT_SEC)
    try:
        timeout = max(1, min(int(timeout_raw), EXEC_TIMEOUT_MAX_SEC))
    except (TypeError, ValueError):
        return _err("INVALID_PARAMS", "invalid timeoutSec")

    scratch = os.path.join(VOLATILE_DIR, session_id)
    os.makedirs(scratch, mode=0o700, exist_ok=True)

    cwd = params.get("cwd") or WORKSPACE_DIR
    cwd = _alias_canonical_roots(str(cwd))
    if not _is_within(cwd, (HOME_DIR, VOLATILE_DIR)):
        return _err("PATH_FORBIDDEN", f"cwd outside allowed roots: {cwd}")
    os.makedirs(cwd, mode=0o755, exist_ok=True)

    started = time.monotonic()
    try:
        proc = await asyncio.create_subprocess_exec(
            "bash", "-lc", command,
            cwd=cwd,
            env=_sanitized_env(session_id),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            stdin=subprocess.DEVNULL,
            start_new_session=True,  # own process group
        )
    except OSError as exc:
        return _err("EXEC_ERROR", f"failed to spawn: {exc}")

    timed_out = False
    try:
        out_task = asyncio.ensure_future(_read_limited(proc.stdout, OUTPUT_LIMIT_BYTES))
        err_task = asyncio.ensure_future(_read_limited(proc.stderr, OUTPUT_LIMIT_BYTES))
        try:
            await asyncio.wait_for(proc.wait(), timeout=timeout)
        except asyncio.TimeoutError:
            timed_out = True
            # kill the ENTIRE process group (start_new_session => pgid == pid)
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
            try:
                await asyncio.wait_for(proc.wait(), timeout=5)
            except asyncio.TimeoutError:
                proc.kill()
                await proc.wait()
        stdout, out_trunc = await out_task
        stderr, err_trunc = await err_task
    except Exception as exc:  # pragma: no cover - defensive
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError, OSError):
            pass
        return _err("EXEC_ERROR", f"execution failure: {exc}")

    duration_ms = int((time.monotonic() - started) * 1000)
    return {
        "exitCode": proc.returncode if proc.returncode is not None else -1,
        "stdout": stdout,
        "stderr": stderr,
        "timedOut": timed_out,
        "truncated": bool(out_trunc or err_trunc),
        "durationMs": duration_ms,
        "cwd": cwd,
    }


def _alias_canonical_roots(raw: str) -> str:
    """Map canonical in-container paths onto the configured roots.

    Inside the container HATCH_HOME_DIR == /home/hatch and
    HATCH_VOLATILE_DIR == /tmp/sessions, so this is a no-op. When the
    daemon runs off-container (host-side tests) the canonical paths are
    transparently redirected to the configured roots before validation.
    """
    home_real = os.path.realpath(HOME_DIR)
    if home_real != "/home/hatch":
        if raw == "/home/hatch":
            return home_real
        if raw.startswith("/home/hatch/"):
            return os.path.join(home_real, raw[len("/home/hatch/"):])
    vol_real = os.path.realpath(VOLATILE_DIR)
    if vol_real != "/tmp/sessions":
        if raw == "/tmp/sessions":
            return vol_real
        if raw.startswith("/tmp/sessions/"):
            return os.path.join(vol_real, raw[len("/tmp/sessions/"):])
    return raw


def _resolve_allowed_path(raw_path: str) -> "tuple | None":
    """Resolve a user-supplied path against the allowed roots.

    Returns (abs_path, None) on success or (None, error_dict).
    """
    if not raw_path or not isinstance(raw_path, str):
        return None, _err("INVALID_PARAMS", "path is required")
    if "\x00" in raw_path:
        return None, _err("INVALID_PARAMS", "invalid path")
    raw_path = _alias_canonical_roots(raw_path)
    expanded = os.path.expanduser(raw_path) if raw_path.startswith("~") else raw_path
    if not os.path.isabs(expanded):
        expanded = os.path.join(WORKSPACE_DIR, expanded)
    if not _is_within(expanded, (HOME_DIR, VOLATILE_DIR)):
        return None, _err("PATH_FORBIDDEN", f"path outside /home/hatch and /tmp/sessions: {raw_path}")
    return os.path.abspath(expanded), None


async def _method_read_file(params: dict) -> dict:
    path, error = _resolve_allowed_path(str(params.get("path", "")))
    if error:
        return error
    max_bytes = params.get("maxBytes", READ_FILE_MAX_BYTES)
    try:
        max_bytes = max(1, min(int(max_bytes), READ_FILE_MAX_BYTES))
    except (TypeError, ValueError):
        max_bytes = READ_FILE_MAX_BYTES

    if not os.path.isfile(path):
        return _err("NOT_FOUND", f"not a file: {path}")
    try:
        start_line = params.get("startLine")
        end_line = params.get("endLine")
        if start_line is not None or end_line is not None:
            with open(path, "r", encoding="utf-8", errors="replace") as fh:
                all_lines = fh.readlines()
            lo = max(1, int(start_line or 1))
            hi = int(end_line) if end_line else len(all_lines)
            content = "".join(all_lines[lo - 1:hi])
            data = content.encode("utf-8", errors="replace")
            truncated = len(data) > max_bytes
            if truncated:
                data = data[:max_bytes]
            content = data.decode("utf-8", errors="replace")
        else:
            data = b""
            with open(path, "rb") as fh:
                data = fh.read(max_bytes + 1)
            truncated = len(data) > max_bytes
            data = data[:max_bytes]
            content = data.decode("utf-8", errors="replace")
    except OSError as exc:
        return _err("NOT_FOUND", f"cannot read {path}: {exc}")

    st = os.stat(path)
    return {
        "path": path,
        "content": content,
        "sizeBytes": st.st_size,
        "truncated": truncated,
        "updatedAt": datetime.fromtimestamp(st.st_mtime, timezone.utc).isoformat().replace("+00:00", "Z"),
    }


async def _method_write_file(params: dict) -> dict:
    path, error = _resolve_allowed_path(str(params.get("path", "")))
    if error:
        return error
    content = params.get("content")
    if content is None or not isinstance(content, str):
        return _err("INVALID_PARAMS", "content is required")
    mode = params.get("mode", "overwrite")
    if mode not in ("overwrite", "append"):
        return _err("INVALID_PARAMS", "mode must be overwrite|append")

    parent = os.path.dirname(path)
    try:
        os.makedirs(parent, mode=0o755, exist_ok=True)
    except OSError as exc:
        return _err("EXEC_ERROR", f"cannot create parent dir: {exc}")

    try:
        if mode == "append" and os.path.exists(path):
            with open(path, "r", encoding="utf-8", errors="replace") as fh:
                existing = fh.read()
            payload = existing + content
        else:
            payload = content
        data = payload.encode("utf-8")
        fd, tmp_path = tempfile.mkstemp(prefix=".hatch-write-", dir=parent)
        try:
            with os.fdopen(fd, "wb") as fh:
                fh.write(data)
                fh.flush()
                os.fsync(fh.fileno())
            os.chmod(tmp_path, 0o644)
            os.replace(tmp_path, path)  # atomic rename
        except BaseException:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise
    except OSError as exc:
        return _err("EXEC_ERROR", f"cannot write {path}: {exc}")

    st = os.stat(path)
    return {
        "path": path,
        "sizeBytes": st.st_size,
        "updatedAt": datetime.fromtimestamp(st.st_mtime, timezone.utc).isoformat().replace("+00:00", "Z"),
    }


# Download delivery from the browser sidecar: writes go ONLY into
# /home/hatch/workspace/downloads, with a unique random suffix and strict
# O_CREAT | O_EXCL | O_NOFOLLOW — symlinks planted in /home/hatch are never
# followed and can never be overwritten.
_DOWNLOADS_DIR_NAME = "workspace/downloads"
_SAFE_SUFFIX_RE = re.compile(r"[^A-Za-z0-9._-]+")


def _safe_downloads_root() -> str:
    return os.path.join(HOME_DIR, _DOWNLOADS_DIR_NAME)


def _unique_download_name(filename_base: str) -> str:
    base = _SAFE_SUFFIX_RE.sub("_", os.path.basename(filename_base or "download")).strip(".").strip("_")
    if not base:
        base = "download"
    if len(base) > 80:
        stem, dot, ext = base.rpartition(".")
        base = (stem[:60] + (dot + ext if dot else ""))[:80]
    return f"{base}.{os.urandom(8).hex()}"


async def _method_write_binary_exclusive(params: dict) -> dict:
    filename_base = params.get("filenameBase")
    data_b64 = params.get("dataBase64")
    if not isinstance(filename_base, str) or not filename_base:
        return _err("INVALID_PARAMS", "filenameBase is required")
    if not isinstance(data_b64, str) or not data_b64:
        return _err("INVALID_PARAMS", "dataBase64 is required")
    try:
        raw = base64.b64decode(data_b64.encode("ascii"), validate=True)
    except (ValueError, UnicodeEncodeError):
        return _err("INVALID_PARAMS", "dataBase64 must be valid base64")
    if len(raw) > 10 * 1024 * 1024:  # 10 MiB workspace-sync cap
        return _err("RESOURCE_EXHAUSTED", "payload exceeds 10 MiB cap")

    root = _safe_downloads_root()
    try:
        os.makedirs(root, mode=0o755, exist_ok=True)
    except OSError as exc:
        return _err("EXEC_ERROR", f"cannot create downloads dir: {exc}")

    target_name = _unique_download_name(filename_base)
    target = os.path.join(root, target_name)
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        fd = os.open(target, flags, 0o644)
    except FileExistsError:
        return _err("EXEC_ERROR", "name collision — retry")
    except OSError as exc:
        return _err("EXEC_ERROR", f"exclusive create failed: {exc}")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(raw)
            fh.flush()
            os.fsync(fh.fileno())
    except OSError as exc:
        try:
            os.unlink(target)
        except OSError:
            pass
        return _err("EXEC_ERROR", f"write failed: {exc}")

    st = os.lstat(target)
    if stat.S_ISLNK(st.st_mode):
        try:
            os.unlink(target)
        except OSError:
            pass
        return _err("EXEC_ERROR", "refusing symlink result")
    return {
        "path": target,
        "sizeBytes": st.st_size,
        "updatedAt": datetime.fromtimestamp(st.st_mtime, timezone.utc).isoformat().replace("+00:00", "Z"),
    }


# Upload delivery from the composer: writes go ONLY into
# /home/hatch/workspace/uploads. Unlike downloads, the ORIGINAL readable
# filename + extension are preserved (so read_file/attachment links stay
# human-friendly); only on collision a short random suffix is appended
# before the extension (notes-a1b2c3.txt). Strict O_CREAT | O_EXCL |
# O_NOFOLLOW — symlinks planted in /home/hatch are never followed and
# existing files can never be overwritten.
_UPLOADS_DIR_NAME = "workspace/uploads"
_UPLOAD_MAX_BYTES = 8 * 1024 * 1024  # 8 MiB composer upload cap


def _safe_uploads_root() -> str:
    return os.path.join(HOME_DIR, _UPLOADS_DIR_NAME)


def _safe_upload_name(filename_base: str) -> str:
    base = _SAFE_SUFFIX_RE.sub("_", os.path.basename(filename_base or "upload")).strip(".").strip("_")
    if not base:
        base = "upload"
    if len(base) > 80:
        stem, dot, ext = base.rpartition(".")
        base = (stem[:60] + (dot + ext if dot else ""))[:80]
    return base


def _upload_target_name(root: str, filename_base: str) -> str:
    base = _safe_upload_name(filename_base)
    stem, dot, ext = base.rpartition(".")
    candidate = base
    # O_CREAT | O_EXCL below is the real guard; the suffix loop just picks a
    # fresh readable name when the plain one is already taken.
    for _ in range(8):
        if not os.path.lexists(os.path.join(root, candidate)):
            return candidate
        suffix = os.urandom(3).hex()
        candidate = f"{stem}-{suffix}{dot}{ext}" if dot else f"{base}-{suffix}"
    return f"{base}.{os.urandom(8).hex()}"


async def _method_write_upload_exclusive(params: dict) -> dict:
    filename_base = params.get("filenameBase")
    data_b64 = params.get("dataBase64")
    if not isinstance(filename_base, str) or not filename_base:
        return _err("INVALID_PARAMS", "filenameBase is required")
    if not isinstance(data_b64, str) or not data_b64:
        return _err("INVALID_PARAMS", "dataBase64 is required")
    try:
        raw = base64.b64decode(data_b64.encode("ascii"), validate=True)
    except (ValueError, UnicodeEncodeError):
        return _err("INVALID_PARAMS", "dataBase64 must be valid base64")
    if len(raw) > _UPLOAD_MAX_BYTES:
        return _err("RESOURCE_EXHAUSTED", "payload exceeds 8 MiB upload cap")

    root = _safe_uploads_root()
    try:
        os.makedirs(root, mode=0o755, exist_ok=True)
    except OSError as exc:
        return _err("EXEC_ERROR", f"cannot create uploads dir: {exc}")
    if not _is_within(root, (HOME_DIR,)):
        return _err("EXEC_ERROR", "uploads dir escaped the home root")

    target_name = _upload_target_name(root, filename_base)
    target = os.path.join(root, target_name)
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        fd = os.open(target, flags, 0o644)
    except FileExistsError:
        return _err("EXEC_ERROR", "name collision — retry")
    except OSError as exc:
        return _err("EXEC_ERROR", f"exclusive create failed: {exc}")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(raw)
            fh.flush()
            os.fsync(fh.fileno())
    except OSError as exc:
        try:
            os.unlink(target)
        except OSError:
            pass
        return _err("EXEC_ERROR", f"write failed: {exc}")

    st = os.lstat(target)
    if stat.S_ISLNK(st.st_mode):
        try:
            os.unlink(target)
        except OSError:
            pass
        return _err("EXEC_ERROR", "refusing symlink result")
    return {
        "path": target,
        "sizeBytes": st.st_size,
        "updatedAt": datetime.fromtimestamp(st.st_mtime, timezone.utc).isoformat().replace("+00:00", "Z"),
    }


async def _method_list_dir(params: dict) -> dict:
    path, error = _resolve_allowed_path(str(params.get("path", "")))
    if error:
        return error
    if not os.path.isdir(path):
        return _err("NOT_FOUND", f"not a directory: {path}")
    entries = []
    try:
        with os.scandir(path) as it:
            for entry in it:
                try:
                    st = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                entries.append({
                    "name": entry.name,
                    "path": os.path.join(path, entry.name),
                    "isDir": stat.S_ISDIR(st.st_mode),
                    "sizeBytes": st.st_size,
                    "updatedAt": datetime.fromtimestamp(st.st_mtime, timezone.utc).isoformat().replace("+00:00", "Z"),
                })
    except OSError as exc:
        return _err("EXEC_ERROR", f"cannot list {path}: {exc}")
    entries.sort(key=lambda e: (not e["isDir"], e["name"].lower()))
    return {"path": path, "entries": entries}


async def _method_status(params: dict) -> dict:
    ready_ts = _read_ready_timestamp()
    # `_procNetDir` is a unit-test hook, honored only in explicit test mode.
    test_dir = params.get("_procNetDir") if os.environ.get("HATCH_EXECD_TEST_MODE") == "1" else None
    return {
        "ready": ready_ts is not None,
        "readyTimestamp": ready_ts,
        "handoffEpoch": _read_handoff_epoch(),
        "listeningPortsCount": _count_listening_sockets(test_dir),
        "uptimeSec": int(time.monotonic() - STARTED_AT),
        "bootedAt": BOOTED_AT.isoformat().replace("+00:00", "Z"),
        "memoryRssKb": _self_rss_kb(),
        "homeDiskUsedBytes": _home_disk_used_bytes(),
        "artifacts": _read_artifacts(),
        "cdcSignals": _latest_cdc_signals(),
    }


async def _method_reset_volatile(_params: dict) -> dict:
    errors = []
    if os.path.isdir(VOLATILE_DIR):
        for entry in os.listdir(VOLATILE_DIR):
            target = os.path.join(VOLATILE_DIR, entry)
            try:
                if os.path.isdir(target) and not os.path.islink(target):
                    shutil.rmtree(target, ignore_errors=True)
                else:
                    os.unlink(target)
            except OSError as exc:
                errors.append(f"{entry}: {exc}")

    epoch = _read_handoff_epoch() + 1
    try:
        os.makedirs(RESUME_DIR, mode=0o755, exist_ok=True)
        with open(HANDOFF_EPOCH_FILE, "w", encoding="ascii") as fh:
            fh.write(str(epoch))
    except OSError as exc:
        errors.append(f"handoff-epoch: {exc}")

    ready_ts = _utc_now_iso()
    try:
        with open(READY_MARKER, "w", encoding="utf-8") as fh:
            fh.write(ready_ts)
    except OSError as exc:
        errors.append(f"marker: {exc}")

    if errors:
        return _err("EXEC_ERROR", "; ".join(errors))
    return {"ok": True, "handoffEpoch": epoch, "readyTimestamp": ready_ts}


METHODS = {
    "exec": _method_exec,
    "read_file": _method_read_file,
    "write_file": _method_write_file,
    "write_binary_exclusive": _method_write_binary_exclusive,
    "write_upload_exclusive": _method_write_upload_exclusive,
    "list_dir": _method_list_dir,
    "status": _method_status,
    "reset_volatile": _method_reset_volatile,
}


# ---------------------------------------------------------------------------
# NDJSON-over-UDS server
# ---------------------------------------------------------------------------

async def _handle_request(line: str) -> dict:
    try:
        request = json.loads(line)
    except json.JSONDecodeError:
        return _err("INVALID_PARAMS", "request is not valid JSON")
    if not isinstance(request, dict):
        return _err("INVALID_PARAMS", "request must be a JSON object")
    req_id = request.get("id", "")
    if not isinstance(req_id, str) or not REQ_ID_RE.match(req_id):
        return _err("INVALID_PARAMS", "invalid request id")
    method = request.get("method")
    params = request.get("params") or {}
    handler = METHODS.get(method)
    if handler is None:
        response = {"id": req_id, "ok": False, "error": {"code": "INVALID_PARAMS", "message": f"unknown method: {method}"}}
    elif not isinstance(params, dict):
        response = {"id": req_id, "ok": False, "error": {"code": "INVALID_PARAMS", "message": "params must be an object"}}
    else:
        try:
            result = await handler(params)
        except Exception as exc:  # pragma: no cover - defensive
            result = {"error": {"code": "EXEC_ERROR", "message": f"internal error: {exc}"}}
        if "error" in result:
            response = {"id": req_id, "ok": False, "error": result["error"]}
        else:
            response = {"id": req_id, "ok": True, "result": result}
    return response


async def _serve_client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        while True:
            line = await reader.readline()
            if not line:
                break
            line = line.strip()
            if not line:
                continue
            response = await _handle_request(line.decode("utf-8", errors="replace"))
            writer.write((json.dumps(response) + "\n").encode("utf-8"))
            await writer.drain()
    except Exception:
        pass
    finally:
        try:
            writer.close()
        except OSError:
            pass


async def main() -> None:
    sock_dir = os.path.dirname(SOCK_PATH)
    os.makedirs(sock_dir, mode=0o770, exist_ok=True)
    os.makedirs(VOLATILE_DIR, mode=0o1777, exist_ok=True)
    try:
        os.unlink(SOCK_PATH)
    except FileNotFoundError:
        pass

    # 0660 capability wall: group (control plane side) can dial, others cannot.
    # The 32 MiB stream limit covers single-line JSON frames up to the 16 MiB
    # control-plane bodyLimit (base64-inflated) for upload/download delivery.
    old_umask = os.umask(0o117)
    server = None
    try:
        server = await asyncio.start_unix_server(_serve_client, path=SOCK_PATH, backlog=64, limit=32 * 1024 * 1024)
    finally:
        os.umask(old_umask)
    os.chmod(SOCK_PATH, 0o660)

    print(f"[hatch-execd] listening on {SOCK_PATH} (0660) — zero TCP/UDP listeners", flush=True)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
