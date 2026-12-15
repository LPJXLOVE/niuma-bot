import './unit-env.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import {
  clearSkillDiscoverCache,
  discoverBotSkills,
  findActiveDiscoveredSkillByName,
  readDiscoveredSkillContent,
  readDiscoveredSkillRaw,
} from '../src/lib/skill-discover.js';
import { isRepoNoisePath } from '../src/lib/skill-import.js';

async function withTempDirs(fn: (home: string, cwd: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), 'openbot-skill-discover-'));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'proj');
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  try {
    clearSkillDiscoverCache();
    await fn(home, cwd);
  } finally {
    clearSkillDiscoverCache();
    await rm(root, { recursive: true, force: true });
  }
}

async function writeSkill(base: string, slug: string, md: string, extra?: Record<string, string>) {
  const dir = path.join(base, slug);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'SKILL.md'), md, 'utf8');
  if (extra) {
    for (const [rel, content] of Object.entries(extra)) {
      const full = path.join(dir, ...rel.split('/'));
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content, 'utf8');
    }
  }
  return dir;
}

it('按引擎区分 activeForEngine，跳过 .openbot-managed，并正确标记 shadowedByBot 与 disable-model-invocation', async () => {
  await withTempDirs(async (home, cwd) => {
    const wsClaude = path.join(cwd, '.claude', 'skills');
    const glAgents = path.join(home, '.agents', 'skills');

    // 工作区 Claude 技能（手动触发）
    await writeSkill(
      wsClaude,
      'deploy-prod',
      '---\nname: deploy-prod\ndescription: Deploy safely to production\ndisable-model-invocation: true\n---\n\nRun deploy steps.',
      { 'scripts/check.sh': '#!/bin/sh\necho ok\n' },
    );

    // OpenBot 自己同步出去的托管目录：应被跳过
    const managedDir = await writeSkill(wsClaude, 'managed-one', '---\nname: managed-one\ndescription: synced\n---\n\nbody');
    await writeFile(path.join(managedDir, '.openbot-managed'), 'abc123', 'utf8');

    // 本机全局 .agents/skills 技能
    await writeSkill(
      glAgents,
      'video-cut',
      '---\nname: video-cut\ndescription: Cut short videos\n---\n\nCut steps.',
    );

    // 1. claude-code 引擎：.claude/skills 生效，.agents/skills 仅发现（未生效）
    const claudeRes = await discoverBotSkills(
      { id: 'bot_1', engine: 'claude-code', agentConfig: { cwd } },
      ['video-cut'],
      { homeDir: home, cwd, refresh: true },
    );
    assert.equal(claudeRes.items.length, 2);
    assert.equal(claudeRes.items.some((x) => x.name === 'managed-one'), false);

    const deploy = claudeRes.items.find((x) => x.name === 'deploy-prod')!;
    assert.equal(deploy.scope, 'workspace');
    assert.equal(deploy.activeForEngine, true);
    assert.equal(deploy.shadowedByBot, false);
    assert.equal(deploy.disableModelInvocation, true);
    assert.equal(deploy.fileCount, 1);

    const video = claudeRes.items.find((x) => x.name === 'video-cut')!;
    assert.equal(video.scope, 'global');
    assert.equal(video.activeForEngine, false);
    assert.equal(video.shadowedByBot, true);

    // 2. codex 引擎：.agents/skills 生效，.claude/skills 未生效
    const codexRes = await discoverBotSkills(
      { id: 'bot_2', engine: 'codex', agentConfig: { cwd } },
      [],
      { homeDir: home, cwd, refresh: true },
    );
    assert.equal(codexRes.items.find((x) => x.name === 'video-cut')?.activeForEngine, true);
    assert.equal(codexRes.items.find((x) => x.name === 'deploy-prod')?.activeForEngine, false);

    // 3. model 引擎：所有本机技能均为 activeForEngine: false（真相原则）
    const modelRes = await discoverBotSkills(
      { id: 'bot_3', engine: 'model' },
      [],
      { homeDir: home, cwd, refresh: true },
    );
    assert.equal(modelRes.items.every((x) => x.activeForEngine === false), true);
  });
});

it('软链接跨目录共享同一个物理技能时去重，且任一路径对当前引擎生效即标为 activeForEngine', async () => {
  await withTempDirs(async (home, cwd) => {
    const glAgents = path.join(home, '.agents', 'skills');
    const glClaude = path.join(home, '.claude', 'skills');
    const realDir = await writeSkill(glAgents, 'shared-skill', '---\nname: shared-skill\ndescription: Shared via symlink\n---\n\nBody.');
    await mkdir(glClaude, { recursive: true });
    await symlink(realDir, path.join(glClaude, 'shared-skill'));

    const claudeRes = await discoverBotSkills(
      { id: 'bot_c', engine: 'claude-code' },
      [],
      { homeDir: home, cwd: null, refresh: true },
    );
    assert.equal(claudeRes.items.length, 1);
    assert.equal(claudeRes.items[0].name, 'shared-skill');
    assert.equal(claudeRes.items[0].activeForEngine, true);
  });
});

it('支持按 id 预览正文、读取原始文件包、以及按名称展开已生效的本机技能', async () => {
  await withTempDirs(async (home, cwd) => {
    const glAgents = path.join(home, '.agents', 'skills');
    await writeSkill(
      glAgents,
      'audit-deck',
      '---\nname: audit-deck\ndescription: Audit PPTX\n---\n\nStep 1: Check layout.',
      { 'ref/rules.md': '# Rules\nNo overflow.' },
    );

    const bot = { id: 'bot_a', engine: 'antigravity' };
    const list = await discoverBotSkills(bot, [], { homeDir: home, cwd: null, refresh: true });
    assert.equal(list.items.length, 1);
    const id = list.items[0].id;

    const preview = await readDiscoveredSkillContent(bot, [], id, { homeDir: home, cwd: null });
    assert.ok(preview);
    assert.equal(preview.content, 'Step 1: Check layout.');
    assert.deepEqual(preview.files.map((f) => f.path), ['ref/rules.md']);

    const raw = await readDiscoveredSkillRaw(bot, id, { homeDir: home, cwd: null });
    assert.ok(raw);
    assert.equal(raw.files.get('ref/rules.md')?.toString('utf8'), '# Rules\nNo overflow.');

    // 对 antigravity 生效 → 能按名展开
    const active = await findActiveDiscoveredSkillByName(bot, 'audit-deck', { homeDir: home, cwd: null });
    assert.ok(active);
    assert.equal(active.content, 'Step 1: Check layout.');
    assert.equal(active.fileCount, 1);

    // 对 model 引擎未生效 → 不展开
    const inactive = await findActiveDiscoveredSkillByName({ id: 'bot_m', engine: 'model' }, 'audit-deck', { homeDir: home, cwd: null });
    assert.equal(inactive, null);
  });
});

it('isRepoNoisePath 过滤仓库杂项文件但保留正常技能资产', () => {
  assert.equal(isRepoNoisePath('.gitignore'), true);
  assert.equal(isRepoNoisePath('LICENSE'), true);
  assert.equal(isRepoNoisePath('.github/workflows/ci.yml'), true);
  assert.equal(isRepoNoisePath('node_modules/pkg/index.js'), true);
  assert.equal(isRepoNoisePath('scripts/check.py'), false);
  assert.equal(isRepoNoisePath('references/rules.md'), false);
  assert.equal(isRepoNoisePath('SKILL.md'), false);
});
