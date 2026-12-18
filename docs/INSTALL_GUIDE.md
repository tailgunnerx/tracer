<p align="center">
  <img src="../web/ediscovery/assets/logo-tracer-discovery.png" alt="tracer Discovery" width="240" />
</p>

<h1 align="center">Tracer eDiscovery Suite — Installation &amp; Admin Guide</h1>

<p align="center">
  <strong>Version:</strong> <code>v1.0.0</code> &nbsp;·&nbsp;
  <strong>Platform:</strong> Ubuntu 24.04 LTS (x86_64) &nbsp;·&nbsp;
  <strong>Language:</strong> English &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_HI.md">हिन्दी (Hindi)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_ZH.md">中文 (Chinese)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_BN.md">বাংলা (Bengali)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_AR.md">العربية (Arabic)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_UK.md">Українська (Ukrainian)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_FR.md">Français (French)</a>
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
sudo DOMAIN=yourdomain.com bash scripts/install.sh
```

At the end of the installation, a one-time **setup code** is printed. You can also skip the browser setup screen by passing:
- `ADMIN_EMAIL=admin@yourdomain.com ADMIN_PASS='ReplaceWithStrongPassword!'` (both required together; `ADMIN_PASS` must be at least 12 characters) to create the first administrator non-interactively.
- `DEMO=1` to enable demo accounts instead.

The installer automatically:
1. Installs all required processing tools (`readpst` for Outlook PST/OST, `7z` for archives, `msgconvert` for `.msg`, `sleuthkit` for EnCase `.E01/.L01`, `tesseract-ocr`, and `caddy`). Tracer checks for these programs at startup and logs a warning for any that are missing; the Ingest screen shows the same warning before you upload. `GET /api/system/tools` lists what is installed. Docker images include the same tools.
2. Creates an isolated `tracer` system user and `/data` vault directories.
3. Installs prebuilt binaries from `./dist/bin` (or builds them with `cargo build --release` if Rust is installed) and starts the three background services (`tracer-desk`, `tracer-discovery`, `tracer-drop`).
4. Configures hardened HTTPS security headers (HSTS, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`).
5. Enables automated daily backups (SQLite databases and job stage attachments) at **03:00 UTC** with 14-day retention in `/data/backups/`.

---

## 4. First-Time Admin Sign-In

1. Open `https://desk.yourdomain.com` in your browser.
2. If you ran the default installer, enter the **setup code** printed at the end of the installation to create your first administrator account. If you passed `ADMIN_EMAIL` and `ADMIN_PASS`, sign in with those credentials directly.
3. Open `https://discovery.yourdomain.com` and click **+ New Matter Setup** to provision your first matter vault, or open **Matter Admin → Users & Permissions** to manage accounts for attorneys, reviewers, and litigation support staff.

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
