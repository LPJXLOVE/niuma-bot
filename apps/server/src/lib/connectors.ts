/**
 * 连接器：团队一键接入的远程 MCP 服务（Notion、Linear、Jira……）。
 *
 * - OAuth：按 MCP 规范自动发现授权服务器、动态注册客户端、PKCE；不需要用户自己去各家开发者后台注册应用
 * - 令牌：比如 GitHub，用保险箱里的令牌作为 Authorization 头
 * - 令牌、客户端信息加密存在设置表里；运行时由 SDK 自动带上令牌、过期自动刷新
 */
import { createHash, randomBytes } from 'node:crypto';
import { auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { decrypt, encrypt } from './crypto.js';
import { redis } from './redis.js';
import { deleteSetting, getSetting, setSetting } from './settings.js';
import { getSecret } from './vault.js';

export interface CatalogItem {
  id: string;
  name: string;
  url: string;
  auth: 'oauth' | 'token' | 'none';
  description: string;
  category: string;
  color: string;
  tokenHint?: string;
  /** 不支持动态客户端注册（DCR）的 OAuth 提供商（如 Google Workspace），走团队预注册 OAuth 应用 */
  oauthProvider?: 'google';
  oauthScopes?: string[];
}

/** 内置目录：支持 MCP 的远程连接（普通 OAuth 走动态注册；Google Workspace 走预注册 Google OAuth 应用） */
export const CATALOG: CatalogItem[] = [
  { id: 'vividai', name: 'VividAI', url: 'https://vividai.space/api/mcp', auth: 'oauth', category: '设计与自动化', color: '#d4a054', description: '用文字或图片生成带声音的 AI 产品视频和广告' },
  { id: 'google-gmail', name: 'Gmail', url: 'https://gmailmcp.googleapis.com/mcp/v1', auth: 'oauth', oauthProvider: 'google', oauthScopes: ['https://www.googleapis.com/auth/gmail.modify'], category: '业务', color: '#ea4335', description: '搜索、阅读、起草和发送 Gmail 邮件' },
  { id: 'google-drive', name: 'Google Drive', url: 'https://drivemcp.googleapis.com/mcp/v1', auth: 'oauth', oauthProvider: 'google', oauthScopes: ['https://www.googleapis.com/auth/drive'], category: '文档与知识', color: '#0f9d58', description: '搜索、阅读和管理 Google 云端硬盘文件' },
  { id: 'google-calendar', name: 'Google Calendar', url: 'https://calendarmcp.googleapis.com/mcp/v1', auth: 'oauth', oauthProvider: 'google', oauthScopes: ['https://www.googleapis.com/auth/calendar'], category: '项目管理', color: '#4285f4', description: '查看日程、创建和更新 Google 日历事件' },
  { id: 'google-docs', name: 'Google Docs', url: 'https://docsmcp.googleapis.com/mcp/v1', auth: 'oauth', oauthProvider: 'google', oauthScopes: ['https://www.googleapis.com/auth/documents', 'https://www.googleapis.com/auth/drive.readonly'], category: '文档与知识', color: '#4285f4', description: '阅读、创建和编辑 Google 文档' },
  { id: 'google-sheets', name: 'Google Sheets', url: 'https://sheetsmcp.googleapis.com/mcp/v1', auth: 'oauth', oauthProvider: 'google', oauthScopes: ['https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/drive.readonly'], category: '文档与知识', color: '#0f9d58', description: '读写和查询 Google 表格数据' },
  { id: 'google-slides', name: 'Google Slides', url: 'https://slidesmcp.googleapis.com/mcp/v1', auth: 'oauth', oauthProvider: 'google', oauthScopes: ['https://www.googleapis.com/auth/presentations', 'https://www.googleapis.com/auth/drive.readonly'], category: '文档与知识', color: '#f4b400', description: '阅读和编辑 Google 幻灯片演示文稿' },
  { id: 'notion', name: 'Notion', url: 'https://mcp.notion.com/mcp', auth: 'oauth', category: '文档与知识', color: '#191919', description: '搜索、阅读、创建和修改页面与数据库' },
  { id: 'linear', name: 'Linear', url: 'https://mcp.linear.app/mcp', auth: 'oauth', category: '项目管理', color: '#5e6ad2', description: '查看和管理 Issue、项目、周期' },
  { id: 'atlassian', name: 'Jira / Confluence', url: 'https://mcp.atlassian.com/v1/mcp', auth: 'oauth', category: '项目管理', color: '#0c66e4', description: 'Jira 工单和 Confluence 文档' },
  { id: 'asana', name: 'Asana', url: 'https://mcp.asana.com/v2/mcp', auth: 'oauth', category: '项目管理', color: '#f06a6a', description: '任务和项目' },
  { id: 'sentry', name: 'Sentry', url: 'https://mcp.sentry.dev/mcp', auth: 'oauth', category: '开发', color: '#362d59', description: '查看报错、问题和发布' },
  { id: 'stripe', name: 'Stripe', url: 'https://mcp.stripe.com', auth: 'oauth', category: '业务', color: '#635bff', description: '客户、订单、付款和退款' },
  { id: 'intercom', name: 'Intercom', url: 'https://mcp.intercom.com/mcp', auth: 'oauth', category: '业务', color: '#1f8ded', description: '客服对话和联系人' },
  { id: 'canva', name: 'Canva', url: 'https://mcp.canva.com/mcp', auth: 'oauth', category: '设计与自动化', color: '#00c4cc', description: '查找和生成设计' },
  { id: 'zapier', name: 'Zapier', url: 'https://mcp.zapier.com/api/mcp/mcp', auth: 'oauth', category: '设计与自动化', color: '#ff4f00', description: '通过 Zapier 调用上千个应用的动作' },
  { id: 'paypal', name: 'PayPal', url: 'https://mcp.paypal.com/mcp', auth: 'oauth', category: '业务', color: '#003087', description: '发票、订单和交易' },
  { id: 'huggingface', name: 'Hugging Face', url: 'https://huggingface.co/mcp', auth: 'none', category: '开发', color: '#ffb000', description: '搜索模型、数据集和论文' },
  { id: 'github', name: 'GitHub', url: 'https://api.githubcopilot.com/mcp/', auth: 'token', category: '开发', color: '#24292f', description: '仓库、Issue、PR、代码搜索', tokenHint: 'GitHub Personal access token（存到保险箱里，选「API 密钥 / 令牌」）' },
];

export interface Connector {
  id: string;
  name: string;
  url: string;
  catalogId: string | null;
  auth: 'oauth' | 'token' | 'none';
  /** auth=token：保险箱里令牌的名字 */
  secret?: string;
  status: 'pending' | 'connected' | 'error';
  error?: string | null;
  createdAt: string;
  /** OAuth 的状态（加密） */
  clientInfoEnc?: string;
  tokensEnc?: string;
  verifierEnc?: string;
  redirectUrl?: string;
}

const KEY = (teamId: string) => `connectors:${teamId}`;
const STATE = (state: string) => `connector:oauth:${state}`;
const GOOGLE_APP_KEY = (teamId: string) => `connector:oauth-app:${teamId}:google`;
const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

interface StoredGoogleOAuthApp { clientId: string; clientSecretEnc: string; updatedAt: string }
interface GoogleTokenSet { access_token: string; refresh_token?: string; token_type?: string; expires_at?: number }

export async function getGoogleOAuthApp(teamId: string): Promise<{ clientId: string; clientSecret: string; source: 'team' | 'env' } | null> {
  const saved = await getSetting<StoredGoogleOAuthApp>(GOOGLE_APP_KEY(teamId));
  if (saved?.clientId && saved?.clientSecretEnc) {
    try {
      return { clientId: saved.clientId, clientSecret: decrypt(saved.clientSecretEnc), source: 'team' };
    } catch {}
  }
  const envId = (process.env.GOOGLE_OAUTH_CLIENT_ID ?? '').trim();
  const envSecret = (process.env.GOOGLE_OAUTH_CLIENT_SECRET ?? '').trim();
  if (envId && envSecret) return { clientId: envId, clientSecret: envSecret, source: 'env' };
  return null;
}

export async function publicGoogleOAuthApp(teamId: string): Promise<{ configured: boolean; clientId?: string; source?: 'team' | 'env' }> {
  const app = await getGoogleOAuthApp(teamId);
  return app ? { configured: true, clientId: app.clientId, source: app.source } : { configured: false };
}

export async function saveGoogleOAuthApp(teamId: string, clientId: string, clientSecret: string) {
  const id = clientId.trim();
  const secret = clientSecret.trim();
  if (!id || !secret) throw Object.assign(new Error('请填写完整的 Google OAuth Client ID 和 Client Secret'), { statusCode: 400 });
  await setSetting(GOOGLE_APP_KEY(teamId), { clientId: id, clientSecretEnc: encrypt(secret), updatedAt: new Date().toISOString() } satisfies StoredGoogleOAuthApp);
}

export async function deleteGoogleOAuthApp(teamId: string) {
  await deleteSetting(GOOGLE_APP_KEY(teamId));
}

const catalogOf = (c: Connector) => (c.catalogId ? CATALOG.find((x) => x.id === c.catalogId) : undefined);
const isGoogleOAuthConnector = (c: Connector) => c.auth === 'oauth' && catalogOf(c)?.oauthProvider === 'google';

/** 构造 Google OAuth 2.0 PKCE 授权地址（离线刷新模式，确保拿到 refresh_token） */
export function buildGoogleAuthUrl(opts: { clientId: string; redirectUrl: string; scopes: string[]; state: string; codeChallenge: string }): string {
  const u = new URL(GOOGLE_AUTH_ENDPOINT);
  u.searchParams.set('client_id', opts.clientId);
  u.searchParams.set('redirect_uri', opts.redirectUrl);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', opts.scopes.join(' '));
  u.searchParams.set('access_type', 'offline');
  u.searchParams.set('prompt', 'consent');
  u.searchParams.set('include_granted_scopes', 'true');
  u.searchParams.set('state', opts.state);
  u.searchParams.set('code_challenge', opts.codeChallenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return u.toString();
}

async function ensureGoogleAccessToken(teamId: string, c: Connector): Promise<string> {
  if (!c.tokensEnc) throw new Error(`连接器 ${c.name} 尚未完成 Google 授权`);
  const tok = JSON.parse(decrypt(c.tokensEnc)) as GoogleTokenSet;
  if (tok.access_token && (!tok.expires_at || Date.now() < tok.expires_at - 120_000)) {
    return tok.access_token;
  }
  if (!tok.refresh_token) {
    await saveConnector(teamId, { ...c, status: 'error', error: 'Google 授权已过期，请重新授权' });
    throw new Error(`连接器 ${c.name} 授权已过期，请重新授权`);
  }
  const app = await getGoogleOAuthApp(teamId);
  if (!app) throw new Error('缺少 Google OAuth 凭据配置，无法刷新令牌');
  const res = await fetch(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: app.clientId,
      client_secret: app.clientSecret,
      refresh_token: tok.refresh_token,
      grant_type: 'refresh_token',
    }),
  });
  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok || !data.access_token) {
    await saveConnector(teamId, { ...c, status: 'error', error: 'Google 令牌刷新失败，请重新授权' });
    throw new Error(`连接器 ${c.name} 令牌刷新失败：${data.error_description || data.error || res.status}`);
  }
  const next: GoogleTokenSet = {
    access_token: data.access_token,
    refresh_token: data.refresh_token || tok.refresh_token,
    token_type: data.token_type || tok.token_type || 'Bearer',
    expires_at: Date.now() + Number(data.expires_in ?? 3600) * 1000,
  };
  await saveConnector(teamId, { ...c, tokensEnc: encrypt(JSON.stringify(next)), status: 'connected', error: null });
  return next.access_token;
}

