#!/usr/bin/env bash
set -euo pipefail

# Reproducible PHP 8.3 + MariaDB 12.3 compatibility & release verification runner
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

COMPOSE_FILE="tests/mariadb-12.3-docker-compose.yml"
CLEANED=0

cleanup() {
  if [[ "$CLEANED" -eq 0 ]]; then
    CLEANED=1
    rm -f api/config.php tests/.qa-php-creds.json
    docker compose -f "$COMPOSE_FILE" down -v >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

if [[ -f "api/config.php" ]]; then
  echo "ERROR: Refusing to run while api/config.php already exists." >&2
  exit 1
fi

docker compose -f "$COMPOSE_FILE" up -d --wait

cat > api/config.php <<'EOF'
<?php
return [
    'db_host' => '127.0.0.1',
    'db_port' => 3306,
    'db_name' => 'barakah_bepaar_qa',
    'db_user' => 'root',
    'db_pass' => 'qa_root_password_local',
    'db_charset' => 'utf8mb4',
];
EOF

php tests/seed_mysql_qa.php schema
php tests/check_hosting_prereqs.php
node scripts/verify-desktop-backend-compat.mjs --backend-only --existing-db-port=3306 --existing-db-pass=qa_root_password_local
echo "Reproducible MariaDB 12.3 + PHP 8.3 verification completed."

