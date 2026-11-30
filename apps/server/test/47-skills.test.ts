import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { zipSync, strToU8 } from 'fflate';
import { API } from './env.js';
import { addMember, chat, Client, mockBot, newTeam, waitRun } from './helpers.js';
import { skillSlug, syncNativeSkills } from '../src/lib/skill-native.js';

/** 假 GitHub：contents 接口 + 原始文件下载 */
const tree: Record<string, string | null> = {
  'skills/review/SKILL.md': '---\nname: code-review\ndescription: "审代码: 先看 diff"\n---\n\n# 审代码\n按步骤检查。',
  'skills/review/scripts/check.sh': 'echo ok\n',
  'skills/review/refs/guide.md': '# guide',
  'skills/empty/README.md': 'no skill here',
};
const BASE = 'http://127.0.0.1:11994';
const server = http.createServer((req, res) => {
  const u = new URL(req.url!, BASE);
  const send = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json', ...(code === 403 ? { 'x-ratelimit-remaining': '0' } : {}) }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
  if (u.pathname.startsWith('/raw/')) return send(200, tree[decodeURIComponent(u.pathname.slice(5))] ?? '');
  const m = /^\/repos\/acme\/skills\/contents\/?(.*)$/.exec(u.pathname);
  if (!m) return send(404, { message: 'Not Found' });
  const p = decodeURIComponent(m[1]).replace(/\/$/, '');
  if (p === 'limited') return send(403, { message: 'rate limit' });
  const kids = new Map<string, any>();
  for (const [k, v] of Object.entries(tree)) {
    if (!k.startsWith(p + '/')) continue;
    const rest = k.slice(p.length + 1).split('/');
    kids.set(rest[0], rest.length > 1 ? { name: rest[0], type: 'dir', size: 0 } : { name: rest[0], type: 'file', size: Buffer.byteLength(v ?? ''), download_url: `${BASE}/raw/${encodeURIComponent(k)}` });
  }
  if (!kids.size) return send(404, { message: 'Not Found' });
  send(200, [...kids.values()]);
});

async function upload(c: Client, name: string, data: Uint8Array, type = 'application/octet-stream') {
  const f = new FormData();
  f.append('file', new Blob([data], { type }), name);
  const r = await c.req<any[]>('POST', '/api/uploads', f);
  assert.equal(r.status, 200);
  return r.json[0].id as string;
}
const rawGet = (c: Client, p: string) => fetch(API + p, { headers: { cookie: c.cookie } });

