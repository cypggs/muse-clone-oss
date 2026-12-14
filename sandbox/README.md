# Sandbox Execution Plane (`sandbox/`)

Implements `hatch-execd` UDS daemon, `hatch-git-guard` supply-chain wrapper, readiness proof artifacts, and hardened `Dockerfile` (`read_only`, non-root UID 1000, zero TCP listeners, zero secrets).

## Components

| Path | Role |
|---|---|
| `bin/hatch-execd.py` | Zero-dependency asyncio UDS daemon. Sole listener: `/run/hatch/execd/execd.sock` (0660). NDJSON RPC per `shared/CONTRACTS.md` Part F: `exec`, `read_file`, `write_file`, `list_dir`, `status`, `reset_volatile`. |
| `bin/hatch-git-guard` | Mounted as `/opt/hatch/bin/git` (PATH precedes `/usr/bin/git` — a `/etc/profile.d` snippet keeps it first even for login shells). Blocks code-execution git config keys (`core.fsmonitor`, `core.sshCommand`, `core.hooksPath`, `core.pager`, `core.editor`, `credential.helper`) from `-c` overrides and repo `.git/config`, then forwards to the real git (research E144/E145). |
| `bin/entrypoint.sh` | Seeds default `SOUL/IDENTITY/USER/MEMORY.md` on first boot only (never overwrites), ensures directory layout, initializes `/run/hatch/resume` proof artifacts, execs the daemon. |
| `bin/healthcheck.py` | Exit 0 only when the ready marker exists **and** `status` reports `ready && listeningPortsCount === 0`. |
| `Dockerfile` | `python:3.12-slim` + `bash git curl jq ripgrep procps ca-certificates coreutils`, UID/GID 1000 `hatch` user, `/opt/hatch/bin` read-only/executable. Compatible with compose `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges:true`, tmpfs `/tmp` + `/var/tmp`. |
| `tests/test_hatch_execd.py` | 13 unittest cases against a real daemon on a temp UDS — no Docker required. |

## Execution hardening (`exec` method)

- Fully sanitized env: `HOME`, `USER`, `PATH`, `SESSION_SCRATCH`, `LANG` only — control-plane credentials can never leak in, verified by test.
- `bash -lc` in its own process group (`start_new_session=True`); hard timeout (default 30 s, clamped to 120 s) kills the **entire process group** with SIGKILL.
- stdout/stderr capped at 65 536 bytes each, flagged with `truncated: true`.

## Filesystem confinement

`read_file` / `write_file` / `list_dir` resolve `realpath` and reject anything outside `/home/hatch` and `/tmp/sessions` with `PATH_FORBIDDEN` (symlink escapes included). Writes are atomic (temp file + `os.replace`), append supported for transcripts.

## Off-container testing

`HATCH_HOME_DIR` / `HATCH_VOLATILE_DIR` remap the canonical `/home/hatch` and `/tmp/sessions` prefixes, so the backend test-suite and these unit tests can run the real daemon on a host without Docker. Inside the container these are identity mappings.

## Run the tests

```bash
python3 -m unittest discover -s sandbox/tests -v
```

## Status / readiness proofs

`status` audits `/proc/net/{tcp,tcp6,udp,udp6}` for listening sockets (must be 0), reads `/run/hatch/resume` artifacts, uptime, RSS, home disk usage and the newest `.hatch-db-change-signals/` CDC signals. `reset_volatile` wipes `/tmp/sessions/*`, bumps `handoff-epoch`, refreshes `execution-ready.marker`, and leaves `/home/hatch` untouched.
