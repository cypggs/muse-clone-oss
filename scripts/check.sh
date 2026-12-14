#!/usr/bin/env bash
# Run from any directory after installing dependencies in all three packages.
set -euo pipefail
cd "$(dirname "$0")/.."
for part in backend browser-sidecar frontend; do
  npm --prefix "$part" run typecheck
  npm --prefix "$part" run build
  npm --prefix "$part" test
done
python3 -m unittest discover -s sandbox/tests
if [[ "${CHROMIUM_SMOKE:-0}" == 1 ]]; then
  image="${BROWSER_TEST_IMAGE:-muse-browser:smoke}"
  if [[ -z "${BROWSER_TEST_IMAGE:-}" ]]; then
    docker build -t "$image" browser-sidecar
  fi
  docker run --rm --init --network none --cap-drop ALL \
    --security-opt=no-new-privileges \
    --security-opt="seccomp=$PWD/deploy/seccomp/chrome-seccomp.json" \
    -v "$PWD/browser-sidecar/test:/app/browser-sidecar/test:ro" \
    -v "$PWD/browser-sidecar/dist:/app/browser-sidecar/dist:ro" \
    "$image" node --test test/form-smoke.mjs
fi
