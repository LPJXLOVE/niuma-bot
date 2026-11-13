/** 测试工具：带 Cookie 的客户端、建团队、等任务结束等 */
import assert from 'node:assert/strict';
import { API, MOCK_LLM, T } from './env.js';

export class Client {
  cookie = '';
  constructor(public label = '') {}

  async req<R = any>(method: string, path: string, body?: unknown, opts: { raw?: boolean; headers?: Record<string, string> } = {}): Promise<{ status: number; json: R; headers: Headers }> {
    const isForm = body instanceof FormData;
    const res = await fetch(API + path, {
      method,
      headers: {
        ...(body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}),
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...opts.headers,
      },
      body: body === undefined ? undefined : isForm ? (body as FormData) : JSON.stringify(body),
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie?.startsWith('ob_session=')) this.cookie = setCookie.split(';')[0];
    const json = opts.raw ? (null as R) : ((await res.json().catch(() => null)) as R);
    return { status: res.status, json, headers: res.headers };
  }
  get = <R = any>(p: string) => this.req<R>('GET', p);
  post = <R = any>(p: string, b: unknown = {}) => this.req<R>('POST', p, b);
  patch = <R = any>(p: string, b: unknown) => this.req<R>('PATCH', p, b);
  del = <R = any>(p: string) => this.req<R>('DELETE', p);

  /** 只取 JSON，状态码不对就失败 */
  async ok<R = any>(method: string, path: string, body?: unknown): Promise<R> {
    const r = await this.req<R>(method, path, body);
    assert.ok(r.status >= 200 && r.status < 300, `${this.label} ${method} ${path} → ${r.status} ${JSON.stringify(r.json)}`);
    return r.json;
  }

  async login(email: string, password: string) {
    const r = await this.post('/api/auth/login', { email, password });
    assert.equal(r.status, 200, `login ${email}: ${JSON.stringify(r.json)}`);
    return this;
  }
}

/** 所有者登录 → 新建一个团队（每个测试文件用自己的团队，互不干扰） */
export async function newTeam(name: string) {
  const c = await new Client(name).login(T.owner.email, T.owner.password);
  const team = await c.ok<{ id: string }>('POST', '/api/teams', { name });
  return { c, teamId: team.id };
}

/** 在团队里加一个新账号并返回它的客户端（登录后切到该团队） */
export async function addMember(owner: Client, teamId: string, email: string, role: 'member' | 'admin' = 'member') {
  await owner.ok('POST', '/api/teams/current/members', { email, password: 'member-pass-123', role });
  const c = await new Client(email).login(email, 'member-pass-123');
  await c.ok('POST', '/api/teams/switch', { teamId });
  return c;
}

export async function mockProvider(c: Client) {
  return c.ok<{ id: string }>('POST', '/api/providers', { name: 'Mock', kind: 'openai-compatible', baseUrl: MOCK_LLM, apiKey: 'sk-test', models: ['mock-1'] });
}

export async function mockBot(c: Client, extra: Record<string, unknown> = {}) {
  const p = await mockProvider(c);
  return c.ok<{ id: string; teamId: string }>('POST', '/api/bots', { name: '助理', providerId: p.id, modelId: 'mock-1', ...extra });
}

export async function chat(c: Client, botId: string, text: string, conversationId?: string, attachments?: unknown[]) {
  return c.ok<{ conversationId: string; runId: string }>('POST', '/api/chat', { botId, text, conversationId, attachments });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 等对话里没有进行中的任务（或停在等待审批） */
export async function waitRun(c: Client, conversationId: string, until: 'idle' | 'approval' = 'idle', ms = 90_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const d = await c.ok('GET', `/api/conversations/${conversationId}`);
    const st = d.activeRun?.status;
    if (until === 'idle' && !st) return d;
    if (until === 'approval' && st === 'waiting_approval' && d.pendingApprovals.length) return d;
    await sleep(400);
  }
  throw new Error(`等待对话 ${conversationId} ${until} 超时`);
}

/** 最后一条工具结果 / 最后一条助手文字 */
export const lastToolOutput = (d: any) => {
  const t = [...d.messages].reverse().find((m: any) => m.role === 'tool');
  return t?.content.content[0].output?.value;
};
export const lastText = (d: any) => {
  const m = [...d.messages].reverse().find((x: any) => x.role === 'assistant');
  const c = m?.content.content;
  return typeof c === 'string' ? c : (c ?? []).filter((p: any) => p.type === 'text').map((p: any) => p.text).join('');
};

export const runStatus = async (c: Client, conversationId: string) => {
  const d = await c.ok('GET', `/api/conversations/${conversationId}`);
  return d;
};
