# Muse Clone

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE) · [AI agent handoff / 交接指南](./HANDOFF.md)

An independent, single-user personal AI agent inspired by the muse.ai interface. It runs a web app, an isolated shell and a dedicated Chromium browser. This project is unaffiliated with the referenced service. The [MIT license](./LICENSE) covers the project's original contributions. Third-party dependencies and names retain their respective licenses and owners.

This is the [canonical repository](https://github.com/cypggs/muse-clone-oss) for new features, fixes and pull requests. Start branches from `main`.

## Getting started

See [HANDOFF.md](HANDOFF.md) for setup, configuration, tests and the release checklist. Read the [architecture](ARCHITECTURE.md) and [browser contract](shared/BROWSER_CONTRACTS.md) before changing service boundaries.

## Web research

Ask the assistant to search for current information or summarize a public URL. Expand **Web search** or **Read page** in chat to inspect sources. Login, form filling and explicit live browser tasks still use Chromium.

The control plane uses the model's existing `DEEPSEEK_API_KEY` and `DEEPSEEK_BASE_URL`. A custom gateway must also support `/v1/tools/search` and `/v1/tools/fetch`. DeepSeek [bills these requests separately](https://api-docs.deepseek.com/guides/search/). The **Visit websites** setting covers both browser visits and API lookups. Choose **Ask** to review each outgoing search query or URL.

## Deployment

Start with [HANDOFF.md](./HANDOFF.md) for a reproducible local check, environment setup, release checklist and rollback. Substitute your own host in the example configuration.


```bash
# 1. Prepare data directories (owned by UID 1000:1000)
mkdir -p /opt/muse-clone/data/{control-plane,control-plane/attachments,home,resume,execd,browser-sock,browser-profile,browser-downloads,browser-profiles}
mkdir -p /opt/muse-clone/data/home/.hatch-db-change-signals
chown -R 1000:1000 /opt/muse-clone/data

# 2. Configure secrets (chmod 600, NEVER commit to Git)
if [ ! -e /opt/muse-clone/.env ]; then
  install -m 600 .env.example /opt/muse-clone/.env
fi
# Edit /opt/muse-clone/.env with DEEPSEEK_API_KEY, MUSE_ADMIN_PASSWORD_HASH,
# MUSE_SESSION_SECRET, MUSE_VAULT_KEY (>=32 bytes hex), MUSE_PUBLIC_ORIGIN

# 3. Apply host egress firewall for br-muse-sandbox (172.30.99.0/24) & br-muse-browser (172.30.98.0/24)
sudo bash deploy/scripts/setup-sandbox-egress-firewall.sh

# 4. Build and launch stack
MUSE_ENV_FILE=/opt/muse-clone/.env MUSE_DATA_DIR=/opt/muse-clone/data docker compose --env-file /opt/muse-clone/.env up -d --build

# 5. Configure Nginx + WebSocket Live View + Certbot HTTPS (see deploy/nginx/agent.example.com.conf)
```
