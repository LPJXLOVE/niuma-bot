#!/usr/bin/env bash
set -euo pipefail
umask 077

usage() {
  cat <<'EOF'
Usage:
  bash deploy/setup-cloudflare-webhooks.sh <hostname> [options]

Configure Cloudflare Zero Trust so external webhooks (/api/webhooks/*) reach your
local Niuma Bot while keeping the main site protected by Cloudflare Access.

All external callbacks (Routine webhooks, WeCom, Feishu, and future channels)
share the single prefix /api/webhooks/*, so only ONE Bypass rule is needed.

Options:
  --account-id <id>   Cloudflare Account ID (default: parsed from data/mobile-tunnel/token)
  --tunnel-id <id>    Cloudflare Tunnel ID  (default: parsed from data/mobile-tunnel/token)
  --origin <url>      Local origin service  (default: http://127.0.0.1:3080)
  --app-name <name>   Access application name (default: OpenBot Webhooks Bypass)
  --include-legacy    Also bypass legacy paths (/api/hooks/*, /api/wecom/callback/*, /api/feishu/events/*)
  --dry-run           Preview changes without modifying Cloudflare
  --verify-only       Only verify public webhook reachability (no API token needed)
  -h, --help          Show this help

API Token permissions required (unless --verify-only):
  Account -> Access: Apps and Policies -> Edit
  Account -> Cloudflare Tunnel         -> Edit

Pass the token via CLOUDFLARE_API_TOKEN env var, or paste it when prompted (hidden).
EOF
}

fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }

hostname=''
account_id=''
tunnel_id=''
origin='http://127.0.0.1:3080'
app_name='OpenBot Webhooks Bypass'
include_legacy=0
dry_run=0
verify_only=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --account-id) account_id=${2:-}; shift 2 ;;
    --tunnel-id) tunnel_id=${2:-}; shift 2 ;;
    --origin) origin=${2:-}; shift 2 ;;
    --app-name) app_name=${2:-}; shift 2 ;;
    --include-legacy) include_legacy=1; shift ;;
    --dry-run) dry_run=1; shift ;;
    --verify-only) verify_only=1; shift ;;
    -*) fail "Unknown option: $1 (run with --help)" ;;
    *)
      [[ -z "$hostname" ]] || fail "Unexpected argument: $1"
      hostname=$1
      shift
      ;;
  esac
done

[[ "$hostname" =~ ^([a-z0-9][a-z0-9-]*\.)+[a-z][a-z0-9-]+$ ]] || {
  usage >&2
  exit 1
}

cd "$(dirname "$0")/.."
command -v node >/dev/null || fail "Install Node.js first."
command -v curl >/dev/null || fail "Install curl first."

verify_webhooks() {
  local host=$1 retries=${2:-1}
  local attempt=1
  while (( attempt <= retries )); do
    local routines_code wecom_code feishu_code health_code
    routines_code=$(curl -sS -m 10 -o /dev/null -w '%{http_code}' -X POST \
      -H 'Content-Type: application/json' -d '{}' \
      "https://${host}/api/webhooks/routines/test" || echo '000')
    wecom_code=$(curl -sS -m 10 -o /dev/null -w '%{http_code}' \
      "https://${host}/api/webhooks/wecom/test" || echo '000')
    feishu_code=$(curl -sS -m 10 -o /dev/null -w '%{http_code}' -X POST \
      -H 'Content-Type: application/json' -d '{}' \
      "https://${host}/api/webhooks/feishu/test" || echo '000')
    health_code=$(curl -sS -m 10 -o /dev/null -w '%{http_code}' \
      "https://${host}/api/health" || echo '000')

    if [[ "$routines_code" == "401" && "$wecom_code" == "404" && "$feishu_code" == "404" ]]; then
      printf '\nWebhook verification PASSED for https://%s\n' "$host"
      printf '  POST /api/webhooks/routines/test -> HTTP %s (reached API, key check active)\n' "$routines_code"
      printf '  GET  /api/webhooks/wecom/test    -> HTTP %s (reached API)\n' "$wecom_code"
      printf '  POST /api/webhooks/feishu/test   -> HTTP %s (reached API)\n' "$feishu_code"
      if [[ "$health_code" == "302" ]]; then
        printf '  GET  /api/health                 -> HTTP %s (main site still protected by Access)\n' "$health_code"
      else
        printf '  GET  /api/health                 -> HTTP %s (note: expected 302 if main site uses Access)\n' "$health_code"
      fi
      return 0
    fi

    if (( attempt < retries )); then
      sleep 2
    else
      printf '\nWebhook verification FAILED for https://%s\n' "$host" >&2
      printf '  POST /api/webhooks/routines/test -> HTTP %s (expected 401)\n' "$routines_code" >&2
      printf '  GET  /api/webhooks/wecom/test    -> HTTP %s (expected 404)\n' "$wecom_code" >&2
      printf '  POST /api/webhooks/feishu/test   -> HTTP %s (expected 404)\n' "$feishu_code" >&2
      printf '  GET  /api/health                 -> HTTP %s\n' "$health_code" >&2
      if [[ "$routines_code" == "302" || "$wecom_code" == "302" || "$feishu_code" == "302" ]]; then
        printf 'Hint: HTTP 302 means Cloudflare Edge Access is still intercepting /api/webhooks/*.\n' >&2
      elif [[ "$routines_code" == "403" || "$wecom_code" == "403" || "$feishu_code" == "403" ]]; then
        printf 'Hint: HTTP 403 means cloudflared AccessJWTValidator rejected the request; disable "Protect with Access" on the loopback Tunnel route or place ^/api/webhooks/.* above it.\n' >&2
      fi
      return 1
    fi
    attempt=$((attempt + 1))
  done
}

if (( verify_only )); then
  verify_webhooks "$hostname" 1
  exit $?
fi

# Auto-detect account_id and tunnel_id from saved tunnel token if not provided
saved_token="$PWD/data/mobile-tunnel/token"
if [[ ( -z "$account_id" || -z "$tunnel_id" ) && -f "$saved_token" ]]; then
  parsed=$(node - "$saved_token" <<'JS'
const fs = require('node:fs');
const raw = fs.readFileSync(process.argv[2], 'utf8').trim().split(/\s+/).pop() || '';
try {
  const obj = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
  console.log((obj.a || '') + ' ' + (obj.t || ''));
} catch {
  console.log(' ');
}
JS
  )
  read -r parsed_account parsed_tunnel <<< "$parsed"
  account_id=${account_id:-$parsed_account}
  tunnel_id=${tunnel_id:-$parsed_tunnel}
fi

[[ -n "$account_id" ]] || fail "Could not detect Account ID. Pass --account-id <id> or save your tunnel token in data/mobile-tunnel/token."
[[ -n "$tunnel_id" ]] || fail "Could not detect Tunnel ID. Pass --tunnel-id <id> or save your tunnel token in data/mobile-tunnel/token."

api_token=${CLOUDFLARE_API_TOKEN:-}
if [[ -z "$api_token" ]]; then
  printf 'Paste Cloudflare API Token (needs Access: Apps & Policies Edit + Cloudflare Tunnel Edit, input hidden): ' >&2
  terminal_state=$(stty -g < /dev/tty) || fail "Set CLOUDFLARE_API_TOKEN or run from an interactive terminal."
  stty -echo < /dev/tty
  IFS= read -r api_token < /dev/tty || { stty "$terminal_state" < /dev/tty || true; fail "Could not read API token."; }
  stty "$terminal_state" < /dev/tty
  printf '\n' >&2
fi
api_token=$(printf '%s' "$api_token" | tr -d '[:space:]')
[[ -n "$api_token" ]] || fail "Cloudflare API Token cannot be empty."

CF_API_TOKEN="$api_token" \
CF_ACCOUNT_ID="$account_id" \
CF_TUNNEL_ID="$tunnel_id" \
CF_HOSTNAME="$hostname" \
CF_ORIGIN="$origin" \
CF_APP_NAME="$app_name" \
CF_INCLUDE_LEGACY="$include_legacy" \
CF_DRY_RUN="$dry_run" \
node <<'JS'
const token = process.env.CF_API_TOKEN;
const accountId = process.env.CF_ACCOUNT_ID;
const tunnelId = process.env.CF_TUNNEL_ID;
const hostname = process.env.CF_HOSTNAME;
const origin = process.env.CF_ORIGIN;
const appName = process.env.CF_APP_NAME;
const includeLegacy = process.env.CF_INCLUDE_LEGACY === '1';
const dryRun = process.env.CF_DRY_RUN === '1';

const BASE = `https://api.cloudflare.com/client/v4/accounts/${accountId}`;
const WEBHOOK_DOMAINS = [
  `${hostname}/api/webhooks/*`,
  ...(includeLegacy
    ? [
        `${hostname}/api/hooks/*`,
        `${hostname}/api/wecom/callback/*`,
        `${hostname}/api/feishu/events/*`,
      ]
    : []),
];
const WEBHOOK_REGEX_PATHS = [
  '^/api/webhooks/.*',
  ...(includeLegacy
    ? [
        '^/api/hooks/.*',
        '^/api/wecom/callback/.*',
        '^/api/feishu/events/.*',
      ]
    : []),
];

async function cf(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    const detail = (data.errors || []).map((e) => `${e.code ?? ''} ${e.message ?? ''}`.trim()).join('; ') || res.statusText;
    throw new Error(`Cloudflare API ${method} ${path} failed (HTTP ${res.status}): ${detail}`);
  }
  return data.result;
}

(async () => {
  console.log(`Target: https://${hostname} (account=${accountId}, tunnel=${tunnelId})`);

  // 1. Ensure Self-hosted Access Application with Bypass policy
  const apps = await cf('GET', '/access/apps?per_page=100');
  const existingApp = (apps || []).find(
    (a) =>
      a.type === 'self_hosted' &&
      (a.name === appName ||
        (Array.isArray(a.self_hosted_domains) &&
          a.self_hosted_domains.includes(`${hostname}/api/webhooks/*`)))
  );

  let appId;
  if (!existingApp) {
    const payload = {
      name: appName,
      type: 'self_hosted',
      domain: WEBHOOK_DOMAINS[0],
      self_hosted_domains: WEBHOOK_DOMAINS,
      app_launcher_visible: false,
      session_duration: '24h',
    };
    if (dryRun) {
      console.log('[dry-run] Would create Access Application:', JSON.stringify(payload, null, 2));
    } else {
      const created = await cf('POST', '/access/apps', payload);
      appId = created.id;
      console.log(`Created Access Application "${appName}" (id=${appId})`);
    }
  } else {
    appId = existingApp.id;
    const currentDomains = Array.isArray(existingApp.self_hosted_domains)
      ? existingApp.self_hosted_domains
      : existingApp.domain
        ? [existingApp.domain]
        : [];
    const mergedDomains = Array.from(new Set([...currentDomains, ...WEBHOOK_DOMAINS]));
    if (mergedDomains.length !== currentDomains.length) {
      const payload = {
        ...existingApp,
        domain: existingApp.domain || WEBHOOK_DOMAINS[0],
        self_hosted_domains: mergedDomains,
      };
      if (dryRun) {
        console.log(`[dry-run] Would update Access Application "${existingApp.name}" (id=${appId}) domains:`, mergedDomains);
      } else {
        await cf('PUT', `/access/apps/${appId}`, payload);
        console.log(`Updated Access Application "${existingApp.name}" (id=${appId}) with webhook paths`);
      }
    } else {
      console.log(`Access Application "${existingApp.name}" (id=${appId}) already covers all webhook paths`);
    }
  }

  if (appId) {
    const policies = await cf('GET', `/access/apps/${appId}/policies`);
    const hasBypass = (policies || []).some(
      (p) =>
        p.decision === 'bypass' &&
        Array.isArray(p.include) &&
        p.include.some((rule) => rule && Object.prototype.hasOwnProperty.call(rule, 'everyone'))
    );
    if (!hasBypass) {
      const policyPayload = {
        name: appName,
        decision: 'bypass',
        include: [{ everyone: {} }],
      };
      if (dryRun) {
        console.log('[dry-run] Would create Bypass/Everyone policy on Access Application:', appId);
      } else {
        await cf('POST', `/access/apps/${appId}/policies`, policyPayload);
        console.log(`Added "Bypass -> Everyone" policy to Access Application ${appId}`);
      }
    } else {
      console.log(`Access Application ${appId} already has a "Bypass -> Everyone" policy`);
    }
  } else if (dryRun) {
    console.log('[dry-run] Would attach "Bypass -> Everyone" policy to the new Access Application');
  }

  // 2. Only add Tunnel path routes if the catch-all route has Protect with Access (AccessJWTValidator) enabled
  const currentCfgResp = await cf('GET', `/cfd_tunnel/${tunnelId}/configurations`);
  const currentConfig = currentCfgResp?.config || {};
  const existingIngress = Array.isArray(currentConfig.ingress) ? currentConfig.ingress : [];

  const catchAllRule = existingIngress.find((rule) => rule.hostname === hostname && !rule.path);
  const catchAllRequiresJwt = Boolean(catchAllRule?.originRequest?.access?.required);

  if (!catchAllRequiresJwt) {
    console.log('Tunnel catch-all route does not enforce local Access JWT validation; no extra Tunnel path rules needed');
    return;
  }

  const desiredRules = WEBHOOK_REGEX_PATHS.map((path) => ({
    hostname,
    path,
    service: origin,
  }));
  const desiredSet = new Set(WEBHOOK_REGEX_PATHS);

  const filtered = existingIngress.filter(
    (rule) => !(rule.hostname === hostname && rule.path && desiredSet.has(rule.path))
  );

  let insertIdx = filtered.findIndex((rule) => rule.hostname === hostname && !rule.path);
  if (insertIdx === -1) insertIdx = filtered.findIndex((rule) => !rule.hostname);
  if (insertIdx === -1) insertIdx = filtered.length;

  const nextIngress = [
    ...filtered.slice(0, insertIdx),
    ...desiredRules,
    ...filtered.slice(insertIdx),
  ];

  if (nextIngress.length === 0 || nextIngress[nextIngress.length - 1].hostname) {
    nextIngress.push({ service: 'http_status:404' });
  }

  if (JSON.stringify(existingIngress) === JSON.stringify(nextIngress)) {
    console.log('Tunnel ingress routes are already up to date');
  } else if (dryRun) {
    console.log('[dry-run] Would update Tunnel ingress to:', JSON.stringify(nextIngress, null, 2));
  } else {
    await cf('PUT', `/cfd_tunnel/${tunnelId}/configurations`, {
      config: { ...currentConfig, ingress: nextIngress },
    });
    console.log(`Updated Tunnel ${tunnelId} ingress routes (${desiredRules.length} webhook path(s) placed before catch-all)`);
  }
})().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
JS

if (( dry_run )); then
  printf '\nDry run complete. No changes were made.\n'
  exit 0
fi

printf '\nWaiting for Cloudflare edge & cloudflared to apply changes...\n'
verify_webhooks "$hostname" 6
