#!/usr/bin/env bash
# Niuma Bot 生产实例自动备份脚本（Postgres + appdata + 可选云电脑工作区 + 加密 .env + 云对象存储同步）
#
# 用法：
#   bash deploy/backup.sh
#   ENV_FILE=/opt/niumabot/deploy/.env BACKUP_DIR=/var/backups/niumabot RETENTION_DAYS=14 bash deploy/backup.sh
#
# 可选异地云存储同步（按需设置任意一项环境变量即可自动上传）：
#   S3_URI=s3://my-bucket/niumabot-backups/acme        (需安装 aws cli，兼容 S3 / MinIO / 腾讯云 COS)
#   RCLONE_REMOTE=oss:my-bucket/niumabot-backups/acme  (需安装 rclone，兼容阿里云 OSS / 腾讯 COS / S3)
#   OSS_URI=oss://my-bucket/niumabot-backups/acme      (需安装阿里云 ossutil)
#   BACKUP_PASSPHRASE="strong-passphrase"              (可选：用 AES-256-CBC 加密 .env 备份)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="${COMPOSE_FILE:-${SCRIPT_DIR}/docker-compose.cloud.yml}"
if [[ ! -f "${COMPOSE_FILE}" ]]; then
  COMPOSE_FILE="${SCRIPT_DIR}/docker-compose.yml"
fi
ENV_FILE="${ENV_FILE:-${SCRIPT_DIR}/.env}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/niumabot}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
INCLUDE_WORKSPACE="${INCLUDE_WORKSPACE:-0}"

if [[ ! -f "${ENV_FILE}" ]]; then
  echo "Error: env file not found: ${ENV_FILE}" >&2
  exit 1
fi

# 读取 COMPOSE_PROJECT_NAME / SANDBOX_PREFIX（不直接 source 防止特殊字符执行）
read_env_var() {
  local key="$1"
  grep -E "^${key}=" "${ENV_FILE}" | tail -n 1 | cut -d '=' -f 2- | tr -d '\r' || true
}

PROJECT_NAME="$(read_env_var COMPOSE_PROJECT_NAME)"
PROJECT_NAME="${PROJECT_NAME:-openbot-prod}"
SANDBOX_PREFIX="$(read_env_var SANDBOX_PREFIX)"
SANDBOX_PREFIX="${SANDBOX_PREFIX:-openbot-prod-sandbox}"

STAMP="$(date -u +"%Y%m%dT%H%M%SZ")"
DEST="${BACKUP_DIR}/${PROJECT_NAME}-${STAMP}"
mkdir -p "${DEST}"
chmod 700 "${DEST}"

echo "[$(date -u +"%FT%TZ")] Starting backup for project '${PROJECT_NAME}' -> ${DEST}"

# 1. Postgres 逻辑备份（custom format，支持 pg_restore 快速还原）
echo "  -> Dumping Postgres database..."
docker compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" exec -T postgres \
  pg_dump -U openbot -Fc openbot > "${DEST}/postgres.dump"

# 2. appdata 数据卷备份（附件、Agent 工作目录等）
APPDATA_VOL="${PROJECT_NAME}_appdata"
if docker volume inspect "${APPDATA_VOL}" >/dev/null 2>&1; then
  echo "  -> Archiving Docker volume '${APPDATA_VOL}'..."
  docker run --rm \
    -v "${APPDATA_VOL}:/source:ro" \
    -v "${DEST}:/backup" \
    alpine:3.20 tar -czf /backup/appdata.tar.gz -C /source .
else
  echo "  -> Warning: volume '${APPDATA_VOL}' not found, skipping."
fi

# 3. 可选：备份所有云电脑 /workspace 卷
if [[ "${INCLUDE_WORKSPACE}" == "1" ]]; then
  WS_VOLS="$(docker volume ls -q --filter "name=${SANDBOX_PREFIX}-ws-")"
  if [[ -n "${WS_VOLS}" ]]; then
    mkdir -p "${DEST}/workspaces"
    for v in ${WS_VOLS}; do
      echo "  -> Archiving sandbox workspace volume '${v}'..."
      docker run --rm \
        -v "${v}:/source:ro" \
        -v "${DEST}/workspaces:/backup" \
        alpine:3.20 tar -czf "/backup/${v}.tar.gz" -C /source .
    done
  fi
fi

# 4. 备份 .env（包含 SECRET_KEY，强烈建议配置 BACKUP_PASSPHRASE 加密保存）
if [[ -n "${BACKUP_PASSPHRASE:-}" ]]; then
  echo "  -> Encrypting .env with AES-256-CBC (PBKDF2)..."
  openssl enc -aes-256-cbc -pbkdf2 -salt -in "${ENV_FILE}" -out "${DEST}/env.enc" -pass env:BACKUP_PASSPHRASE
else
  echo "  -> Copying .env (set BACKUP_PASSPHRASE to encrypt it)..."
  cp "${ENV_FILE}" "${DEST}/env.plain"
  chmod 600 "${DEST}/env.plain"
fi

# 5. 生成 SHA-256 校验清单
(
  cd "${DEST}"
  if command -v sha256sum >/dev/null 2>&1; then
    find . -type f ! -name 'SHA256SUMS' -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS
  else
    find . -type f ! -name 'SHA256SUMS' -print0 | sort -z | xargs -0 shasum -a 256 > SHA256SUMS
  fi
)

# 6. 可选：同步到异地对象存储
if [[ -n "${S3_URI:-}" ]] && command -v aws >/dev/null 2>&1; then
  echo "  -> Uploading to S3: ${S3_URI}/${PROJECT_NAME}-${STAMP}/"
  aws s3 cp --recursive "${DEST}" "${S3_URI%/}/${PROJECT_NAME}-${STAMP}/"
fi
if [[ -n "${RCLONE_REMOTE:-}" ]] && command -v rclone >/dev/null 2>&1; then
  echo "  -> Uploading via rclone: ${RCLONE_REMOTE}/${PROJECT_NAME}-${STAMP}"
  rclone copy "${DEST}" "${RCLONE_REMOTE%/}/${PROJECT_NAME}-${STAMP}"
fi
if [[ -n "${OSS_URI:-}" ]] && command -v ossutil >/dev/null 2>&1; then
  echo "  -> Uploading to Aliyun OSS: ${OSS_URI}/${PROJECT_NAME}-${STAMP}/"
  ossutil cp -r "${DEST}" "${OSS_URI%/}/${PROJECT_NAME}-${STAMP}/"
fi

# 7. 本地保留期清理
if [[ "${RETENTION_DAYS}" =~ ^[0-9]+$ ]] && [[ "${RETENTION_DAYS}" -gt 0 ]]; then
  find "${BACKUP_DIR}" -maxdepth 1 -mindepth 1 -type d -name "${PROJECT_NAME}-*" -mtime "+${RETENTION_DAYS}" -exec rm -rf {} +
fi

echo "[$(date -u +"%FT%TZ")] Backup completed: ${DEST}"
