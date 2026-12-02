#!/usr/bin/env bash
# Niuma Bot 备份恢复脚本（带 SHA-256 校验，恢复 Postgres 与 appdata 数据卷）
#
# 用法：
#   bash deploy/restore.sh --from /var/backups/niumabot/openbot-prod-20261201T030000Z --yes
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="${COMPOSE_FILE:-${SCRIPT_DIR}/docker-compose.cloud.yml}"
if [[ ! -f "${COMPOSE_FILE}" ]]; then
  COMPOSE_FILE="${SCRIPT_DIR}/docker-compose.yml"
fi
ENV_FILE="${ENV_FILE:-${SCRIPT_DIR}/.env}"
BACKUP_PATH=""
CONFIRMED="0"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --from) BACKUP_PATH="$2"; shift 2 ;;
    --env-file) ENV_FILE="$2"; shift 2 ;;
    --compose-file) COMPOSE_FILE="$2"; shift 2 ;;
    --yes) CONFIRMED="1"; shift ;;
    -h|--help)
      echo "Usage: bash deploy/restore.sh --from <backup-dir> [--env-file deploy/.env] --yes"
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "${BACKUP_PATH}" || ! -d "${BACKUP_PATH}" ]]; then
  echo "Error: --from <backup-dir> is required and must be a valid directory." >&2
  exit 1
fi
if [[ ! -f "${ENV_FILE}" ]]; then
  echo "Error: env file not found: ${ENV_FILE}" >&2
  echo "Note: ensure SECRET_KEY in ${ENV_FILE} matches the original instance so encrypted API keys remain readable." >&2
  exit 1
fi
if [[ "${CONFIRMED}" != "1" ]]; then
  echo "WARNING: This will OVERWRITE the current Postgres database and appdata volume!"
  echo "Re-run with --yes to proceed."
  exit 1
fi

# 1. 校验备份完整性
if [[ -f "${BACKUP_PATH}/SHA256SUMS" ]]; then
  echo "Verifying backup SHA-256 checksums..."
  (
    cd "${BACKUP_PATH}"
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum -c SHA256SUMS
    else
      shasum -a 256 -c SHA256SUMS
    fi
  )
fi

PROJECT_NAME="$(grep -E "^COMPOSE_PROJECT_NAME=" "${ENV_FILE}" | tail -n 1 | cut -d '=' -f 2- | tr -d '\r' || true)"
PROJECT_NAME="${PROJECT_NAME:-openbot-prod}"

echo "Stopping api and worker before restore..."
docker compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" stop api worker || true

echo "Ensuring postgres is running..."
docker compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" up -d postgres
for i in $(seq 1 20); do
  if docker compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" exec -T postgres pg_isready -U openbot >/dev/null 2>&1; then
    break
  fi
  sleep 2
done

# 2. 还原 Postgres
if [[ -f "${BACKUP_PATH}/postgres.dump" ]]; then
  echo "Restoring Postgres database..."
  docker compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" exec -T postgres \
    pg_restore -U openbot -d openbot --clean --if-exists --no-owner < "${BACKUP_PATH}/postgres.dump"
fi

# 3. 还原 appdata 数据卷
if [[ -f "${BACKUP_PATH}/appdata.tar.gz" ]]; then
  APPDATA_VOL="${PROJECT_NAME}_appdata"
  docker volume create "${APPDATA_VOL}" >/dev/null
  echo "Restoring Docker volume '${APPDATA_VOL}'..."
  docker run --rm \
    -v "${APPDATA_VOL}:/target" \
    -v "${BACKUP_PATH}:/backup:ro" \
    alpine:3.20 sh -c "rm -rf /target/* /target/.[!.]* && tar -xzf /backup/appdata.tar.gz -C /target"
fi

echo "Starting full Niuma Bot stack..."
docker compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" up -d --no-build
echo "Restore completed successfully."
