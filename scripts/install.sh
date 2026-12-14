#!/usr/bin/env bash
# ==============================================================================
# Tracer eDiscovery Suite — One-Command Ubuntu 24.04 Installer
# Installs: tracer Desk (4001), tracer Discovery (4002), tracer Drop (4003)
# Usage: sudo DOMAIN=example.com bash scripts/install.sh
#   Then open https://desk.example.com and enter the setup code printed at the end.
# Optional, to skip the welcome screen:
#   ADMIN_EMAIL=you@example.com ADMIN_PASS='a long unique password'  creates the first administrator
#   DEMO=1                                                             turns on demo accounts instead
# ==============================================================================
set -euo pipefail

DOMAIN="${DOMAIN:-localhost}"
ADMIN_EMAIL="${ADMIN_EMAIL:-}"
ADMIN_PASS="${ADMIN_PASS:-}"
DEMO="${DEMO:-}"
INSTALL_DIR="/opt/tracer"

if { [ -n "${ADMIN_EMAIL}" ] && [ -z "${ADMIN_PASS}" ]; } || { [ -z "${ADMIN_EMAIL}" ] && [ -n "${ADMIN_PASS}" ]; }; then
  echo "ERROR: set both ADMIN_EMAIL and ADMIN_PASS, or neither (then finish setup in the browser)."
  exit 1
fi
if [ -n "${ADMIN_PASS}" ] && [ "${#ADMIN_PASS}" -lt 12 ]; then
  echo "ERROR: ADMIN_PASS must be at least 12 characters."
  exit 1
fi

DESK_BOOTSTRAP_ENV=""
if [ -n "${ADMIN_EMAIL}" ]; then
  DESK_BOOTSTRAP_ENV="Environment=TRACER_ADMIN_EMAIL=${ADMIN_EMAIL}
Environment=TRACER_ADMIN_PASSWORD=${ADMIN_PASS}"
elif [ -n "${DEMO}" ]; then
  DESK_BOOTSTRAP_ENV="Environment=TRACER_DEMO_MODE=1"
fi
DATA_DIR="/data"

echo "==> [1/6] Installing system dependencies (OCR, PST/MSG/7z/EnCase unpackers, Caddy)..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq \
  curl ca-certificates gnupg sqlite3 python3 \
  tesseract-ocr poppler-utils tesseract-ocr-eng pst-utils p7zip-full libemail-outlook-message-perl \
  sleuthkit ewf-tools debian-keyring debian-archive-keyring apt-transport-https

if ! command -v caddy >/dev/null 2>&1; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  apt-get update -qq && apt-get install -y -qq caddy
fi

echo "==> [2/6] Creating tracer service user & isolated data directories..."
id -u tracer >/dev/null 2>&1 || useradd --system --home /opt/tracer --shell /usr/sbin/nologin tracer
mkdir -p "${INSTALL_DIR}/web" "${INSTALL_DIR}/scripts" \
         "${DATA_DIR}/ediscovery" "${DATA_DIR}/ticketing" "${DATA_DIR}/transfer_staging" "${DATA_DIR}/backups"
