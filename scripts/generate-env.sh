#!/usr/bin/env bash
# Creates .env from .env.example with freshly generated secrets.
# Usage: bash scripts/generate-env.sh   (refuses to overwrite an existing .env)
set -euo pipefail
cd "$(dirname "$0")/.."
if [ -e .env ]; then
  echo ".env already exists; leaving it alone. Delete it first to generate a new one."
  exit 1
fi
jwt="$(openssl rand -hex 32)"
svc="$(openssl rand -hex 32)"
sed -e "s|^TRACER_JWT_SECRET=.*|TRACER_JWT_SECRET=${jwt}|" \
    -e "s|^TRACER_INTERNAL_SERVICE_KEY=.*|TRACER_INTERNAL_SERVICE_KEY=${svc}|" \
    .env.example > .env
chmod 600 .env
echo "Wrote .env with new secrets. Set your domains in it, then run: docker compose up -d"
echo "Then read the one-time setup code with: docker compose logs ticketing-gateway | grep -A3 'setup code'"
