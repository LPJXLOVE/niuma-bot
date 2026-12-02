#!/usr/bin/env bash
# Niuma Bot 纯内网离线一键安装脚本（在客户内网服务器解压离线包后运行）
#
# 用法：
#   bash deploy/install-offline.sh --domain ai.corp.local --license-key "NB1...." --brand-name "星辰 AI 助手" --hide-powered-by
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUNDLE_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
IMAGES_ARCHIVE="${BUNDLE_ROOT}/images.tar.gz"

SKIP_VERIFY="0"
SKIP_LOAD="0"
TAG="latest"
TLS_MODE="internal"
FORWARD_ARGS=()

if [[ -f "${BUNDLE_ROOT}/BUNDLE-META.txt" ]]; then
  META_TAG="$(grep -E '^tag=' "${BUNDLE_ROOT}/BUNDLE-META.txt" | head -n 1 | cut -d '=' -f 2- || true)"
  if [[ -n "${META_TAG}" ]]; then
    TAG="${META_TAG}"
  fi
fi

usage() {
  cat <<EOF
Usage: bash deploy/install-offline.sh --domain <fqdn> [options]

Offline-specific options:
  --skip-verify                 Skip SHA256SUMS integrity verification
  --skip-load                   Skip docker load (if images were already loaded)
  --tls-mode <internal|public>  Default: internal (uses Caddyfile.internal for air-gapped intranet)

All other flags (--domain, --tenant, --license-key, --license-public-key, --brand-name,
--brand-logo, --brand-favicon, --brand-subtitle, --brand-support, --hide-powered-by,
--worker-concurrency, --env-file, --no-start, --force) are forwarded to provision-tenant.sh.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-verify) SKIP_VERIFY="1"; shift ;;
    --skip-load) SKIP_LOAD="1"; shift ;;
    --tls-mode) TLS_MODE="$2"; shift 2 ;;
    --tag) TAG="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) FORWARD_ARGS+=("$1"); shift ;;
  esac
done

if [[ ! -f "${IMAGES_ARCHIVE}" && "${SKIP_LOAD}" != "1" ]]; then
  echo "Error: ${IMAGES_ARCHIVE} not found. Run this script from an extracted offline bundle." >&2
  exit 1
fi

if [[ "${SKIP_VERIFY}" != "1" && -f "${BUNDLE_ROOT}/SHA256SUMS" ]]; then
  echo "[1/3] Verifying offline bundle integrity (SHA256SUMS)..."
  (
    cd "${BUNDLE_ROOT}"
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum -c SHA256SUMS
    else
      shasum -a 256 -c SHA256SUMS
    fi
  )
fi

if [[ "${SKIP_LOAD}" != "1" ]]; then
  echo "[2/3] Loading Docker images from ${IMAGES_ARCHIVE}..."
  gzip -dc "${IMAGES_ARCHIVE}" | docker load
fi

echo "[3/3] Provisioning and starting Niuma Bot (offline tag: ${TAG}, TLS: ${TLS_MODE})..."
exec bash "${SCRIPT_DIR}/provision-tenant.sh" \
  --tag "${TAG}" \
  --tls-mode "${TLS_MODE}" \
  --skip-pull \
  "${FORWARD_ARGS[@]}"