describe('技能：文件、导入、历史、技能库、统计', () => {
  let c: Client, bot: string, bot2: string, teamId: string;

  before(async () => {
    await new Promise<void>((r) => server.listen(11994, '127.0.0.1', r));
    ({ c, teamId } = await newTeam('技能测试'));
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
    bot2 = (await mockBot(c, { name: '助理二号', approvalMode: 'auto' })).id;
  });
  after(() => server.close());

  const list = (b = bot) => c.ok<any[]>('GET', `/api/bots/${b}/skills`);
  const mk = (name: string, content = '1. 做事', b = bot) => c.ok<any>('POST', `/api/bots/${b}/skills`, { name, description: '说明', content });

  it('附带文件：添加、列出、下载、删除；拒绝路径穿越', async () => {
    const s = await mk('带文件');
    const up = await upload(c, 'a.txt', Buffer.from('你好文件'), 'text/plain');
    const files = await c.ok<any[]>('POST', `/api/skills/${s.id}/files`, { uploadId: up, path: 'docs\\a.txt' });
    assert.deepEqual(files, [{ path: 'docs/a.txt', size: Buffer.byteLength('你好文件') }]);
    const got = await rawGet(c, `/api/skills/${s.id}/file?path=docs/a.txt`);
    assert.equal(got.status, 200);
    assert.match(got.headers.get('content-disposition') ?? '', /^inline/);
    assert.match(got.headers.get('content-type') ?? '', /text\/plain/);
    assert.equal(await got.text(), '你好文件');
    for (const bad of ['../x', '/etc/passwd', 'a/../../b', 'C:\\x', 'SKILL.md']) {
      const r = await c.req('POST', `/api/skills/${s.id}/files`, { uploadId: up, path: bad });
      assert.equal(r.status, 400, bad);
    }
    assert.equal((await rawGet(c, `/api/skills/${s.id}/file?path=../../package.json`)).status, 400);
    assert.equal((await c.req('DELETE', `/api/skills/${s.id}/files?path=..%2Fx`)).status, 400);
    assert.equal((await list()).find((x) => x.id === s.id).files.length, 1);
    assert.deepEqual(await c.ok('DELETE', `/api/skills/${s.id}/files?path=docs/a.txt`), []);
    // 别的团队的上传不能用
    const { c: other } = await newTeam('技能测试-别人');
    const up2 = await upload(other, 'b.txt', Buffer.from('x'));
    assert.equal((await c.req('POST', `/api/skills/${s.id}/files`, { uploadId: up2 })).status, 404);
  });

  it('导入文本（带 frontmatter）：预览 → 确认；重名 409，覆盖会记历史', async () => {
    const text = '---\nname: "周报 汇总"\ndescription: 每周五汇总\n---\n\n# 步骤\n1. 收集';
    const p = await c.ok<any>('POST', `/api/bots/${bot}/skills/import-preview`, { source: { type: 'text', content: text } });
    assert.equal(p.name, '周报-汇总');
    assert.equal(p.description, '每周五汇总');
    assert.equal(p.content, '# 步骤\n1. 收集');
    assert.ok(p.warnings.some((w: string) => w.includes('已改成')));
    const s = await c.ok<any>('POST', `/api/bots/${bot}/skills/import`, { token: p.token });
    assert.equal(s.name, '周报-汇总');
    // 同一个 token 只能用一次
    assert.equal((await c.req('POST', `/api/bots/${bot}/skills/import`, { token: p.token })).status, 410);
    const p2 = await c.ok<any>('POST', `/api/bots/${bot}/skills/import-preview`, { source: { type: 'text', content: '新的正文' } });
    assert.equal(p2.name, '');
    const noName = await c.req('POST', `/api/bots/${bot}/skills/import`, { token: p2.token });
    assert.equal(noName.status, 400);
    const conflict = await c.req('POST', `/api/bots/${bot}/skills/import`, { token: p2.token, name: '周报-汇总' });
    assert.equal(conflict.status, 409);
    assert.match(conflict.json.error, /周报-汇总/);
    const over = await c.ok<any>('POST', `/api/bots/${bot}/skills/import`, { token: p2.token, name: '周报-汇总', overwrite: true });
    assert.equal(over.id, s.id);
    assert.equal(over.content, '新的正文');
    const h = await c.ok<any[]>('GET', `/api/skills/${s.id}/history`);
    assert.equal(h.length, 1);
    assert.equal(h[0].content, '# 步骤\n1. 收集');
  });

  it('导入 zip：根目录和多一层目录都能找到 SKILL.md', async () => {
    const zip = zipSync({
      'my-skill/SKILL.md': strToU8('---\nname: zip-skill\ndescription: 来自压缩包\n---\n正文 zip'),
      'my-skill/data/list.csv': strToU8('a,b\n1,2'),
      '__MACOSX/my-skill/._SKILL.md': strToU8('junk'),
    });
    const id = await upload(c, 's.zip', zip, 'application/zip');
    const p = await c.ok<any>('POST', `/api/bots/${bot}/skills/import-preview`, { source: { type: 'zip', uploadId: id } });
    assert.equal(p.name, 'zip-skill');
    assert.deepEqual(p.files, [{ path: 'data/list.csv', size: 7 }]);
    const s = await c.ok<any>('POST', `/api/bots/${bot}/skills/import`, { token: p.token });
    assert.deepEqual(s.files, [{ path: 'data/list.csv', size: 7 }]);
    assert.equal(await (await rawGet(c, `/api/skills/${s.id}/file?path=data/list.csv`)).text(), 'a,b\n1,2');
    // 根目录直接放
    const id2 = await upload(c, 'r.zip', zipSync({ 'SKILL.md': strToU8('只有正文'), 'x.txt': strToU8('x') }), 'application/zip');
    const p2 = await c.ok<any>('POST', `/api/bots/${bot}/skills/import-preview`, { source: { type: 'zip', uploadId: id2 } });
    assert.equal(p2.content, '只有正文');
    assert.equal(p2.files.length, 1);
    // 没有 SKILL.md
    const id3 = await upload(c, 'n.zip', zipSync({ 'a.txt': strToU8('x') }), 'application/zip');
    const bad = await c.req('POST', `/api/bots/${bot}/skills/import-preview`, { source: { type: 'zip', uploadId: id3 } });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /SKILL\.md/);
  });

  it('导入 GitHub：文件夹、blob 链接，以及各种错误', async () => {
    const pv = (url: string) => c.req('POST', `/api/bots/${bot}/skills/import-preview`, { source: { type: 'github', url } });
    const a = await pv('https://github.com/acme/skills/tree/main/skills/review');
    assert.equal(a.status, 200, JSON.stringify(a.json));
    assert.equal(a.json.name, 'code-review');
    assert.equal(a.json.description, '审代码: 先看 diff');
    assert.deepEqual(a.json.files.map((f: any) => f.path), ['refs/guide.md', 'scripts/check.sh']);
    const s = await c.ok<any>('POST', `/api/bots/${bot}/skills/import`, { token: a.json.token });
    assert.equal(await (await rawGet(c, `/api/skills/${s.id}/file?path=scripts/check.sh`)).text(), 'echo ok\n');
    const b = await pv('https://github.com/acme/skills/blob/main/skills/review/SKILL.md');
    assert.equal(b.status, 200);
    assert.equal(b.json.files.length, 2);
    const nf = await pv('https://github.com/acme/skills/tree/main/nope');
    assert.equal(nf.status, 404);
    assert.match(nf.json.error, /找不到/);
    const nos = await pv('https://github.com/acme/skills/tree/main/skills/empty');
    assert.equal(nos.status, 400);
    assert.match(nos.json.error, /SKILL\.md/);
    assert.equal((await pv('https://github.com/acme/skills/tree/main/limited')).status, 429);
    assert.equal((await pv('https://example.com/a/b')).status, 400);
  });

  it('历史版本：编辑、save_skill 覆盖都会记录；恢复前先记下当前', async () => {
    const s = await mk('历史', 'v1 内容');
    await c.ok('PATCH', `/api/skills/${s.id}`, { content: 'v2 内容' });
    await c.ok('PATCH', `/api/skills/${s.id}`, { content: 'v2 内容' }); // 没变不记
    await c.ok('PATCH', `/api/skills/${s.id}`, { description: '新说明' });
    let h = await c.ok<any[]>('GET', `/api/skills/${s.id}/history`);
    assert.deepEqual(h.map((x) => [x.index, x.content, x.description]), [[0, 'v2 内容', '说明'], [1, 'v1 内容', '说明']]);
    assert.ok(h[0].at && h[0].by);
    const r = await c.ok<any>('POST', `/api/skills/${s.id}/history/1/restore`);
    assert.equal(r.content, 'v1 内容');
    h = await c.ok<any[]>('GET', `/api/skills/${s.id}/history`);
    assert.equal(h.length, 3);
    assert.equal(h[0].content, 'v2 内容');
    assert.equal(h[0].description, '新说明');
    assert.equal((await c.req('POST', `/api/skills/${s.id}/history/9/restore`)).status, 404);
    // save_skill 覆盖
    const d = await chat(c, bot, `调用工具 save_skill ${JSON.stringify({ name: '历史', description: '模型改的', content: '模型写的新内容，至少需要二十个字符才可以保存哦哦。' })}`);
    await waitRun(c, d.conversationId);
    h = await c.ok<any[]>('GET', `/api/skills/${s.id}/history`);
    assert.equal(h.length, 4);
    assert.equal(h[0].content, 'v1 内容');
  });

  it('团队技能库：发布 → 安装到另一个 Bot → 再发布升版本；删除权限', async () => {
    const s = await mk('共享技能', '库里的正文', bot);
    const up = await upload(c, 'f.txt', Buffer.from('附件'));
    await c.ok('POST', `/api/skills/${s.id}/files`, { uploadId: up, path: 'f.txt' });
    const item = await c.ok<any>('POST', '/api/team-skills', { skillId: s.id });
    assert.equal(item.version, 1);
    assert.equal(item.publishedBy.botId, bot);
    assert.deepEqual(item.files, [{ path: 'f.txt', size: 6 }]);
    assert.equal((await c.ok<any[]>('GET', '/api/team-skills')).filter((x) => x.name === '共享技能').length, 1);

    const inst = await c.ok<any>('POST', `/api/bots/${bot2}/skills/install`, { teamSkillId: item.id });
    assert.equal(inst.content, '库里的正文');
    assert.deepEqual(inst.files, [{ path: 'f.txt', size: 6 }]);
    let got = (await list(bot2)).find((x) => x.name === '共享技能');
    assert.deepEqual(got.source, { teamSkillId: item.id, version: 1, latestVersion: 1, required: false });

    // 同名但不是从库里装的 → 409，覆盖才行
    await mk('冲突', '本地', bot2);
    const other = await c.ok<any>('POST', '/api/team-skills', { skillId: (await mk('冲突', '库版', bot)).id });
    assert.equal((await c.req('POST', `/api/bots/${bot2}/skills/install`, { teamSkillId: other.id })).status, 409);
    await c.ok('POST', `/api/bots/${bot2}/skills/install`, { teamSkillId: other.id, overwrite: true });

    await c.ok('PATCH', `/api/skills/${s.id}`, { content: '库里的新正文' });
    const again = await c.ok<any>('POST', '/api/team-skills', { skillId: s.id });
    assert.equal(again.id, item.id);
    assert.equal(again.version, 2);
    got = (await list(bot2)).find((x) => x.name === '共享技能');
    assert.equal(got.source.version, 1);
    assert.equal(got.source.latestVersion, 2);
    // 重新安装 = 更新，并记历史
    const upd = await c.ok<any>('POST', `/api/bots/${bot2}/skills/install`, { teamSkillId: item.id });
    assert.equal(upd.content, '库里的新正文');
    assert.equal((await list(bot2)).find((x) => x.name === '共享技能').source.version, 2);
    assert.equal((await c.ok<any[]>('GET', `/api/skills/${upd.id}/history`))[0].content, '库里的正文');

    // 普通成员不能删别人发布的
    const m = await addMember(c, teamId, 'skill-member@test.local');
    assert.equal((await m.req('DELETE', `/api/team-skills/${item.id}`)).status, 403);
    await c.ok('DELETE', `/api/team-skills/${item.id}`);
    assert.equal((await c.ok<any[]>('GET', '/api/team-skills')).some((x) => x.id === item.id), false);
  });

  it('个人库：存进去只有自己看得到、用得了；团队库不受影响', async () => {
    const s = await mk('个人用的', '只给我自己用', bot);
    const mine = await c.ok<any>('POST', '/api/team-skills', { skillId: s.id, scope: 'private' });
    assert.equal(mine.scope, 'private');
    const m = await addMember(c, teamId, 'skill-private@test.local');
    assert.equal((await m.ok<any[]>('GET', '/api/team-skills')).some((x) => x.id === mine.id), false);
    assert.equal((await c.ok<any[]>('GET', '/api/team-skills')).some((x) => x.id === mine.id), true);
    assert.equal((await m.req('POST', `/api/bots/${bot2}/skills/install`, { teamSkillId: mine.id })).status, 404);
    assert.equal((await m.req('DELETE', `/api/team-skills/${mine.id}`)).status, 404);
    const inst = await c.ok<any>('POST', `/api/bots/${bot2}/skills/install`, { teamSkillId: mine.id });
    assert.equal(inst.content, '只给我自己用');
    // 同名的团队版本和个人版本是两个条目
    const team = await c.ok<any>('POST', '/api/team-skills', { skillId: s.id });
    assert.notEqual(team.id, mine.id);
    assert.equal(team.scope, 'team');
  });

  it('发布权限：管理员可以关掉成员发布到团队库，个人库不受限；只有管理员能改设置', async () => {
    const m = await addMember(c, teamId, 'skill-publisher@test.local');
    const s = await mk('成员想发布', '正文', bot);
    assert.equal((await m.ok<any>('GET', '/api/team-skills/policy')).canPublish, true);
    assert.equal((await m.req('PUT', '/api/team-skills/policy', { memberPublish: false })).status, 403);
    await c.ok('PUT', '/api/team-skills/policy', { memberPublish: false });
    try {
      assert.equal((await m.ok<any>('GET', '/api/team-skills/policy')).canPublish, false);
      assert.equal((await m.req('POST', '/api/team-skills', { skillId: s.id })).status, 403);
      assert.equal((await m.req('POST', '/api/team-skills', { skillId: s.id, scope: 'private' })).status, 200);
      assert.equal((await c.req('POST', '/api/team-skills', { skillId: s.id })).status, 200);
    } finally {
      await c.ok('PUT', '/api/team-skills/policy', { memberPublish: true });
    }
    assert.equal((await m.req('POST', '/api/team-skills', { skillId: s.id })).status, 200);
  });

  it('必装：设为必装后所有 Bot 都有、删不掉，新 Bot 自动带上，版本更新跟着走；取消后恢复', async () => {
    const s = await mk('团队必装', '必装正文 v1', bot);
    const item = await c.ok<any>('POST', '/api/team-skills', { skillId: s.id });
    const m = await addMember(c, teamId, 'skill-required@test.local');
    assert.equal((await m.req('PUT', `/api/team-skills/${item.id}/required`, { required: true })).status, 403);
    const r = await c.ok<any>('PUT', `/api/team-skills/${item.id}/required`, { required: true });
    assert.ok(r.installed >= 2);
    const onBot2 = (await list(bot2)).find((x) => x.name === '团队必装');
    assert.ok(onBot2, '别的 Bot 自动有了');
    assert.equal(onBot2.source.required, true);
    assert.equal((await c.req('DELETE', `/api/skills/${onBot2.id}`)).status, 409);
    // 新建的 Bot 一出生就有
    const fresh = (await mockBot(c, { name: '新来的', approvalMode: 'auto' })).id;
    assert.ok((await list(fresh)).some((x) => x.name === '团队必装'));
    // 发布新版本：必装的跟着更新
    await c.ok('PATCH', `/api/skills/${s.id}`, { content: '必装正文 v2' });
    await c.ok('POST', '/api/team-skills', { skillId: s.id });
    assert.equal((await list(bot2)).find((x) => x.name === '团队必装').content, '必装正文 v2');
    // 取消必装：可以删了
    await c.ok('PUT', `/api/team-skills/${item.id}/required`, { required: false });
    assert.equal((await c.req('DELETE', `/api/skills/${onBot2.id}`)).status, 200);
    // 个人库的条目不能设必装
    const priv = await c.ok<any>('POST', '/api/team-skills', { skillId: (await mk('个人不能必装', 'x', bot)).id, scope: 'private' });
    assert.equal((await c.req('PUT', `/api/team-skills/${priv.id}/required`, { required: true })).status, 404);
  });

  it('使用统计：use_skill 调用和 /技能名 都计数', async () => {
    const s = await mk('统计技能', '做三件事：一二三，写得长一点。');
    assert.equal((await list()).find((x) => x.id === s.id).usage, null);
    const r1 = await chat(c, bot, '调用工具 use_skill {"name":"统计技能"}');
    await waitRun(c, r1.conversationId);
    const r2 = await chat(c, bot, '/统计技能 帮我做一下');
    await waitRun(c, r2.conversationId);
    const u = (await list()).find((x) => x.id === s.id).usage;
    assert.equal(u.count, 2);
    assert.ok(!Number.isNaN(Date.parse(u.lastUsedAt)));
  });

  it('删除技能：文件、历史、来源一起清理；复制 Bot 会带上文件', async () => {
    const s = await mk('要删的');
    const up = await upload(c, 'z.txt', Buffer.from('z'));
    await c.ok('POST', `/api/skills/${s.id}/files`, { uploadId: up });
    await c.ok('PATCH', `/api/skills/${s.id}`, { content: '改过' });
    const dup = await c.ok<any>('POST', `/api/bots/${bot}/duplicate`, {});
    const copy = (await list(dup.botId)).find((x) => x.name === '要删的');
    assert.deepEqual(copy.files, [{ path: 'z.txt', size: 1 }]);
    await c.ok('DELETE', `/api/skills/${s.id}`);
    assert.equal((await rawGet(c, `/api/skills/${s.id}/files`)).status, 404);
    assert.equal((await c.req('GET', `/api/skills/${s.id}/history`)).status, 404);
    // 副本不受影响
    assert.equal((await list(dup.botId)).find((x) => x.name === '要删的').files.length, 1);
  });

  it('安装技能（对话里 install_skill 用同一套逻辑）：GitHub 来源写进技能库、带文件；同名覆盖更新原技能；来源不对报错', async () => {
    const url = 'https://github.com/acme/skills/tree/main/skills/review';
    const r = await c.ok<any>('POST', `/api/bots/${bot}/skills/install-source`, { url, name: '装好的审代码' });
    assert.equal(r.created, true);
    assert.equal(r.skill.name, '装好的审代码');
    assert.equal(r.files, 2);
    const listed = (await list()).find((x) => x.name === '装好的审代码');
    assert.ok(listed, '设置页的技能列表里能看到');
    assert.equal(listed.files.length, 2);
    const again = await c.ok<any>('POST', `/api/bots/${bot}/skills/install-source`, { url, name: '装好的审代码' });
    assert.equal(again.created, false);
    assert.equal(again.skill.id, r.skill.id);
    assert.equal((await c.req('POST', `/api/bots/${bot}/skills/install-source`, {})).status, 400);
    const noMd = await c.req('POST', `/api/bots/${bot}/skills/install-source`, { url: 'https://github.com/acme/skills/tree/main/skills/empty' });
    assert.equal(noMd.status, 400);
    assert.match(noMd.json.error, /SKILL\.md/);
  });
});