export const listConnectors = async (teamId: string) => (await getSetting<Connector[]>(KEY(teamId))) ?? [];
async function saveConnector(teamId: string, c: Connector) {
  const all = await listConnectors(teamId);
  const i = all.findIndex((x) => x.id === c.id);
  if (i >= 0) all[i] = c;
  else all.push(c);
  await setSetting(KEY(teamId), all);
}
export async function removeConnector(teamId: string, id: string) {
  await setSetting(KEY(teamId), (await listConnectors(teamId)).filter((c) => c.id !== id));
}
/** 给网页看的：去掉密文 */
export const publicConnector = ({ clientInfoEnc, tokensEnc, verifierEnc, redirectUrl, ...c }: Connector) => c;

/** 名字做工具前缀：mcp__<名字>__<工具> */
export const toolPrefix = (name: string) => `mcp__${name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)}__`;

// ---------------- OAuth ----------------

/** SDK 要的 OAuth 客户端：读写都落到连接器记录上 */
export class ConnectorOAuth implements OAuthClientProvider {
  authorizeUrl: URL | null = null;
  constructor(private teamId: string, private c: Connector, private state_ = '') {}
  private async update(patch: Partial<Connector>) {
    const fresh = (await listConnectors(this.teamId)).find((x) => x.id === this.c.id) ?? this.c;
    this.c = { ...fresh, ...patch };
    await saveConnector(this.teamId, this.c);
  }
  get redirectUrl() {
    return this.c.redirectUrl;
  }
  get clientMetadata(): OAuthClientMetadata {
    return { client_name: 'Niuma Bot', redirect_uris: [this.c.redirectUrl ?? ''], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' };
  }
  state() {
    return this.state_;
  }
  clientInformation() {
    return this.c.clientInfoEnc ? (JSON.parse(decrypt(this.c.clientInfoEnc)) as OAuthClientInformationMixed) : undefined;
  }
  async saveClientInformation(info: OAuthClientInformationMixed) {
    await this.update({ clientInfoEnc: encrypt(JSON.stringify(info)) });
  }
  tokens() {
    return this.c.tokensEnc ? (JSON.parse(decrypt(this.c.tokensEnc)) as OAuthTokens) : undefined;
  }
  async saveTokens(tokens: OAuthTokens) {
    await this.update({ tokensEnc: encrypt(JSON.stringify(tokens)), status: 'connected', error: null });
  }
  redirectToAuthorization(url: URL) {
    this.authorizeUrl = url;
  }
  async saveCodeVerifier(v: string) {
    await this.update({ verifierEnc: encrypt(v) });
  }
  codeVerifier() {
    if (!this.c.verifierEnc) throw new Error('授权已过期，请重新连接');
    return decrypt(this.c.verifierEnc);
  }
  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    if (scope === 'all' || scope === 'tokens') await this.update({ tokensEnc: undefined, status: 'error', error: '授权失效，请重新连接' });
    if (scope === 'all' || scope === 'client') await this.update({ clientInfoEnc: undefined });
  }
}

