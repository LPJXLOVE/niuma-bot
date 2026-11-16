import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { API } from './env.js';
import { Client, mockBot, newTeam, sleep } from './helpers.js';

/** 假 GitHub：仓库动态（支持 ETag）、Actions 运行记录、/user */
const gh = { events: [] as any[], runs: [] as any[], notModified: 0, auth: '' };
const etagOf = () => `"e${gh.events.length}"`;
const server = http.createServer((req, res) => {
  gh.auth = String(req.headers.authorization ?? '');
  const send = (code: number, body?: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(code, { 'content-type': 'application/json', ...headers });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  if (req.url === '/user') return send(200, { login: 'bot-owner' });
  if (req.url?.startsWith('/repos/acme/app/events')) {
    if (req.headers['if-none-match'] === etagOf()) {
      gh.notModified++;
      return send(304);
    }
    return send(200, [...gh.events].reverse(), { etag: etagOf() });
  }
  if (req.url?.startsWith('/repos/acme/app/actions/runs')) return send(200, { workflow_runs: [...gh.runs].reverse() });
  send(404, { message: 'Not Found' });
});

let n = 100;
const ev = (type: string, actor: string, payload: any) => ({ id: String(++n), type, actor: { login: actor }, payload });
const pr = (actor: string, number: number, title: string) => ev('PullRequestEvent', actor, { action: 'opened', pull_request: { number, title, html_url: `https://github.com/acme/app/pull/${number}`, body: 'PR 描述' } });
const comment = (actor: string, number: number, body: string) => ev('IssueCommentEvent', actor, { action: 'created', issue: { number, title: '登录页报错' }, comment: { body, html_url: `https://github.com/acme/app/issues/${number}#c` } });

describe('GitHub 事件触发', () => {
  let c: Client, bot: string, rid: string;
  const poll = () => fetch(`${API}/api/internal/test/poll-github`, { method: 'POST' });
  const runs = () => c.ok<any[]>('GET', `/api/routines/${rid}/runs`);
  async function waitRuns(count: number) {
    for (let i = 0; i < 50; i++) {
      const r = await runs();
      if (r.length >= count) return r;
      await sleep(200);
    }
    return runs();
  }

  before(async () => {
    await new Promise<void>((r) => server.listen(11994, '127.0.0.1', r));
    ({ c } = await newTeam('GitHub 触发'));
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
    await c.ok('POST', '/api/secrets', { name: 'GH_TOKEN', kind: 'token', description: 'GitHub', value: 'ghp_test123' });
  });
  after(() => server.close());

  it('令牌必须在保险箱里；仓库格式要对', async () => {
    const bad1 = await c.req('POST', `/api/bots/${bot}/routines`, { name: 'x', triggerType: 'github', githubFilter: { repo: 'acme/app', events: ['issues'], secret: 'NOPE' }, prompt: 'x' });
    assert.equal(bad1.status, 400);
    assert.match(bad1.json.error, /NOPE/);
    const bad2 = await c.req('POST', `/api/bots/${bot}/routines`, { name: 'x', triggerType: 'github', githubFilter: { repo: 'not a repo', events: ['issues'], secret: 'GH_TOKEN' }, prompt: 'x' });
    assert.equal(bad2.status, 400);
  });

  it('第一次只记下位置，不触发历史事件', async () => {
    gh.events.push(pr('alice', 1, '旧的 PR'));
    gh.runs.push({ id: 900, name: 'CI', head_branch: 'main', head_sha: 'aaaaaaa', html_url: 'https://github.com/acme/app/actions/runs/900', actor: { login: 'alice' } });
    const r = await c.ok<any>('POST', `/api/bots/${bot}/routines`, {
      name: '处理 GitHub', triggerType: 'github', githubFilter: { repo: 'acme/app', events: ['pull_request', 'comment', 'ci'], secret: 'GH_TOKEN' }, prompt: '看看发生了什么，需要的话回复',
    });
    rid = r.id;
    await poll();
    await sleep(500);
    assert.equal((await runs()).length, 0);
    assert.equal(gh.auth, 'Bearer ghp_test123', '用保险箱里的令牌');
  });

  it('只触发选中的事件；忽略令牌主人自己的操作', async () => {
    gh.events.push(comment('alice', 7, '登录页点了没反应，能看看吗？'));
    gh.events.push(ev('PushEvent', 'alice', { ref: 'refs/heads/main', size: 1, commits: [{ message: 'fix' }] })); // 没选 push
    gh.events.push(comment('bot-owner', 7, '我来看看')); // 令牌主人自己
    await poll();
    const r = await waitRuns(1);
    assert.equal(r.length, 1);
    await sleep(1000);
    assert.equal((await runs()).length, 1);
    const d = await c.ok<any>('GET', `/api/conversations/${r[0].conversationId}`);
    const text = JSON.stringify(d.messages[0].content);
    assert.match(text, /GitHub 事件/);
    assert.match(text, /alice 评论了 #7/);
    assert.match(text, /登录页点了没反应/);
    assert.doesNotMatch(text, /我来看看/);
  });

  it('没有新动态：用 ETag 条件请求，不触发', async () => {
    const before = gh.notModified;
    await poll();
    assert.equal(gh.notModified, before + 1);
    assert.equal((await runs()).length, 1);
  });

  it('CI 失败触发', async () => {
    gh.runs.push({ id: 901, name: 'CI', head_branch: 'feat/login', head_sha: 'bbbbbbbcc', html_url: 'https://github.com/acme/app/actions/runs/901', actor: { login: 'alice' }, display_title: '修登录' });
    await poll();
    const r = await waitRuns(2);
    assert.equal(r.length, 2);
    const latest = r.find((x) => x.conversationId !== undefined && x !== r.at(-1)) ?? r[0];
    const d = await c.ok<any>('GET', `/api/conversations/${latest.conversationId}`);
    assert.match(JSON.stringify(d.messages[0].content), /CI 失败：CI（feat\/login，bbbbbbb）/);
  });
});
