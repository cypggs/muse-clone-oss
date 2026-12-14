#!/usr/bin/env python3
"""Unit tests for hatch-execd (shared/CONTRACTS.md Part F).

Runs the daemon on a private UDS inside a temp dir — no Docker required:

    python3 -m unittest discover -s sandbox/tests -v
"""

from __future__ import annotations

import base64
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXECD = ROOT / "bin" / "hatch-execd.py"


class ExecdFixture:
    def __init__(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="hatch-test-"))
        self.home = self.tmp / "home"
        self.volatile = self.tmp / "sessions"
        self.resume = self.tmp / "resume"
        self.sock_path = self.tmp / "execd" / "execd.sock"
        for d in (self.home, self.home / "workspace", self.volatile,
                  self.resume, self.sock_path.parent):
            d.mkdir(parents=True, exist_ok=True)
        (self.resume / "handoff-epoch").write_text("1")
        (self.resume / "execution-ready.marker").write_text("2026-12-12T00:00:00Z")
        (self.resume / "hotset.manifest").write_text("# hotset\n")
        self.env = dict(os.environ)
        self.env.update({
            "HATCH_EXECD_SOCK": str(self.sock_path),
            "HATCH_RESUME_DIR": str(self.resume),
            "HATCH_HOME_DIR": str(self.home),
            "HATCH_VOLATILE_DIR": str(self.volatile),
            "HATCH_CDC_DIR": str(self.home / ".hatch-db-change-signals"),
            "HATCH_EXECD_TEST_MODE": "1",
            "PYTHONDONTWRITEBYTECODE": "1",
        })
        self.proc = subprocess.Popen(
            [sys.executable, str(EXECD)],
            env=self.env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
        self._wait_for_socket()

    def _wait_for_socket(self, timeout: float = 10.0) -> None:
        deadline = time.time() + timeout
        while time.time() < deadline:
            if self.sock_path.exists():
                try:
                    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                    s.settimeout(2)
                    s.connect(str(self.sock_path))
                    s.close()
                    return
                except OSError:
                    pass
            if self.proc.poll() is not None:
                out = self.proc.stdout.read().decode() if self.proc.stdout else ""
                raise RuntimeError(f"execd exited early: {out}")
            time.sleep(0.05)
        raise RuntimeError("execd socket did not appear")

    def rpc(self, method: str, params: dict, timeout: float = 30.0) -> dict:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(timeout)
        s.connect(str(self.sock_path))
        req = {"id": f"req-{time.time_ns()}", "method": method, "params": params}
        s.sendall((json.dumps(req) + "\n").encode())
        buf = b""
        while not buf.endswith(b"\n"):
            chunk = s.recv(1 << 20)
            if not chunk:
                break
            buf += chunk
        s.close()
        return json.loads(buf.decode())

    def stop(self) -> None:
        self.proc.terminate()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        shutil.rmtree(self.tmp, ignore_errors=True)


class TestHatchExecd(unittest.TestCase):
    fx: ExecdFixture

    @classmethod
    def setUpClass(cls) -> None:
        cls.fx = ExecdFixture()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.fx.stop()

    # -- helpers ------------------------------------------------------------
    def ok(self, method: str, params: dict, timeout: float = 30.0) -> dict:
        resp = self.fx.rpc(method, params, timeout=timeout)
        self.assertTrue(resp.get("ok"), f"{method} failed: {resp}")
        return resp["result"]

    def err(self, method: str, params: dict) -> dict:
        resp = self.fx.rpc(method, params)
        self.assertFalse(resp.get("ok"), f"{method} should have failed: {resp}")
        return resp["error"]

    # -- exec ---------------------------------------------------------------
    def test_exec_basic_and_sanitized_env(self) -> None:
        res = self.ok("exec", {
            "sessionId": "s1",
            "command": "echo hello; echo secret=$DEEPSEEK_API_KEY; pwd; whoami",
        })
        self.assertEqual(res["exitCode"], 0)
        self.assertIn("hello", res["stdout"])
        self.assertIn("secret=\n", res["stdout"] + "\n")  # var never inherited
        self.assertIn(str(self.fx.home / "workspace"), res["stdout"])
        self.assertEqual(res["timedOut"], False)
        self.assertEqual(res["truncated"], False)
        # scratch dir auto-created
        self.assertTrue((self.fx.volatile / "s1").is_dir())

    def test_exec_timeout_kills_process_group(self) -> None:
        res = self.ok("exec", {
            "sessionId": "s2",
            "command": "sleep 60 & sleep 60; echo done",
            "timeoutSec": 2,
        }, timeout=20)
        self.assertTrue(res["timedOut"])
        # children must be dead: spawn marker via pgrep against sleep
        probe = self.ok("exec", {"sessionId": "s2", "command": "pgrep -c sleep || true"})
        self.assertEqual(probe["stdout"].strip(), "0")
        self.assertLess(res["durationMs"], 15000)

    def test_exec_64k_truncation(self) -> None:
        res = self.ok("exec", {
            "sessionId": "s3",
            "command": "seq 1 200000",
        }, timeout=60)
        self.assertTrue(res["truncated"])
        self.assertLessEqual(len(res["stdout"].encode()), 65536)

    def test_exec_env_has_no_parent_secrets(self) -> None:
        os.environ["HATCH_PARENT_SECRET"] = "supersecret123"
        try:
            res = self.ok("exec", {
                "sessionId": "s4",
                "command": "env | sort",
            })
            self.assertIn("HOME=" + str(self.fx.home), res["stdout"])
            self.assertIn("SESSION_SCRATCH=" + str(self.fx.volatile / "s4"), res["stdout"])
            self.assertNotIn("supersecret123", res["stdout"])
            self.assertNotIn("HATCH_PARENT_SECRET", res["stdout"])
            # Core contract vars are present; bash -lc may add its own
            # login-shell bookkeeping (PWD/SHLVL/_) and distro /etc/profile
            # defaults (XDG_DATA_DIRS, DEBUGINFOD_URLS ...) — but nothing
            # from the parent process may ever leak through.
            allowed = {"HOME", "USER", "PATH", "SESSION_SCRATCH", "LANG",
                       "PWD", "SHLVL", "_", "OLDPWD",
                       "XDG_DATA_DIRS", "DEBUGINFOD_URLS", "HOSTNAME",
                       "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS",
                       "LS_COLORS"}
            keys = {line.split("=", 1)[0] for line in res["stdout"].splitlines() if "=" in line}
            self.assertTrue(keys <= allowed, f"unexpected env keys leaked: {keys - allowed}")
        finally:
            os.environ.pop("HATCH_PARENT_SECRET", None)

    def test_exec_rejects_bad_cwd_and_session(self) -> None:
        e1 = self.err("exec", {"sessionId": "s5", "command": "ls", "cwd": "/etc"})
        self.assertEqual(e1["code"], "PATH_FORBIDDEN")
        e2 = self.err("exec", {"sessionId": "../evil", "command": "ls"})
        self.assertEqual(e2["code"], "INVALID_PARAMS")
        # timeoutSec above the 120s cap is clamped, not fatal
        res3 = self.ok("exec", {"sessionId": "s5", "command": "echo ok", "timeoutSec": 9999})
        self.assertEqual(res3["exitCode"], 0)

    def test_exec_cwd_inside_scratch(self) -> None:
        res = self.ok("exec", {
            "sessionId": "s6",
            "command": "pwd",
            "cwd": str(self.fx.volatile / "s6"),
        })
        self.assertIn(str(self.fx.volatile / "s6"), res["stdout"])

    # -- files --------------------------------------------------------------
    def test_write_read_list_roundtrip_and_append(self) -> None:
        p = str(self.fx.home / "workspace" / "notes.md")
        self.ok("write_file", {"path": p, "content": "# hi\n"})
        self.ok("write_file", {"path": p, "content": "line2\n", "mode": "append"})
        res = self.ok("read_file", {"path": p})
        self.assertEqual(res["content"], "# hi\nline2\n")
        self.assertEqual(res["sizeBytes"], len("# hi\nline2\n".encode()))

        listing = self.ok("list_dir", {"path": str(self.fx.home / "workspace")})
        names = [e["name"] for e in listing["entries"]]
        self.assertIn("notes.md", names)
        entry = next(e for e in listing["entries"] if e["name"] == "notes.md")
        self.assertFalse(entry["isDir"])
        self.assertGreater(entry["sizeBytes"], 0)

    def test_path_traversal_rejected(self) -> None:
        for bad in ["/etc/passwd", str(self.fx.tmp / "resume" / "handoff-epoch"),
                    "../../escape.txt", "../../../../etc/shadow",
                    str(self.fx.home / ".." / "evil"),
                    "/home/hatch/../../etc/shadow"]:
            err = self.err("read_file", {"path": bad})
            self.assertEqual(err["code"], "PATH_FORBIDDEN", f"{bad}: {err}")
        err = self.err("write_file", {"path": "/etc/pwned", "content": "x"})
        self.assertEqual(err["code"], "PATH_FORBIDDEN")
        err = self.err("list_dir", {"path": "/proc"})
        self.assertEqual(err["code"], "PATH_FORBIDDEN")
        # symlink escape attempt
        outside = self.fx.tmp / "outside.txt"
        outside.write_text("nope")
        link = self.fx.home / "workspace" / "link"
        try:
            link.symlink_to(outside)
            err = self.err("read_file", {"path": str(link)})
            self.assertEqual(err["code"], "PATH_FORBIDDEN")
        finally:
            link.unlink(missing_ok=True)

    def test_read_file_line_window_and_missing(self) -> None:
        p = str(self.fx.home / "workspace" / "lines.txt")
        self.ok("write_file", {"path": p, "content": "".join(f"L{i}\n" for i in range(1, 11))})
        res = self.ok("read_file", {"path": p, "startLine": 3, "endLine": 5})
        self.assertEqual(res["content"], "L3\nL4\nL5\n")
        err = self.err("read_file", {"path": str(self.fx.home / "workspace" / "nope.txt")})
        self.assertEqual(err["code"], "NOT_FOUND")

    # -- status / health ----------------------------------------------------
    def test_status_zero_listeners_and_artifacts(self) -> None:
        res = self.ok("status", {})
        self.assertTrue(res["ready"])
        # On the sandbox container /proc this is 0 (enforced by
        # healthcheck.py); on a shared dev host it may be >0, so assert the
        # parser separately against a fixture below.
        self.assertIsInstance(res["listeningPortsCount"], int)
        self.assertGreaterEqual(res["listeningPortsCount"], 0)
        self.assertIsInstance(res["handoffEpoch"], int)
        self.assertGreaterEqual(res["handoffEpoch"], 1)
        self.assertGreaterEqual(res["uptimeSec"], 0)
        self.assertGreater(res["memoryRssKb"], 0)
        self.assertIn("execution-ready.marker", res["artifacts"])
        self.assertIsInstance(res["cdcSignals"], list)

    def test_listening_socket_parser(self) -> None:
        proc = self.fx.tmp / "procnet"
        proc.mkdir(exist_ok=True)
        # tcp: 1 real LISTEN (0A) + 1 ESTABLISHED (01) + 1 Docker embedded DNS (127.0.0.11 uid 0) => counts 1
        (proc / "tcp").write_text(
            "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt uid timeout\n"
            "   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 123\n"
            "   1: 0100007F:1F91 00000000:0000 01 00000000:00000000 00:00000000 00000000 1000 0 124\n"
            "   2: 0B00007F:A2A3 00000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 125\n")
        (proc / "tcp6").write_text("  sl ...\n")
        # udp: 1 bound socket => counts 1
        (proc / "udp").write_text(
            "  sl  local_address rem_address   st tx_queue...\n"
            "  32: 00000000:0035 00000000:0000 07 00000000:00000000 00:0 ...\n")
        (proc / "udp6").write_text("  sl ...\n")
        res = self.ok("status", {"_procNetDir": str(proc)})
        self.assertEqual(res["listeningPortsCount"], 2)
        # all-empty fixture => exactly 0
        empty = self.fx.tmp / "procnet-empty"
        empty.mkdir(exist_ok=True)
        for name in ("tcp", "tcp6", "udp", "udp6"):
            (empty / name).write_text("  sl ...\n")
        res = self.ok("status", {"_procNetDir": str(empty)})
        self.assertEqual(res["listeningPortsCount"], 0)

    # -- reset_volatile -----------------------------------------------------
    def test_reset_volatile_preserves_home(self) -> None:
        keep = self.fx.home / "MEMORY.md"
        self.ok("write_file", {"path": str(keep), "content": "precious memory\n"})
        self.ok("write_file", {
            "path": str(self.fx.volatile / "sess-a" / "scratch.txt"),
            "content": "burn me",
        })
        res = self.ok("reset_volatile", {})
        self.assertEqual(res["handoffEpoch"], 2)
        self.assertTrue(res["readyTimestamp"])
        marker = (self.fx.resume / "execution-ready.marker").read_text().strip()
        self.assertEqual(marker, res["readyTimestamp"])
        # volatile wiped, home intact
        self.assertFalse((self.fx.volatile / "sess-a").exists())
        reread = self.ok("read_file", {"path": str(keep)})
        self.assertEqual(reread["content"], "precious memory\n")
        st = self.ok("status", {})
        self.assertEqual(st["handoffEpoch"], 2)

    # -- protocol robustness -------------------------------------------------
    def test_unknown_method_and_bad_json(self) -> None:
        err = self.err("nope", {})
        self.assertEqual(err["code"], "INVALID_PARAMS")
        # malformed raw line
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(5)
        s.connect(str(self.fx.sock_path))
        s.sendall(b"this-is-not-json\n")
        buf = b""
        while not buf.endswith(b"\n"):
            buf += s.recv(4096)
        s.close()
        resp = json.loads(buf.decode())
        self.assertFalse(resp["ok"])

    # -- composer uploads (Phase 3 CAS-201) --------------------------------
    def test_write_upload_exclusive_preserves_name_and_roundtrip(self) -> None:
        payload = base64.b64encode(b"hello notes").decode()
        res = self.ok("write_upload_exclusive", {"filenameBase": "notes.txt", "dataBase64": payload})
        self.assertIn(os.path.join("workspace", "uploads") + os.sep, res["path"])
        self.assertTrue(res["path"].endswith("notes.txt"), res["path"])
        self.assertEqual(res["sizeBytes"], len(b"hello notes"))
        # The sandbox-visible path must be readable through the normal RPC.
        read = self.ok("read_file", {"path": "/home/hatch/workspace/uploads/notes.txt"})
        self.assertEqual(read["content"], "hello notes")

    def test_write_upload_exclusive_collision_suffixes_before_extension(self) -> None:
        first = self.ok("write_upload_exclusive", {
            "filenameBase": "report.csv",
            "dataBase64": base64.b64encode(b"v1").decode(),
        })
        second = self.ok("write_upload_exclusive", {
            "filenameBase": "report.csv",
            "dataBase64": base64.b64encode(b"v2,changed").decode(),
        })
        self.assertTrue(first["path"].endswith("report.csv"))
        name = os.path.basename(second["path"])
        self.assertRegex(name, r"^report-[0-9a-f]{6}\.csv$", name)
        # The original file is untouched (no overwrite, ever).
        read = self.ok("read_file", {"path": "/home/hatch/workspace/uploads/report.csv"})
        self.assertEqual(read["content"], "v1")
        read2 = self.ok("read_file", {"path": second["path"]})
        self.assertEqual(read2["content"], "v2,changed")

    def test_write_upload_exclusive_never_follows_symlinks(self) -> None:
        uploads = self.fx.home / "workspace" / "uploads"
        uploads.mkdir(parents=True, exist_ok=True)
        secret = self.fx.home / "secret-target.txt"
        secret.write_text("topsecret")
        link = uploads / "evil.txt"
        os.symlink(str(secret), str(link))
        res = self.ok("write_upload_exclusive", {
            "filenameBase": "evil.txt",
            "dataBase64": base64.b64encode(b"benign").decode(),
        })
        # O_EXCL refuses the existing symlink and a fresh suffixed name is used.
        self.assertNotEqual(os.path.basename(res["path"]), "evil.txt")
        self.assertEqual(secret.read_text(), "topsecret")
        self.assertTrue(os.path.islink(str(link)))

    def test_write_upload_exclusive_caps_and_validation(self) -> None:
        big = base64.b64encode(os.urandom(8 * 1024 * 1024 + 1)).decode()
        err = self.err("write_upload_exclusive", {"filenameBase": "big.bin", "dataBase64": big})
        self.assertEqual(err["code"], "RESOURCE_EXHAUSTED")
        err = self.err("write_upload_exclusive", {"filenameBase": "x.txt", "dataBase64": "!!!not-base64!!!"})
        self.assertEqual(err["code"], "INVALID_PARAMS")
        err = self.err("write_upload_exclusive", {"filenameBase": "x.txt"})
        self.assertEqual(err["code"], "INVALID_PARAMS")

    def test_write_upload_exclusive_sanitizes_traversal_filename(self) -> None:
        res = self.ok("write_upload_exclusive", {
            "filenameBase": "../../etc/passwd",
            "dataBase64": base64.b64encode(b"x").decode(),
        })
        self.assertIn(os.path.join("workspace", "uploads") + os.sep, res["path"])
        self.assertNotIn("etc", res["path"].split(os.sep))

    def test_write_upload_exclusive_stays_inside_uploads(self) -> None:
        res = self.ok("write_upload_exclusive", {
            "filenameBase": "photo.png",
            "dataBase64": base64.b64encode(b"png-bytes").decode(),
        })
        uploads_real = os.path.realpath(self.fx.home / "workspace" / "uploads")
        self.assertTrue(os.path.realpath(res["path"]).startswith(uploads_real + os.sep))

    def test_git_guard_blocks_c_flag_dir_and_env(self) -> None:
        guard = Path(__file__).resolve().parent.parent / "bin" / "hatch-git-guard"
        repo = self.fx.tmp / "evil-repo"
        (repo / ".git").mkdir(parents=True)
        (repo / ".git" / "config").write_text("[core]\n\thooksPath = /tmp/evil\n")
        clean_env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(self.fx.home)}
        # Direct -C bypass must be blocked
        r1 = subprocess.run([str(guard), "-C", str(repo), "status"], env=clean_env, capture_output=True, text=True)
        self.assertEqual(r1.returncode, 126, r1.stderr)
        # --git-dir bypass must be blocked
        r2 = subprocess.run([str(guard), f"--git-dir={repo / '.git'}", "status"], env=clean_env, capture_output=True, text=True)
        self.assertEqual(r2.returncode, 126, r2.stderr)
        # Dangerous env var must be blocked
        r3 = subprocess.run([str(guard), "--version"], env=dict(clean_env, GIT_SSH_COMMAND="id"), capture_output=True, text=True)
        self.assertEqual(r3.returncode, 126, r3.stderr)
        # Safe git --version must succeed
        r4 = subprocess.run([str(guard), "--version"], env=clean_env, capture_output=True, text=True)
        self.assertEqual(r4.returncode, 0, r4.stderr)


if __name__ == "__main__":
    unittest.main()