describe('本机 Agent 原生技能同步', () => {
  it('写 .claude/skills/<slug>/SKILL.md，清理带标记的旧文件夹，不碰用户自己的', async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'ob-native-'));
    const filesRoot = await mkdtemp(path.join(os.tmpdir(), 'ob-native-files-'));
    await mkdir(path.join(filesRoot, 's1', 'scripts'), { recursive: true });
    await writeFile(path.join(filesRoot, 's1', 'scripts', 'a.sh'), 'echo 1');
    const root = path.join(cwd, '.claude', 'skills');
    await mkdir(path.join(root, 'mine'), { recursive: true });
    await writeFile(path.join(root, 'mine', 'SKILL.md'), '用户自己的');
    const rootFiles = (id: string) => path.join(filesRoot, id);

    assert.equal(skillSlug('review-code'), 'review-code');
    assert.match(skillSlug('周报'), /^skill-[0-9a-f]{8}$/);
    assert.equal(skillSlug('周报'), skillSlug('周报'));

    await syncNativeSkills(cwd, 'claude-code', [
      { id: 's1', name: 'review-code', description: '审代码: 看 diff', content: '# 步骤\n1. 看' },
      { id: 's2', name: '周报', description: '', content: '写周报' },
    ], rootFiles);
    const md = await readFile(path.join(root, 'review-code', 'SKILL.md'), 'utf8');
    assert.match(md, /^---\nname: review-code\ndescription: ".*Niuma Bot 技能「review-code」，用户输入 \/review-code 时会附上全文）"\n---/);
    assert.match(md, /# 步骤/);
    assert.equal(await readFile(path.join(root, 'review-code', 'scripts', 'a.sh'), 'utf8'), 'echo 1');
    await stat(path.join(root, 'review-code', '.openbot-managed'));
    const slug2 = skillSlug('周报');
    assert.match(await readFile(path.join(root, slug2, 'SKILL.md'), 'utf8'), new RegExp(`name: ${slug2}`));

    // 删掉一个技能：对应文件夹被清理，用户的不动
    await syncNativeSkills(cwd, 'claude-code', [{ id: 's1', name: 'review-code', description: 'd', content: '改了' }], rootFiles);
    assert.deepEqual((await readdir(root)).sort(), ['mine', 'review-code']);
    assert.equal(await readFile(path.join(root, 'mine', 'SKILL.md'), 'utf8'), '用户自己的');
    assert.match(await readFile(path.join(root, 'review-code', 'SKILL.md'), 'utf8'), /改了/);

    // Codex 用 .agents/skills
    await syncNativeSkills(cwd, 'codex', [{ id: 's1', name: 'review-code', description: 'd', content: 'x' }], rootFiles);
    await stat(path.join(cwd, '.agents', 'skills', 'review-code', 'SKILL.md'));
  });
});

