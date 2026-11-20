import './unit-env.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { matchSkills, skillMatchHint } from '../src/lib/skill-match.js';
import { buildTaskContext, teamContext } from '../src/agent/prompt.js';
import { BUILTIN_BOT_AVATARS, matchProviderAndModel, pickDistinctAvatar } from '../src/lib/create-bot.js';
import { domainMatches } from '../src/lib/vault.js';

const SKILLS = [
  { name: '抖音口播', description: '制作竖屏抖音口播短视频，含字幕与响度规范' },
  { name: '周报汇总', description: '汇总团队本周 GitHub 提交与进展，生成管理层周报' },
  { name: 'code-review', description: 'Review pull requests for bugs and security issues' },
];

it('精确命中技能名与中文 bigram 命中，不误报无关问题', () => {
  assert.deepEqual(matchSkills(SKILLS, '帮我做一期抖音口播短视频').map((s) => s.name), ['抖音口播']);
  assert.deepEqual(matchSkills(SKILLS, '请把这周进展整理成周报汇总').map((s) => s.name), ['周报汇总']);
  assert.deepEqual(matchSkills(SKILLS, '今天上海天气怎么样'), []);
});

it('用户已经显式 /技能名 调用时不再重复提醒', () => {
  assert.equal(skillMatchHint(SKILLS, '/抖音口播 帮我做一期视频', 'model'), '');
  assert.equal(skillMatchHint(SKILLS, '【用户调用了技能 /抖音口播】做一期视频', 'model'), '');
});

it('分别生成内置模型与本机 Agent 的精准提示文案', () => {
  const m = skillMatchHint(SKILLS, '帮我做一期抖音口播', 'model');
  assert.ok(m.includes('use_skill'));
  assert.ok(m.includes('/抖音口播'));

  const ext = skillMatchHint(SKILLS, '帮我做一期抖音口播', 'external');
  assert.ok(ext.includes('SKILL.md'));
  assert.ok(ext.includes('/抖音口播'));
});

it('teamContext 仅在允许分派或群聊时展示队友技能，普通单兵任务省略以节省 Token', () => {
  const roster = [{ id: 'bot_v', name: '抖音Vibe', role: '短视频剪辑与包装', ready: true, skills: ['抖音口播', '封面设计'] }];
  const withDelegate = teamContext(roster, 'user', false, true, true);
  assert.ok(withDelegate.includes('｜技能：/抖音口播、/封面设计'));

  const solo = teamContext(roster, 'user', false, false, false);
  assert.equal(solo.includes('｜技能：'), false);
});

it('未设置 role 的 Bot 显式声明通用助理身份，且队友职责自动剥离第二人称「你是」防串角色', () => {
  const taskCtx = buildTaskContext({
    bot: { id: 'bot_ds', name: 'DeekSeek', role: '' } as any,
    memories: [],
    skills: [],
    mcpErrors: [],
    trigger: 'user',
  });
  assert.ok(taskCtx.includes('## 你的角色'));
  assert.ok(taskCtx.includes('你是「DeekSeek」（通用 AI 助理'));

  const teamCtx = teamContext(
    [{ id: 'bot_vis', name: 'AI 内容视觉策划', role: '你是 Jason 的 AI 自媒体团队视觉策划，负责账号视觉风格', ready: true }],
    'user',
    false,
    false,
    false,
  );
  assert.ok(teamCtx.includes('## 其他团队成员（你的队友，不是你本人）'));
  assert.ok(teamCtx.includes('｜队友职责：Jason 的 AI 自媒体团队视觉策划'));
  assert.equal(teamCtx.includes('｜你是 Jason'), false);
});

it('create_bot 模型与服务商匹配：支持按服务商名、模型精确名或子串模糊匹配，未配置时返回 null', () => {
  const providers = [
    { id: 'prov_1', name: 'OpenAI 主力', kind: 'openai', models: ['gpt-6.1-sol', 'gpt-6.1-mini'] },
    { id: 'prov_2', name: 'DeepSeek 官方', kind: 'openai-compatible', models: ['deepseek-flash', 'deepseek-reasoner'] },
  ] as any[];

  // 只指定服务商名称
  assert.deepEqual(matchProviderAndModel(providers, 'DeepSeek', undefined), {
    providerId: 'prov_2',
    providerName: 'DeepSeek 官方',
    modelId: 'deepseek-flash',
  });

  // 只指定模型子串
  assert.deepEqual(matchProviderAndModel(providers, undefined, 'reasoner'), {
    providerId: 'prov_2',
    providerName: 'DeepSeek 官方',
    modelId: 'deepseek-reasoner',
  });

  // 指定尚未配置的服务商或模型（如 Claude / Opus 5.5）→ 返回 null 以便向主 Bot 返回可用清单
  assert.equal(matchProviderAndModel(providers, 'Claude', 'opus-5.5'), null);
});

it('pickDistinctAvatar 自动轮换团队内使用最少的内置头像，连续创建不会全部落成同一个灰色头像', () => {
  const used: string[] = [];
  for (let i = 0; i < BUILTIN_BOT_AVATARS.length; i++) {
    const next = pickDistinctAvatar(used, `Bot-${i}`);
    assert.equal(used.includes(next), false);
    used.push(next);
  }
  assert.equal(new Set(used).size, BUILTIN_BOT_AVATARS.length);
});

it('browser_fill_secret 域名强校验：放行同域与子域，拦截钓鱼后缀与非 HTTP 协议', () => {
  assert.equal(domainMatches('xiaohongshu.com', 'https://creator.xiaohongshu.com/login'), true);
  assert.equal(domainMatches('https://*.github.com/login', 'https://github.com/session'), true);
  assert.equal(domainMatches('douyin.com, creator.douyin.com', 'https://creator.douyin.com/'), true);

  assert.equal(domainMatches('xiaohongshu.com', 'https://evil-xiaohongshu.com/login'), false);
  assert.equal(domainMatches('xiaohongshu.com', 'https://xiaohongshu.com.evil.com/login'), false);
  assert.equal(domainMatches('xiaohongshu.com', 'javascript:alert(1)'), false);
  assert.equal(domainMatches('xiaohongshu.com', 'file:///etc/passwd'), false);
});
