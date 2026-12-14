#!/usr/bin/env bash
# Idempotent host egress firewall strictly scoped to the muse Docker egress
# bridges:
#   * br-muse-sandbox   / 172.30.99.0/24  (sandbox shell execution plane)
#   * br-muse-browser   / 172.30.98.0/24  (browser sidecar — Phase 2)
#
# Blocks on BOTH bridges:
#   1. Non-public destination space: 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10
#      (CGNAT), 127.0.0.0/8, 169.254.0.0/16 (IMDS/link-local), 172.16.0.0/12,
#      192.168.0.0/16, 224.0.0.0/4 (multicast), 240.0.0.0/4 (reserved)
#   2. New connections from the bridge to host services (SSH/HTTP/HTTPS/...)
#
# Does NOT modify or interfere with any other Docker network or host service.
set -euo pipefail

ensure_rule() {
    local chain="$1"
    shift
    if ! iptables -C "$chain" "$@" 2>/dev/null; then
        iptables -I "$chain" 1 "$@"
    fi
}

ensure_rule_top() {
    local chain="$1"
    shift
    while iptables -C "$chain" "$@" 2>/dev/null; do
        iptables -D "$chain" "$@"
    done
    iptables -I "$chain" 1 "$@"
}

apply_for_bridge() {
    local subnet="$1"
    local bridge="$2"

    # Block egress to non-public destination space.
    # Always pin ESTABLISHED,RELATED ACCEPT at position 1 even on incremental upgrades.
    ensure_rule DOCKER-USER -s "$subnet" -d 0.0.0.0/8 -j DROP
    ensure_rule DOCKER-USER -s "$subnet" -d 10.0.0.0/8 -j DROP
    ensure_rule DOCKER-USER -s "$subnet" -d 100.64.0.0/10 -j DROP
    ensure_rule DOCKER-USER -s "$subnet" -d 127.0.0.0/8 -j DROP
    ensure_rule DOCKER-USER -s "$subnet" -d 169.254.0.0/16 -j DROP
    ensure_rule DOCKER-USER -s "$subnet" -d 172.16.0.0/12 -j DROP
    ensure_rule DOCKER-USER -s "$subnet" -d 192.168.0.0/16 -j DROP
    ensure_rule DOCKER-USER -s "$subnet" -d 224.0.0.0/4 -j DROP
    ensure_rule DOCKER-USER -s "$subnet" -d 240.0.0.0/4 -j DROP
    ensure_rule_top DOCKER-USER -s "$subnet" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT

    # Block new connections from the bridge directly to the host (loopback
    # services, gateway ports, etc.)
    ensure_rule INPUT -i "$bridge" -m conntrack --ctstate NEW -j DROP
    ensure_rule_top INPUT -i "$bridge" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
}

# Ensure DOCKER-USER chain exists (Docker creates it; guard for safety)
iptables -L DOCKER-USER >/dev/null 2>&1 || exit 0

apply_for_bridge "172.30.99.0/24" "br-muse-sandbox"
apply_for_bridge "172.30.98.0/24" "br-muse-browser"

echo "[muse-egress-guard] active for 172.30.99.0/24 (br-muse-sandbox) + 172.30.98.0/24 (br-muse-browser)"