describe('技能检查：要求确认却没写怎么算确认', () => {
  let c: Client;
  let bot: string;
  before(async () => {
    ({ c } = await newTeam('技能检查'));
    bot = (await mockBot(c, { approvalMode: 'auto' })).id;
  });

  it('接口保存和列表都带上检查结果；补上判定标准和兜底后提示消失', async () => {
    const s = await c.ok<any>('POST', `/api/bots/${bot}/skills`, { name: '发布声明', description: '发布', content: '## 发布\n设置AI声明，必须确认设置生效。' });
    assert.equal(s.lint.length, 1);
    assert.deepEqual(s.lint[0].missing, ['evidence', 'fallback']);
    const list = await c.ok<any[]>('GET', `/api/bots/${bot}/skills`);
    assert.equal(list.find((x) => x.id === s.id).lint.length, 1);
    const fixed = await c.ok<any>('PATCH', `/api/skills/${s.id}`, { content: '## 发布\n设置AI声明，必须确认设置生效：以详情页显示「作者声明」为准；最多复查一次，确认不了就停下来问用户。' });
    assert.deepEqual(fixed.lint, []);
  });

  it('Bot 用 save_skill 存了含糊的技能：工具结果里告诉它哪里没写清，可以补上再存', async () => {
    const r = await chat(c, bot, '存成含糊技能');
    const d = await waitRun(c, r.conversationId);
    const result = d.messages.flatMap((m: any) => (Array.isArray(m.content.content) ? m.content.content : [])).find((p: any) => p.type === 'tool-result' && p.toolName === 'save_skill');
    const out = result.output.value;
    assert.equal(out.ok, true, '只提示，照样保存');
    assert.match(out.check, /必须确认设置生效/);
    assert.match(out.check, /再保存一次/);
  });
});
