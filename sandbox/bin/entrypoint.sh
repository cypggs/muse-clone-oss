#!/bin/bash
# Muse Clone sandbox entrypoint.
#
# Responsibilities:
#   * Seed graceful default identity/memory files on FIRST boot only
#     (never overwrites existing /home/hatch/{SOUL,IDENTITY,USER,MEMORY}.md).
#   * Ensure persistent + volatile directory layout exists.
#   * Initialize readiness proof artifacts in /run/hatch/resume.
#   * exec hatch-execd as PID carrier.
set -eu

HOME_DIR="${HATCH_HOME_DIR:-/home/hatch}"
RESUME_DIR="${HATCH_RESUME_DIR:-/run/hatch/resume}"
VOLATILE_DIR="${HATCH_VOLATILE_DIR:-/tmp/sessions}"
EXECD_SOCK="${HATCH_EXECD_SOCK:-/run/hatch/execd/execd.sock}"

mkdir -p "$HOME_DIR" "$HOME_DIR/workspace" "$HOME_DIR/memory" \
         "$HOME_DIR/agents" "$HOME_DIR/.hatch-db-change-signals" \
         "$VOLATILE_DIR" "$RESUME_DIR" "$(dirname "$EXECD_SOCK")"

# ---------------------------------------------------------------------------
# Default identity / memory files (first boot only — never overwrite)
# ---------------------------------------------------------------------------
seed_file() {
    local name="$1"; shift
    local target="$HOME_DIR/$name"
    if [ ! -f "$target" ]; then
        printf '%s\n' "$@" > "$target"
        chmod 0644 "$target"
        echo "[entrypoint] seeded $target"
    fi
}

seed_file "SOUL.md" \
'# SOUL.md — who this agent is at its core' \
'' \
'- A calm, precise, quietly playful personal agent.' \
'- Curious by default; honest about uncertainty.' \
'- Values the user'"'"'s time: answers first, explains when useful.' \
'- Protects the user: never exfiltrates secrets, never runs destructive actions without approval.'

seed_file "IDENTITY.md" \
'# IDENTITY.md — display identity' \
'' \
'- Name: muse' \
'- Avatar: muse-default' \
'- Role: a dedicated personal AI agent with its own little computer.'

seed_file "USER.md" \
'# USER.md — what the agent learns about its human' \
'' \
'- (Nothing learned yet. Update me as we go.)'

seed_file "MEMORY.md" \
'# MEMORY.md — durable cross-session memory' \
'' \
'## Facts' \
'- (Empty for now.)' \
'' \
'## Preferences' \
'- (Empty for now.)'

# ---------------------------------------------------------------------------
# Readiness proof artifacts (persistent island inside volatile /run)
# ---------------------------------------------------------------------------
if [ ! -f "$RESUME_DIR/handoff-epoch" ]; then
    printf '1' > "$RESUME_DIR/handoff-epoch"
fi
if [ ! -f "$RESUME_DIR/hotset.manifest" ]; then
    cat > "$RESUME_DIR/hotset.manifest" <<'EOF'
# hotset.manifest — immutable-ish runtime hot set
bins: /opt/hatch/bin/hatch-execd.py /opt/hatch/bin/hatch-git-guard /opt/hatch/bin/entrypoint.sh /opt/hatch/bin/healthcheck.py
home: /home/hatch
scratch: /tmp/sessions
socket: /run/hatch/execd/execd.sock
EOF
fi
if [ ! -f "$RESUME_DIR/execution-ready.marker" ]; then
    date -u +%Y-%m-%dT%H:%M:%S.%NZ > "$RESUME_DIR/execution-ready.marker"
fi

echo "[entrypoint] boot complete; exec hatch-execd"
exec python3 /opt/hatch/bin/hatch-execd.py