/** 新建连接器；OAuth 的返回授权地址（在浏览器里打开），其他的直接试连 */
export async function addConnector(teamId: string, b: { catalogId?: string | null; name?: string; url?: string; auth?: Connector['auth']; secret?: string }, redirectUrl: string) {
  const cat = b.catalogId ? CATALOG.find((x) => x.id === b.catalogId) : null;
  if (b.catalogId && !cat) throw Object.assign(new Error('目录里没有这个连接器'), { statusCode: 400 });
  const url = cat?.url ?? b.url;
  if (!url || !/^https?:\/\//.test(url)) throw Object.assign(new Error('请填写 MCP 服务地址（https://…）'), { statusCode: 400 });
  const name = (b.name || cat?.name || new URL(url).hostname).trim().slice(0, 40);
  const existing = await listConnectors(teamId);
  if (existing.some((x) => x.name.toLowerCase() === name.toLowerCase())) throw Object.assign(new Error(`已经有一个叫「${name}」的连接器`), { statusCode: 400 });
  const kind = cat?.auth ?? b.auth ?? 'oauth';
  if (kind === 'token' && !(b.secret && (await getSecret(teamId, b.secret)))) throw Object.assign(new Error('请选择保险箱里的令牌'), { statusCode: 400 });
  if (cat?.oauthProvider === 'google' && !(await getGoogleOAuthApp(teamId))) {
    throw Object.assign(new Error('请先配置 Google OAuth 凭据（Client ID 与 Client Secret）'), { statusCode: 400 });
  }
  const c: Connector = { id: `con_${randomBytes(6).toString('hex')}`, name, url, catalogId: cat?.id ?? null, auth: kind, secret: b.secret, status: 'pending', createdAt: new Date().toISOString(), redirectUrl };
  await saveConnector(teamId, c);
  if (kind === 'oauth') return { connector: c, authorizeUrl: await startOAuth(teamId, c) };
  await testConnector(teamId, c);
  return { connector: (await listConnectors(teamId)).find((x) => x.id === c.id)!, authorizeUrl: null };
}

/** 开始授权：返回授权地址；state 记在 Redis 里，回调时找到是哪个连接器 */
export async function startOAuth(teamId: string, c: Connector) {
  const state = randomBytes(16).toString('hex');
  await redis.set(STATE(state), JSON.stringify({ teamId, id: c.id }), 'EX', 900);
  if (isGoogleOAuthConnector(c)) {
    const app = await getGoogleOAuthApp(teamId);
    if (!app) throw Object.assign(new Error('请先配置 Google OAuth 凭据（Client ID 与 Client Secret）'), { statusCode: 400 });
    const scopes = catalogOf(c)?.oauthScopes ?? [];
    const verifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(verifier).digest('base64url');
    await saveConnector(teamId, { ...c, verifierEnc: encrypt(verifier) });
    return buildGoogleAuthUrl({ clientId: app.clientId, redirectUrl: c.redirectUrl ?? '', scopes, state, codeChallenge });
  }
  const p = new ConnectorOAuth(teamId, c, state);
  const r = await auth(p, { serverUrl: c.url });
  if (r === 'AUTHORIZED') return null; // 已有有效令牌
  if (!p.authorizeUrl) throw new Error('没有拿到授权地址');
  return p.authorizeUrl.toString();
}

/** 授权回调：用 code 换令牌 */
export async function finishOAuth(state: string, code: string) {
  const raw = await redis.getdel(STATE(state));
  if (!raw) throw Object.assign(new Error('授权已过期，请回到 Niuma Bot 重新连接'), { statusCode: 400 });
  const { teamId, id } = JSON.parse(raw);
  const c = (await listConnectors(teamId)).find((x) => x.id === id);
  if (!c) throw Object.assign(new Error('连接器已删除'), { statusCode: 404 });
  if (isGoogleOAuthConnector(c)) {
    const app = await getGoogleOAuthApp(teamId);
    if (!app) throw Object.assign(new Error('缺少 Google OAuth 凭据配置'), { statusCode: 400 });
    if (!c.verifierEnc) throw Object.assign(new Error('授权状态丢失，请重新连接'), { statusCode: 400 });
    const res = await fetch(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: app.clientId,
        client_secret: app.clientSecret,
        code,
        code_verifier: decrypt(c.verifierEnc),
        redirect_uri: c.redirectUrl ?? '',
        grant_type: 'authorization_code',
      }),
    });
    const data = (await res.json().catch(() => ({}))) as any;
    if (!res.ok || !data.access_token) {
      throw Object.assign(new Error(`Google 换取令牌失败：${data.error_description || data.error || res.status}`), { statusCode: 400 });
    }
    let prevRefresh: string | undefined;
    if (c.tokensEnc) {
      try { prevRefresh = (JSON.parse(decrypt(c.tokensEnc)) as GoogleTokenSet).refresh_token; } catch {}
    }
    const next: GoogleTokenSet = {
      access_token: data.access_token,
      refresh_token: data.refresh_token || prevRefresh,
      token_type: data.token_type || 'Bearer',
      expires_at: Date.now() + Number(data.expires_in ?? 3600) * 1000,
    };
    await saveConnector(teamId, { ...c, tokensEnc: encrypt(JSON.stringify(next)), verifierEnc: undefined, status: 'connected', error: null });
  } else {
    await auth(new ConnectorOAuth(teamId, c, state), { serverUrl: c.url, authorizationCode: code });
  }
  const fresh = (await listConnectors(teamId)).find((x) => x.id === id)!;
  await testConnector(teamId, fresh);
  return { teamId, connector: (await listConnectors(teamId)).find((x) => x.id === id)! };
}

