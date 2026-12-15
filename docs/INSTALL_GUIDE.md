<p align="center">
  <img src="../web/ediscovery/assets/logo-tracer-discovery.png" alt="tracer Discovery" width="240" />
</p>

<h1 align="center">Tracer eDiscovery Suite — Installation &amp; Admin Guide</h1>

<p align="center">
  <strong>Version:</strong> <code>v1.0.0</code> &nbsp;·&nbsp;
  <strong>Platform:</strong> Ubuntu 24.04 LTS (x86_64) &nbsp;·&nbsp;
  <strong>Language:</strong> English &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_HI.md">हिन्दी (Hindi)</a>
</p>

---

Welcome to **Tracer (`v1.0.0`)**, an enterprise legal-operations and eDiscovery platform consisting of three integrated web applications:

- **tracer Desk** (`desk.<your-domain>`): Intake, legal ops ticketing, and SLA tracking
- **tracer Discovery** (`discovery.<your-domain>`): 9-stage Rust ingestion, OCR, full-text search, review, redactions, and productions
- **tracer Drop** (`drop.<your-domain>`): Secure client evidence upload & staging

---

## 1. Server Requirements

| Component | Minimum | Recommended (Production) |
|---|---|---|
| **OS** | Ubuntu 24.04 LTS (x86_64) | Ubuntu 24.04 LTS (x86_64) |
| **CPU** | 4 vCPUs | 8+ vCPUs (for parallel OCR & PST unpacking) |
| **RAM** | 8 GB | 16–32 GB |
| **Storage** | 100 GB SSD | 500 GB+ Encrypted NVMe / Block Volume (`/data`) |
| **Ports Open** | `80` (HTTP), `443` (HTTPS), `22` (SSH) | `80`, `443`, `22` (restricted to admin IPs) |

---

## 2. DNS Setup (Before Running the Installer)

Point three DNS `A` records to your server's public IP address:

- `desk.yourdomain.com` → `<SERVER_IP>`
- `discovery.yourdomain.com` → `<SERVER_IP>`
- `drop.yourdomain.com` → `<SERVER_IP>`

> **Automatic HTTPS:** Tracer uses **Caddy** to automatically obtain and renew free TLS/SSL certificates for all three domains—no manual certificate renewal is required.

---

## 3. One-Command Installation

Upload or clone the Tracer release package onto your Ubuntu server, then run:

```bash
sudo DOMAIN=yourdomain.com \
     ADMIN_EMAIL=admin@yourdomain.com \
     ADMIN_PASS='ReplaceWithStrongPassword!' \
     bash scripts/install.sh
```

The installer automatically:
1. Installs all required processing tools (`readpst` for Outlook PST/OST, `7z` for archives, `msgconvert` for `.msg`, `sleuthkit` for EnCase `.E01/.L01`, `tesseract-ocr`, and `caddy`). Tracer checks for these programs at startup and logs a warning for any that are missing; the Ingest screen shows the same warning before you upload. `GET /api/system/tools` lists what is installed. Docker images include the same tools.
2. Creates an isolated `tracer` system user and `/data` vault directories.
3. Installs and starts the three background services (`tracer-desk`, `tracer-discovery`, `tracer-drop`).
4. Configures hardened HTTPS security headers (HSTS, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`).
5. Enables automated daily SQLite backups at **03:00 UTC** with 14-day retention in `/data/backups/`.

---

## 4. First-Time Admin Sign-In

1. Open `https://discovery.yourdomain.com` in your browser.
2. Sign in with the `ADMIN_EMAIL` and `ADMIN_PASS` you set during installation.
3. Click **+ New Matter Setup** to provision your first matter vault, or open **Matter Admin → Users & Permissions** to create accounts for attorneys, reviewers, and litigation support staff.

---

## 5. Health Checks, Backups & Maintenance

- **Check service status:**
  ```bash
  sudo systemctl status tracer-desk tracer-discovery tracer-drop caddy
  ```
- **Run a manual backup at any time:**
  ```bash
  sudo /opt/tracer/scripts/backup_tracer.sh
  ```
- **View live logs:**
  ```bash
  sudo journalctl -u tracer-discovery -f
  ```
