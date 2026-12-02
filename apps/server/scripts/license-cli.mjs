#!/usr/bin/env node
/**
 * Niuma Bot 商业许可证离线签发与验签 CLI（纯 Node 内置 crypto，无外部依赖）
 *
 * 用法：
 *   # 1. 生成 Ed25519 公私钥（私钥严禁提交到 git）
 *   npm run license -w @openbot/server -- keygen --out-dir ./private-keys
 *
 *   # 2. 签发企业白标商业许可证
 *   npm run license -w @openbot/server -- sign \
 *     --private-key ./private-keys/license-private.pem \
 *     --customer "示例科技有限公司" \
 *     --edition enterprise \
 *     --features commercial_waiver,white_label,priority_sla \
 *     --days 365
 *
 *   # 3. 离线校验许可证
 *   npm run license -w @openbot/server -- verify \
 *     --public-key ./private-keys/license-public.pem \
 *     --token "NB1...."
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const PREFIX = 'NB1';

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) {
      flags[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (rest[i + 1] && !rest[i + 1].startsWith('--')) {
      flags[a.slice(2)] = rest[++i];
    } else {
      flags[a.slice(2)] = 'true';
    }
  }
  return { cmd, flags };
}

function readKeyMaterial(val) {
  if (!val) return '';
  if (fs.existsSync(val)) return fs.readFileSync(val, 'utf8');
  return val.replace(/\\n/g, '\n');
}

function usage() {
  console.log(`Niuma Bot Offline License CLI (Ed25519 / NB1)

Commands:
  keygen [--out-dir <dir>]
      Generate a new Ed25519 keypair (SPKI public key + PKCS8 private key).

  sign --private-key <path|pem> --customer <name> [options]
      --id <license-id>             Default: lic_<timestamp>
      --edition <edition>           managed_cloud | enterprise | oem (default: enterprise)
      --features <csv>              commercial_waiver,white_label,sso,custom_workflows,priority_sla
                                    Default: commercial_waiver,white_label
      --days <n>                    Validity in days from now (default: 365)
      --expires <ISO8601>           Explicit expiry timestamp (overrides --days)
      --perpetual                   No expiry (expiresAt: null)
      --max-teams <n>               Optional team limit metadata
      --max-seats <n>               Optional seat limit metadata
      --notes <text>                Optional contract note

  verify --public-key <path|pem> --token <NB1...>
      Verify an NB1 license token offline and print decoded payload.
`);
}

const { cmd, flags } = parseArgs(process.argv.slice(2));

if (!cmd || cmd === 'help' || flags.help) {
  usage();
  process.exit(0);
}

if (cmd === 'keygen') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  if (flags['out-dir']) {
    const dir = path.resolve(flags['out-dir']);
    fs.mkdirSync(dir, { recursive: true });
    const pubPath = path.join(dir, 'license-public.pem');
    const privPath = path.join(dir, 'license-private.pem');
    fs.writeFileSync(pubPath, pubPem, { mode: 0o644 });
    fs.writeFileSync(privPath, privPem, { mode: 0o600 });
    console.log(`Public key saved:  ${pubPath}`);
    console.log(`Private key saved: ${privPath} (KEEP SECRET - NEVER COMMIT TO GIT)`);
  } else {
    console.log('# --- PUBLIC KEY (set as LICENSE_PUBLIC_KEY or DEFAULT_LICENSE_PUBLIC_KEY) ---');
    console.log(pubPem.trim());
    console.log('\n# --- PRIVATE KEY (KEEP SECRET - NEVER COMMIT TO GIT) ---');
    console.log(privPem.trim());
  }
  process.exit(0);
}

if (cmd === 'sign') {
  const privPem = readKeyMaterial(flags['private-key'] || process.env.LICENSE_PRIVATE_KEY);
  if (!privPem) {
    console.error('Error: missing --private-key (or LICENSE_PRIVATE_KEY env)');
    process.exit(1);
  }
  const customer = (flags.customer || '').trim();
  if (!customer) {
    console.error('Error: missing --customer "<company name>"');
    process.exit(1);
  }
  const edition = flags.edition || 'enterprise';
  if (!['managed_cloud', 'enterprise', 'oem'].includes(edition)) {
    console.error(`Error: invalid --edition "${edition}" (use managed_cloud | enterprise | oem)`);
    process.exit(1);
  }
  const allowedFeatures = new Set(['commercial_waiver', 'white_label', 'sso', 'custom_workflows', 'priority_sla']);
  const features = (flags.features || 'commercial_waiver,white_label')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const f of features) {
    if (!allowedFeatures.has(f)) {
      console.error(`Error: unknown feature "${f}"`);
      process.exit(1);
    }
  }
  const now = new Date();
  let expiresAt = null;
  if (flags.perpetual !== 'true') {
    if (flags.expires) {
      const d = new Date(flags.expires);
      if (Number.isNaN(d.getTime())) {
        console.error('Error: invalid --expires ISO timestamp');
        process.exit(1);
      }
      expiresAt = d.toISOString();
    } else {
      const days = Number(flags.days || 365);
      if (!Number.isFinite(days) || days <= 0) {
        console.error('Error: --days must be a positive number');
        process.exit(1);
      }
      expiresAt = new Date(now.getTime() + days * 86_400_000).toISOString();
    }
  }

  const payload = {
    v: 1,
    id: flags.id || `lic_${now.toISOString().slice(0, 10).replace(/-/g, '')}_${crypto.randomBytes(3).toString('hex')}`,
    edition,
    customer,
    issuedAt: now.toISOString(),
    expiresAt,
    features,
    ...(flags['max-teams'] ? { maxTeams: Number(flags['max-teams']) } : {}),
    ...(flags['max-seats'] ? { maxSeats: Number(flags['max-seats']) } : {}),
    ...(flags.notes ? { notes: flags.notes } : {}),
  };

  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${PREFIX}.${encodedPayload}`;
  const key = crypto.createPrivateKey(privPem);
  const sig = crypto.sign(null, Buffer.from(signingInput, 'utf8'), key);
  const token = `${signingInput}.${sig.toString('base64url')}`;

  if (flags.json === 'true') {
    console.log(JSON.stringify({ token, payload }, null, 2));
  } else {
    console.log(token);
  }
  process.exit(0);
}

if (cmd === 'verify') {
  const pubPem = readKeyMaterial(flags['public-key'] || process.env.LICENSE_PUBLIC_KEY);
  const token = (flags.token || '').trim();
  if (!pubPem || !token) {
    console.error('Error: --public-key and --token are required');
    process.exit(1);
  }
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) {
    console.error('INVALID: bad token format');
    process.exit(2);
  }
  const [, encodedPayload, encodedSig] = parts;
  const ok = crypto.verify(
    null,
    Buffer.from(`${PREFIX}.${encodedPayload}`, 'utf8'),
    crypto.createPublicKey(pubPem),
    Buffer.from(encodedSig, 'base64url'),
  );
  if (!ok) {
    console.error('INVALID: signature verification failed');
    process.exit(2);
  }
  const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
  const expired = payload.expiresAt && new Date(payload.expiresAt).getTime() < Date.now();
  console.log(JSON.stringify({ valid: !expired, expired: Boolean(expired), payload }, null, 2));
  process.exit(expired ? 3 : 0);
}

console.error(`Unknown command: ${cmd}`);
usage();
process.exit(1);