// ---------------- 运行时 ----------------

/** 连接用的参数：Google OAuth 自动刷新并带 Bearer；普通 OAuth 交给 SDK；令牌型放到请求头 */
export async function connectorTransport(teamId: string, c: Connector): Promise<{ headers: Record<string, string>; authProvider?: OAuthClientProvider }> {
  if (isGoogleOAuthConnector(c)) {
    const token = await ensureGoogleAccessToken(teamId, c);
    return { headers: { authorization: `Bearer ${token}` } };
  }
  if (c.auth === 'oauth') return { headers: {}, authProvider: new ConnectorOAuth(teamId, c) };
  if (c.auth === 'token') {
    const s = c.secret ? await getSecret(teamId, c.secret) : null;
    const token = s?.value.value ?? s?.value.password;
    if (!token) throw new Error(`保险箱里没有 ${c.secret}`);
    return { headers: { authorization: `Bearer ${token}` } };
  }
  return { headers: {} };
}

/** 试连一次，记下能用的工具数量或错误 */
export async function testConnector(teamId: string, c: Connector) {
  const { connectMcpServers } = await import('../agent/tools/mcp.js');
  const h = await connectMcpServers(teamId, [], [{ teamId, connector: c }]);
  const ok = !h.errors.length;
  const tools = Object.keys(h.tools).length;
  await h.close();
  const fresh = (await listConnectors(teamId)).find((x) => x.id === c.id) ?? c;
  await saveConnector(teamId, { ...fresh, status: ok ? 'connected' : 'error', error: ok ? null : h.errors[0] });
  return { ok, tools, error: h.errors[0] ?? null };
}

/** 这个 Bot 能用的连接器（Bot 设置里没选就是全部） */
export async function connectorsForBot(bot: { teamId: string; agentConfig?: { connectors?: string[] | null } | null }) {
  const all = (await listConnectors(bot.teamId)).filter((c) => c.status === 'connected');
  const pick = bot.agentConfig?.connectors;
  return pick ? all.filter((c) => pick.includes(c.id)) : all;
}

/** 给本机 Claude Code 用：先刷新令牌，再以请求头的形式交出去（它自己不会刷新） */
export async function connectorHeaders(teamId: string, c: Connector): Promise<Record<string, string>> {
  if (isGoogleOAuthConnector(c)) {
    const token = await ensureGoogleAccessToken(teamId, c);
    return { authorization: `Bearer ${token}` };
  }
  if (c.auth !== 'oauth') return (await connectorTransport(teamId, c)).headers;
  const p = new ConnectorOAuth(teamId, c);
  const r = await auth(p, { serverUrl: c.url });
  const t = p.tokens();
  if (r !== 'AUTHORIZED' || !t?.access_token) throw new Error(`连接器 ${c.name} 需要重新授权`);
  return { authorization: `Bearer ${t.access_token}` };
}
