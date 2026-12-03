<p align="center">
  <img src="../web/ediscovery/assets/logo-tracer-discovery.png" alt="tracer Discovery" width="240" />
</p>

<h1 align="center">Tracer eDiscovery Suite — AI Agent Deployment Runbook</h1>

<p align="center">
  <strong>Version:</strong> <code>v1.0.0</code> &nbsp;·&nbsp;
  <strong>Target:</strong> Autonomous AI Coding / DevOps Agents &nbsp;·&nbsp;
  <strong>Guides:</strong> <a href="./INSTALL_GUIDE.md">English</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_HI.md">हिन्दी</a>
</p>

---

## How to Use This Guide

Copy and paste the **Master Prompt** below into your AI agent (Antigravity, Claude Code, Cursor, Codex, etc.) and fill in the four bracketed values (`<SERVER_IP>`, `<DOMAIN>`, `<ADMIN_EMAIL>`, `<ADMIN_PASS>`). The prompt gives the AI exact deterministic steps, safety guardrails, and verification checks so it deploys Tracer cleanly with zero guesswork.

---

## Copy-Paste Master Prompt for Your AI Agent

```text
You are deploying the Tracer eDiscovery Suite (v1.0.0) onto a fresh Ubuntu 24.04 LTS (x86_64) server.

TARGET ENVIRONMENT:
- Server SSH: ubuntu@<SERVER_IP>
- Base Domain: <DOMAIN> (DNS A records already point desk.<DOMAIN>, discovery.<DOMAIN>, drop.<DOMAIN> to <SERVER_IP>)
- Bootstrap Admin Email: <ADMIN_EMAIL>
- Bootstrap Admin Password: <ADMIN_PASS>

EXECUTION RULES (FOLLOW STRICTLY):
1. Preflight Check:
   - Verify SSH access, Ubuntu 24.04 x86_64, at least 4 CPU cores, 8GB RAM, and ports 80/443 reachable.
   - Verify DNS A records for desk.<DOMAIN>, discovery.<DOMAIN>, and drop.<DOMAIN> resolve to <SERVER_IP>.
   - Stop and report immediately if DNS or SSH fails.

2. Install & Provision:
   - Clone or upload this repository to the server.
   - Run the automated installer non-interactively:
     sudo DOMAIN=<DOMAIN> ADMIN_EMAIL=<ADMIN_EMAIL> ADMIN_PASS='<ADMIN_PASS>' bash scripts/install.sh
   - Do NOT invent custom ports or skip system dependencies (readpst, 7z, msgconvert, sleuthkit, tesseract-ocr, caddy).

3. Mandatory Post-Deploy Verification (ALL MUST PASS):
   - Confirm all 4 systemd services are active:
     systemctl is-active tracer-desk tracer-discovery tracer-drop caddy
   - Confirm local health endpoints return HTTP 200:
     curl -sf http://127.0.0.1:4001/health
     curl -sf http://127.0.0.1:4002/health
     curl -sf http://127.0.0.1:4003/health
   - Confirm public HTTPS + security headers are live:
     curl -sI https://discovery.<DOMAIN> | grep -iE "strict-transport-security|x-content-type-options|x-frame-options"
   - Confirm unpackers are installed:
     which readpst 7z msgconvert tsk_recover tesseract
   - Run one test backup and confirm BACKUP_OK:
     sudo /opt/tracer/scripts/backup_tracer.sh

4. Final Output:
   - Report the 3 live HTTPS URLs, the verified service statuses, the test backup path, and any warnings.
   - Never print secret tokens or JWT keys in plain text.
```

---

## Architecture Reference for AI Agents

| Service | Systemd Unit | Local Port | Web Root | Data Directory |
|---|---|---|---|---|
| **tracer Desk** | `tracer-desk.service` | `127.0.0.1:4001` | `/opt/tracer/web/ticketing` | `/data/ticketing/tickets.db` |
| **tracer Discovery** | `tracer-discovery.service` | `127.0.0.1:4002` | `/opt/tracer/web/ediscovery` | `/data/ediscovery/evidence.db` |
| **tracer Drop** | `tracer-drop.service` | `127.0.0.1:4003` | `/opt/tracer/web/drop` | `/data/transfer_staging/drops.db` |
| **Reverse Proxy / TLS** | `caddy.service` | `80 / 443` | `/etc/caddy/Caddyfile` | Auto-managed Let's Encrypt TLS |

## Guardrails for AI Maintenance & Updates
- **Frontend-only edits (`web/`):** Always run `node --check web/<app>/app.js`, bump the `?v=...` cache-bust query param in `index.html`, and sync to `/opt/tracer/web/<app>/`.
- **Rust backend edits (`crates/`):** Push to `main` and let `.github/workflows/deploy.yml` run `cargo test --workspace --all-targets`, `cargo-audit`, release build, and zero-downtime service restart.
- **Caddy edits:** Always run `sudo caddy validate --config /etc/caddy/Caddyfile` before `sudo systemctl reload caddy`.