cp -r web/* "${INSTALL_DIR}/web/"
chown -R tracer:tracer "${INSTALL_DIR}" "${DATA_DIR}"

echo "==> [3/6] Installing compiled Rust binaries..."
if [ -d "./dist/bin" ]; then
  install -m 755 ./dist/bin/ticketing-gateway /usr/local/bin/ticketing-gateway
  install -m 755 ./dist/bin/ediscovery-gateway /usr/local/bin/ediscovery-gateway
  install -m 755 ./dist/bin/transfer-gateway /usr/local/bin/transfer-gateway
elif command -v cargo >/dev/null 2>&1; then
  cargo build --release --bin ticketing-gateway --bin ediscovery-gateway --bin transfer-gateway
  install -m 755 target/release/ticketing-gateway /usr/local/bin/ticketing-gateway
  install -m 755 target/release/ediscovery-gateway /usr/local/bin/ediscovery-gateway
  install -m 755 target/release/transfer-gateway /usr/local/bin/transfer-gateway
else
  echo "ERROR: No prebuilt ./dist/bin binaries found and Rust (cargo) is not installed."
  exit 1
fi

echo "==> [4/6] Writing systemd service units..."
JWT_SECRET="$(openssl rand -hex 32)"
SVC_KEY="$(openssl rand -hex 24)"

cat <<EOF >/etc/systemd/system/tracer-desk.service
[Unit]
Description=tracer Desk (Legal Ops Ticketing)
After=network.target

[Service]
User=tracer
WorkingDirectory=${INSTALL_DIR}
Environment=TICKETING_PORT=4001
Environment=TRACER_BIND_ADDR=127.0.0.1
Environment=WEB_ROOT=${INSTALL_DIR}/web/ticketing
Environment=TICKETING_DATA_DIR=${DATA_DIR}/ticketing
Environment=TRACER_JWT_SECRET=${JWT_SECRET}
Environment=TRACER_INTERNAL_SERVICE_KEY=${SVC_KEY}
${DESK_BOOTSTRAP_ENV}
ExecStart=/usr/local/bin/ticketing-gateway
Restart=always

[Install]
WantedBy=multi-user.target
EOF

cat <<EOF >/etc/systemd/system/tracer-discovery.service
[Unit]
Description=tracer Discovery (9-Stage eDiscovery & Review)
After=network.target tracer-desk.service

[Service]
User=tracer
WorkingDirectory=${INSTALL_DIR}
Environment=EDISCOVERY_PORT=4002
Environment=TRACER_BIND_ADDR=127.0.0.1
Environment=WEB_ROOT=${INSTALL_DIR}/web/ediscovery
Environment=EDISCOVERY_DATA_DIR=${DATA_DIR}/ediscovery
Environment=TRANSFER_DATA_DIR=${DATA_DIR}/transfer_staging
Environment=DESK_INTERNAL_URL=http://127.0.0.1:4001
Environment=TRACER_JWT_SECRET=${JWT_SECRET}
Environment=TRACER_INTERNAL_SERVICE_KEY=${SVC_KEY}
ExecStart=/usr/local/bin/ediscovery-gateway
Restart=always

[Install]
WantedBy=multi-user.target
EOF

cat <<EOF >/etc/systemd/system/tracer-drop.service
[Unit]
Description=tracer Drop (Secure Evidence Transfer)
After=network.target

[Service]
User=tracer
WorkingDirectory=${INSTALL_DIR}
Environment=TRANSFER_PORT=4003
Environment=TRACER_BIND_ADDR=127.0.0.1
Environment=WEB_ROOT=${INSTALL_DIR}/web/drop
Environment=TRANSFER_DATA_DIR=${DATA_DIR}/transfer_staging
Environment=TRACER_JWT_SECRET=${JWT_SECRET}
Environment=TRACER_INTERNAL_SERVICE_KEY=${SVC_KEY}
ExecStart=/usr/local/bin/transfer-gateway
Restart=always

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now tracer-desk tracer-discovery tracer-drop

echo "==> [5/6] Configuring hardened Caddy HTTPS reverse proxy..."
cat <<EOF >/etc/caddy/Caddyfile
(security_headers) {
    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains; preload"
        X-Content-Type-Options "nosniff"
        X-Frame-Options "SAMEORIGIN"
        Referrer-Policy "strict-origin-when-cross-origin"
        Permissions-Policy "geolocation=(), microphone=(), camera=()"
        -Server
    }
}

desk.${DOMAIN} {
    import security_headers
    encode zstd gzip
    reverse_proxy 127.0.0.1:4001
}

discovery.${DOMAIN} {
    import security_headers
    encode zstd gzip
    reverse_proxy 127.0.0.1:4002
}

drop.${DOMAIN} {
    import security_headers
    encode zstd gzip
    reverse_proxy 127.0.0.1:4003
}
EOF
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy

echo "==> [6/6] Enabling automated daily SQLite backups (03:00 UTC, 14-day retention)..."
cat <<'EOF' >${INSTALL_DIR}/scripts/backup_tracer.sh
#!/usr/bin/env bash
set -euo pipefail
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
OUT_DIR="/data/backups/${STAMP}"
mkdir -p "${OUT_DIR}"
for db in /data/ediscovery/evidence.db /data/ticketing/tickets.db /data/transfer_staging/drops.db; do
  if [ -f "$db" ]; then
    base=$(basename "$db")
    python3 -c "import sqlite3; src=sqlite3.connect('$db'); dst=sqlite3.connect('${OUT_DIR}/${base}'); src.backup(dst); dst.close(); src.close()"
    gzip -f "${OUT_DIR}/${base}"
  fi
done
# Job stage attachments are immutable files named by their SHA-256. Hard links
# snapshot them without using extra disk space for files kept from day to day.
if [ -d /data/ticketing/attachments ]; then
  cp -al /data/ticketing/attachments "${OUT_DIR}/ticketing-attachments"
fi
find /data/backups -maxdepth 1 -mindepth 1 -type d -mtime +14 -exec rm -rf {} +
EOF
chmod +x ${INSTALL_DIR}/scripts/backup_tracer.sh
echo "0 3 * * * root ${INSTALL_DIR}/scripts/backup_tracer.sh >> /var/log/tracer-backup.log 2>&1" >/etc/cron.d/tracer-daily-backup
chmod 644 /etc/cron.d/tracer-daily-backup

echo ""
echo "=================================================================="
echo " Tracer Suite Installed Successfully!"
echo "  - tracer Desk:      https://desk.${DOMAIN}"
echo "  - tracer Discovery: https://discovery.${DOMAIN}"
echo "  - tracer Drop:      https://drop.${DOMAIN}"
if [ -n "${ADMIN_EMAIL}" ]; then
  echo "  - Administrator:    ${ADMIN_EMAIL} (sign in at tracer Desk)"
elif [ -n "${DEMO}" ]; then
  echo "  - Demo mode is on:  sample accounts are listed on the login pages."
  echo "    Switch to real use in Discovery > Super Admin Panel before loading real data."
else
  sleep 3
  SETUP_CODE="$(journalctl -u tracer-desk --no-pager -n 200 2>/dev/null | grep -oE '\b[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}\b' | tail -1 || true)"
  echo "  - Finish setup:     open https://desk.${DOMAIN} and enter setup code ${SETUP_CODE:-<see below>}"
  echo "    (to see the code again: journalctl -u tracer-desk | grep -A3 'setup code')"
fi
echo "  - Locked out?       sudo -u tracer TICKETING_DATA_DIR=${DATA_DIR}/ticketing ticketing-gateway --reset-admin you@example.com"
echo "=================================================================="
