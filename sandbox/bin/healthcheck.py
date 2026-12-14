#!/usr/bin/env python3
"""Docker healthcheck for the Muse Clone sandbox container.

Exits 0 only when:
  * the execution-ready.marker proof artifact exists, AND
  * hatch-execd answers `status` over the UDS reporting ready === true
    and listeningPortsCount === 0 (zero inbound capability proof).
"""
import json
import os
import socket
import sys

SOCK_PATH = os.environ.get("HATCH_EXECD_SOCK", "/run/hatch/execd/execd.sock")
RESUME_DIR = os.environ.get("HATCH_RESUME_DIR", "/run/hatch/resume")
READY_MARKER = os.path.join(RESUME_DIR, "execution-ready.marker")


def fail(msg: str) -> int:
    print(f"[healthcheck] FAIL: {msg}", file=sys.stderr)
    return 1


def main() -> int:
    if not os.path.exists(READY_MARKER):
        return fail(f"missing {READY_MARKER}")
    if not os.path.exists(SOCK_PATH):
        return fail(f"missing socket {SOCK_PATH}")

    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(5)
            sock.connect(SOCK_PATH)
            sock.sendall(b'{"id":"healthcheck","method":"status","params":{}}\n')
            buf = b""
            while not buf.endswith(b"\n"):
                chunk = sock.recv(65536)
                if not chunk:
                    break
                buf += chunk
    except OSError as exc:
        return fail(f"UDS status call error: {exc}")

    try:
        response = json.loads(buf.decode("utf-8"))
    except json.JSONDecodeError:
        return fail(f"invalid response: {buf!r}")

    result = response.get("result") or {}
    ready = result.get("ready") is True
    listeners = result.get("listeningPortsCount", -1)
    if not ready:
        return fail("execd reports ready !== true")
    if listeners != 0:
        return fail(f"listeningPortsCount={listeners} (expected 0)")
    print("[healthcheck] OK: ready && zero listening ports")
    return 0


if __name__ == "__main__":
    sys.exit(main())
