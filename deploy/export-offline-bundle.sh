#!/usr/bin/env bash
# Niuma Bot 纯内网离线交付包导出脚本（在有网的打包机上运行）
# 将全部 8 个镜像（server / web / sandbox / postgres / redis / caddy / docker-socket-proxy / alpine 备份工具）
# 与部署/备份脚本、SHA-256 校验清单打包成一个可直接拷入企业内网的 .tar.gz。
#
# 示例（本地从源码构建并打包 linux/amd64）：
#   bash deploy/export-offline-bundle.sh --tag v1.0.0 --platform linux/amd64 --out-dir ./dist-offline
#
# 示例（直接拉取已构建的私有仓库镜像打包）：
#   bash deploy/export-offline-bundle.sh --registry ghcr.io/your-org --tag v1.0.0 --out-dir ./dist-offline
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

TAG="latest"
PLATFORM="linux/amd64"
REGISTRY=""
OUT_DIR="${REPO_ROOT}/dist-offline"
POSTGRES_IMAGE="postgres:17-alpine"
REDIS_IMAGE="redis:7-alpine"
CADDY_IMAGE="caddy:2-alpine"
DOCKER_PROXY_IMAGE="tecnativa/docker-socket-proxy:lts"
ALPINE_IMAGE="alpine:3.20"

usage() {
  cat <<EOF
Usage: bash deploy/export-offline-bundle.sh [options]

Options:
  --tag <version>        Image tag / bundle version (default: latest)
  --platform <os/arch>   Target Docker platform (default: linux/amd64)
  --registry <prefix>    Pull prebuilt images from registry instead of local docker build
  --out-dir <dir>        Output directory (default: ./dist-offline)
  -h, --help             Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --tag) TAG="$2"; shift 2 ;;
    --platform) PLATFORM="$2"; shift 2 ;;
    --registry) REGISTRY="${2%/}"; shift 2 ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
done

ARCH_SLUG="${PLATFORM//\//-}"
BUNDLE_NAME="niumabot-offline-${TAG}-${ARCH_SLUG}"
WORK_DIR="$(mktemp -d)"
STAGE_DIR="${WORK_DIR}/${BUNDLE_NAME}"
trap 'rm -rf "${WORK_DIR}"' EXIT

mkdir -p "${STAGE_DIR}/deploy" "${OUT_DIR}"

SERVER_LOCAL="niumabot-server:${TAG}"
WEB_LOCAL="niumabot-web:${TAG}"
SANDBOX_LOCAL="niumabot-sandbox:${TAG}"

if [[ -n "${REGISTRY}" ]]; then
  echo "Pulling prebuilt images from ${REGISTRY} (${PLATFORM})..."
  docker pull --platform "${PLATFORM}" "${REGISTRY}/niumabot-server:${TAG}"
  docker pull --platform "${PLATFORM}" "${REGISTRY}/niumabot-web:${TAG}"
  docker pull --platform "${PLATFORM}" "${REGISTRY}/niumabot-sandbox:${TAG}"
  docker tag "${REGISTRY}/niumabot-server:${TAG}" "${SERVER_LOCAL}"
  docker tag "${REGISTRY}/niumabot-web:${TAG}" "${WEB_LOCAL}"
  docker tag "${REGISTRY}/niumabot-sandbox:${TAG}" "${SANDBOX_LOCAL}"
else
  echo "Building Niuma Bot images locally for ${PLATFORM}..."
  docker build --platform "${PLATFORM}" -f "${REPO_ROOT}/apps/server/Dockerfile" -t "${SERVER_LOCAL}" "${REPO_ROOT}"
  docker build --platform "${PLATFORM}" -f "${REPO_ROOT}/apps/web/Dockerfile" -t "${WEB_LOCAL}" "${REPO_ROOT}"
  docker build --platform "${PLATFORM}" -f "${REPO_ROOT}/sandbox/Dockerfile" -t "${SANDBOX_LOCAL}" "${REPO_ROOT}/sandbox"
fi

echo "Pulling base runtime images for ${PLATFORM}..."
docker pull --platform "${PLATFORM}" "${POSTGRES_IMAGE}"
docker pull --platform "${PLATFORM}" "${REDIS_IMAGE}"
docker pull --platform "${PLATFORM}" "${CADDY_IMAGE}"
docker pull --platform "${PLATFORM}" "${DOCKER_PROXY_IMAGE}"
docker pull --platform "${PLATFORM}" "${ALPINE_IMAGE}"

echo "Exporting all 8 images to images.tar.gz (this may take a few minutes)..."
docker save \
  "${SERVER_LOCAL}" \
  "${WEB_LOCAL}" \
  "${SANDBOX_LOCAL}" \
  "${POSTGRES_IMAGE}" \
  "${REDIS_IMAGE}" \
  "${CADDY_IMAGE}" \
  "${DOCKER_PROXY_IMAGE}" \
  "${ALPINE_IMAGE}" \
  | gzip -1 > "${STAGE_DIR}/images.tar.gz"

echo "Copying deployment scripts and configuration..."
for f in \
  docker-compose.cloud.yml \
  Caddyfile \
  Caddyfile.internal \
  .env.example \
  provision-tenant.sh \
  backup.sh \
  restore.sh \
  install-offline.sh; do
  cp "${SCRIPT_DIR}/${f}" "${STAGE_DIR}/deploy/${f}"
done
chmod +x "${STAGE_DIR}/deploy/"*.sh

cat > "${STAGE_DIR}/BUNDLE-META.txt" <<EOF
bundle=${BUNDLE_NAME}
tag=${TAG}
platform=${PLATFORM}
created_at=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
server_image=${SERVER_LOCAL}
web_image=${WEB_LOCAL}
sandbox_image=${SANDBOX_LOCAL}
EOF

echo "Generating SHA256SUMS..."
(
  cd "${STAGE_DIR}"
  if command -v sha256sum >/dev/null 2>&1; then
    find . -type f ! -name 'SHA256SUMS' -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS
  else
    find . -type f ! -name 'SHA256SUMS' -print0 | sort -z | xargs -0 shasum -a 256 > SHA256SUMS
  fi
)

ARCHIVE="${OUT_DIR}/${BUNDLE_NAME}.tar.gz"
echo "Packaging ${ARCHIVE}..."
tar -czf "${ARCHIVE}" -C "${WORK_DIR}" "${BUNDLE_NAME}"

echo "Done! Offline bundle created:"
echo "  ${ARCHIVE}"
echo ""
echo "On the air-gapped target server:"
echo "  tar -xzf ${BUNDLE_NAME}.tar.gz && cd ${BUNDLE_NAME}"
echo "  bash deploy/install-offline.sh --domain ai.corp.local --license-key 'NB1....'"
