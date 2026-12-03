#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }
hostname=${1:-}
[[ "$hostname" =~ ^([a-z0-9][a-z0-9-]*\.)+[a-z][a-z0-9-]+$ ]] ||
  fail "Usage: bash deploy/start-mobile-tunnel.sh <Cloudflare hostname>"

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) arch=arm64 ;;
  Darwin-x86_64) arch=amd64 ;;
  *) fail "This launcher supports Apple Silicon and Intel Macs." ;;
esac

cd "$(dirname "$0")/.."
command -v node >/dev/null && command -v npm >/dev/null || fail "Install Node.js and npm first."
for port in 3001 3080 3090; do
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN -t >/dev/null; then
    fail "Port $port is already in use. Stop the process using it before starting the tunnel."
  fi
done

probe() { curl --noproxy '*' --fail --silent --max-time 2 "$@" >/dev/null; }
probe http://127.0.0.1:4000/api/health || fail "The Niuma Bot API is unavailable at 127.0.0.1:4000. Start your local Niuma Bot services first."

bin_dir="$PWD/data/mobile-tunnel/bin"
mkdir -p "$bin_dir"
temp_dir=$(mktemp -d "${TMPDIR:-/tmp}/openbot-tunnel.XXXXXXXX")
pids=()
terminal_state=''
cleanup() {
  local pid
  if [[ -n "$terminal_state" ]]; then stty "$terminal_state" < /dev/tty || true; fi
  for pid in ${pids[@]+"${pids[@]}"}; do kill "$pid" 2>/dev/null || true; done
  for pid in ${pids[@]+"${pids[@]}"}; do wait "$pid" 2>/dev/null || true; done
  rm -rf -- "$temp_dir"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

download() {
  local program=$1 repo=$2 pattern=$3 target="$bin_dir/$1"
  if command -v "$program" >/dev/null; then return; fi
  if [[ -x "$target" ]]; then return; fi
  printf 'Downloading %s from its official GitHub release…\n' "$program"
  curl --fail --silent --show-error --max-time 30 \
    "https://api.github.com/repos/$repo/releases/latest" > "$temp_dir/release.json"

  local asset url digest actual
  asset=$(node - "$temp_dir/release.json" "$pattern" "$repo" <<'JS'
const fs = require('node:fs');
const release = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const asset = release.assets?.find((entry) => new RegExp(process.argv[3]).test(entry.name));
if (!asset || !/^sha256:[a-f0-9]{64}$/.test(asset.digest ?? '') ||
    !asset.browser_download_url?.startsWith(`https://github.com/${process.argv[4]}/releases/download/`)) {
  console.error('The release does not provide a matching asset with a SHA-256 digest.');
  process.exit(1);
}
console.log(asset.browser_download_url + ' ' + asset.digest.slice(7));
JS
  )
  read -r url digest <<< "$asset"
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --max-time 180 \
    "$url" -o "$temp_dir/$program.tar.gz"
  actual=$(shasum -a 256 "$temp_dir/$program.tar.gz")
  [[ "${actual%% *}" == "$digest" ]] || fail "The downloaded $program archive failed SHA-256 validation."
  tar -xOzf "$temp_dir/$program.tar.gz" "$program" > "$temp_dir/$program"
  install -m 700 "$temp_dir/$program" "$target"
}

download caddy caddyserver/caddy "^caddy_[0-9.]+_mac_${arch}\\.tar\\.gz$"
download cloudflared cloudflare/cloudflared "^cloudflared-darwin-${arch}\\.tgz$"
export PATH="$bin_dir:$PATH"
export OPENBOT_TUNNEL_HOST="$hostname"

saved_token="$PWD/data/mobile-tunnel/token"
if [[ -f "$saved_token" ]]; then
  # Unattended mode (launchd): read the saved token, never prompt.
  token=$(tr -d '[:space:]' < "$saved_token"); token="${token##* }"
else
  printf 'Paste the tunnel token or Cloudflare install command (input hidden)\n' >&2
  terminal_state=$(stty -g < /dev/tty) || fail "Run this command from an interactive Mac terminal."
  stty -echo < /dev/tty
  IFS= read -r tunnel_input < /dev/tty || fail "Could not read the tunnel token from the terminal."
  stty "$terminal_state" < /dev/tty
  terminal_state=''
  printf '\n' >&2
  token="${tunnel_input##* }"
  unset tunnel_input
fi
[[ "$token" =~ ^eyJ[A-Za-z0-9_+/=-]+$ ]] || fail "Expected the token from Cloudflare's macOS connector command."
printf '%s\n' "$token" > "$temp_dir/tunnel.token"
unset token

NEXT_PUBLIC_API_URL='' npm run build -w @openbot/web -- --webpack
web_dir="$PWD/apps/web/.next/standalone/apps/web"
cp -R apps/web/.next/static "$web_dir/.next/"
cp -R apps/web/public "$web_dir/"
caddy validate --config deploy/Caddyfile.local-tunnel --adapter caddyfile

wait_ready() {
  local label=$1 pid=$2 url=$3 attempts=$4 attempt
  shift 4
  for ((attempt=0; attempt<attempts; attempt++)); do
    kill -0 "$pid" 2>/dev/null || fail "$label exited before it was ready. See the logs above."
    if probe "$@" "$url"; then return; fi
    sleep 1
  done
  fail "$label did not become ready. See the logs above."
}

HOSTNAME=127.0.0.1 PORT=3001 node "$web_dir/server.js" &
pids+=("$!")
wait_ready 'Niuma Bot web' "$!" http://127.0.0.1:3001/manifest.webmanifest 20
caddy run --config deploy/Caddyfile.local-tunnel --adapter caddyfile &
pids+=("$!")
wait_ready 'Caddy' "$!" http://127.0.0.1:3080/api/health 10 -H "Host: $hostname"
probe -H "Host: $hostname" http://127.0.0.1:3080/manifest.webmanifest ||
  fail "Caddy could not reach the Niuma Bot web process."

cloudflared tunnel --protocol http2 --no-autoupdate --metrics 127.0.0.1:3090 run --token-file "$temp_dir/tunnel.token" &
pids+=("$!")
wait_ready 'Cloudflare connector' "$!" http://127.0.0.1:3090/ready 60
rm -f -- "$temp_dir/tunnel.token"
printf 'Tunnel connected. Open https://%s on your phone. Keep this terminal open.\n' "$hostname"

# Non-blocking public webhook self-check so Access/Tunnel misconfiguration surfaces immediately.
webhook_status=$(curl -sS -m 5 -o /dev/null -w '%{http_code}' -X POST \
  -H 'Content-Type: application/json' -d '{}' \
  "https://${hostname}/api/webhooks/routines/test" 2>/dev/null || echo '000')
case "$webhook_status" in
  401)
    printf 'Public webhooks (/api/webhooks/*) are reachable.\n'
    ;;
  302)
    printf 'Note: Public webhooks returned HTTP 302 (blocked by Cloudflare Access). To enable webhooks, run:\n  bash deploy/setup-cloudflare-webhooks.sh %s\n' "$hostname" >&2
    ;;
  403)
    printf 'Note: Public webhooks returned HTTP 403 (likely blocked by Tunnel "Protect with Access"). Run:\n  bash deploy/setup-cloudflare-webhooks.sh %s\n' "$hostname" >&2
    ;;
  *)
    printf 'Note: Public webhook check returned HTTP %s. Verify with:\n  bash deploy/setup-cloudflare-webhooks.sh %s --verify-only\n' "$webhook_status" "$hostname" >&2
    ;;
esac

while true; do
  for pid in "${pids[@]}"; do
    kill -0 "$pid" 2>/dev/null || fail "A mobile access process exited. See the logs above."
  done
  sleep 2
done
