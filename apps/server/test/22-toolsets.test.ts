import './unit-env.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { tool } from 'ai';
import { z } from 'zod';
import { initialGroups, MCP_LAZY_MIN_CHARS, mcpLazyGroups, mcpPreloadGroups, toolsUsedIn, withToolLoading } from '../src/agent/toolsets.js';
import { jsonSchema } from 'ai';
import { pruneOldBrowserSnapshots } from '../src/agent/context.js';

const t = () => tool({ description: 'x', inputSchema: z.object({}), execute: async () => ({}) });
const names = ['bash', 'read_file', 'write_file', 'remember', 'browser_navigate', 'browser_click', 'list_secrets', 'browser_fill_secret', 'list_bots', 'delegate_task', 'mcp__notion__search', 'handoff'];
const all = () => Object.fromEntries(names.map((n) => [n, t()]));

describe('按任务加载工具', () => {
  it('根据消息预先加载', () => {
    const g = (text: string, extra: any = {}) => [...initialGroups({ text, usedTools: [], isPrimary: false, trigger: 'user', ...extra })].sort();
    assert.deepEqual(g('把 sales.csv 按地区汇总'), []);
    assert.deepEqual(g('打开 https://example.com 看看'), ['browser']);
    assert.deepEqual(g('用浏览器打开 file:///workspace/a.html'), ['browser']);
    assert.deepEqual(g('用保存的账号登录后台'), ['browser', 'vault']);
    assert.deepEqual(g('把这个任务委派给研究员'), ['team']);
    assert.deepEqual(g('帮我新建一位科技助理'), ['team']);
    assert.deepEqual(g('帮我拉个群讨论首页改版'), ['team']);
    assert.deepEqual(g('Create a research agent'), ['team']);
    assert.deepEqual(g('继续', { trigger: 'callback' }), ['team']);
    assert.deepEqual(g('整理竞品动态', { isPrimary: true }), ['team'], '主 Bot 不依赖显式委派关键词');
    assert.deepEqual(g('整理竞品动态', { trigger: 'delegate' }), ['team']);
    assert.deepEqual(g('继续', { usedTools: ['browser_click'] }), ['browser'], '对话里用过的分组保持加载');
  });

  it('未加载的分组不发给模型；enable_tools 之后从下一步开始可用；不在分组里的工具始终加载', async () => {
    const enabled = initialGroups({ text: '汇总数据', usedTools: [], isPrimary: false, trigger: 'user' });
    const l = withToolLoading(all(), enabled);
    const step1 = l.activeTools();
    assert.ok(step1.includes('bash') && step1.includes('mcp__notion__search') && step1.includes('handoff') && step1.includes('enable_tools'));
    assert.ok(!step1.includes('browser_navigate') && !step1.includes('list_secrets') && !step1.includes('delegate_task'));
    assert.match((l.tools.enable_tools as any).description, /browser：浏览器/);
    await (l.tools.enable_tools as any).execute({ groups: ['vault'] }, {});
    const step2 = l.activeTools();
    assert.ok(step2.includes('browser_fill_secret') && step2.includes('browser_navigate'), 'vault 依赖 browser，一起加载');
    assert.ok(!step2.includes('delegate_task'));
    await (l.tools.enable_tools as any).execute({ groups: ['team'] }, {});
    assert.ok(!l.activeTools().includes('enable_tools'), '全部加载后不再提供 enable_tools');
  });

  it('enable_tools 的说明只列出还没加载的分组（否则模型会重复加载）', () => {
    const l = withToolLoading(all(), new Set(['browser']));
    const d = (l.tools.enable_tools as any).description as string;
    assert.doesNotMatch(d, /- browser：/);
    assert.match(d, /- vault：/);
    assert.match(d, /已经加载、可以直接用的：browser/);
  });

  it('Bot 限定了工具、没有可按需加载的分组时，不加 enable_tools', () => {
    const l = withToolLoading({ bash: t(), read_file: t() }, new Set());
    assert.ok(!('enable_tools' in l.tools));
    assert.deepEqual(l.activeTools(), ['bash', 'read_file']);
  });

  it('从历史里找用过的工具', () => {
    const rows = [
      { role: 'user', content: { role: 'user', content: 'hi' } },
      { role: 'assistant', content: { role: 'assistant', content: [{ type: 'tool-call', toolName: 'browser_click' }, { type: 'text', text: 'x' }] } },
    ];
    assert.deepEqual(toolsUsedIn(rows), ['browser_click']);
  });

  describe('体积大的 MCP 连接器按需加载', () => {
    // 模拟一个大连接器（Notion：工具多、参数说明长）和一个小连接器
    const big = (i: number) => tool({ description: `notion tool ${i}`, inputSchema: jsonSchema({ type: 'object', properties: { q: { type: 'string', description: 'x'.repeat(2000) } } }) as any, execute: async () => ({}) });
    const tools = () => ({
      ...all(),
      ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`mcp__Notion__notion-op${i}`, big(i)])),
      mcp__github__search: t(),
    });

    it('大连接器自成一个分组；小连接器（说明不到门槛）仍然始终加载', () => {
      const groups = mcpLazyGroups(tools());
      assert.deepEqual([...groups.keys()], ['mcp:Notion']);
      assert.equal(groups.get('mcp:Notion')!.length, 8);
      assert.ok(MCP_LAZY_MIN_CHARS > 1000);
    });

    it('默认不发给模型，enable_tools 里列出来；加载后下一步可用', async () => {
      const l = withToolLoading(tools(), initialGroups({ text: '汇总数据', usedTools: [], isPrimary: false, trigger: 'user' }));
      const step1 = l.activeTools();
      assert.ok(!step1.some((n) => n.startsWith('mcp__Notion__')), '没提到 Notion：不发 Notion 工具');
      assert.ok(step1.includes('mcp__github__search') && step1.includes('mcp__notion__search'), '小连接器照旧');
      assert.match((l.tools.enable_tools as any).description, /mcp:Notion：连接器「Notion」的 8 个工具：notion-op0、.*notion-op7/, '列出全部工具名，模型才知道这个连接器能做什么');
      await (l.tools.enable_tools as any).execute({ groups: ['mcp:Notion'] }, {});
      assert.ok(l.activeTools().includes('mcp__Notion__notion-op3'));
    });

    it('提到连接器名字（不分大小写、@ 也算）或对话里用过它的工具：预先加载', () => {
      const pre = (text: string, usedTools: string[] = []) => mcpPreloadGroups(tools(), { text, usedTools });
      assert.deepEqual(pre('把会议纪要存到 notion'), ['mcp:Notion']);
      assert.deepEqual(pre('@Notion 查一下上周的周报'), ['mcp:Notion']);
      assert.deepEqual(pre('继续', ['mcp__Notion__notion-op2']), ['mcp:Notion']);
      assert.deepEqual(pre('汇总数据'), []);
    });
  });

  it('低频分组（pages / skills）按意图预加载', () => {
    const g = (text: string) => [...initialGroups({ text, usedTools: [], isPrimary: false, trigger: 'user' })].sort();
    assert.deepEqual(g('帮我做一个 Canvas 数据看板'), ['pages']);
    assert.deepEqual(g('把这个流程保存成技能'), ['skills']);
    assert.deepEqual(g('今天天气怎么样'), []);
  });

  it('折叠多步浏览中较早的 browser_snapshot，只保留最近 2 次完整内容', () => {
    const snap = (url: string, title: string, body: string) => ({
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId: url, toolName: 'browser_snapshot', output: { type: 'text', value: JSON.stringify({ url, title, text: body }) } }],
    });
    const msgs = [
      { role: 'user', content: '查三个页面' },
      snap('https://a.com', 'A', 'A'.repeat(5000)),
      snap('https://b.com', 'B', 'B'.repeat(5000)),
      snap('https://c.com', 'C', 'C'.repeat(5000)),
    ];
    const pruned = pruneOldBrowserSnapshots(msgs, 2, { batch: 1 });
    const first = JSON.parse((pruned[1].content as any)[0].output.value);
    assert.equal(first.url, 'https://a.com');
    assert.equal(first.title, 'A');
    assert.equal(first.text, undefined);
    assert.match(first.note, /已折叠/);
    // 最近 2 次保持完整
    assert.equal(JSON.parse((pruned[2].content as any)[0].output.value).text.length, 5000);
    assert.equal(JSON.parse((pruned[3].content as any)[0].output.value).text.length, 5000);
  });

  // 折叠改动之前的内容会让提示缓存退回很早的位置（实测）：攒够一批再折，而不是每来一张新快照就折一张旧的
  describe('分批折叠快照（少让提示缓存失效）', () => {
    const snap = (n: number, toolName = 'browser_snapshot', body = 'x'.repeat(2000)) => ({
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId: `c${n}`, toolName, output: { type: 'text', value: JSON.stringify({ url: `https://s${n}.com`, title: `S${n}`, text: body }) } }],
    });
    const isFolded = (m: any) => /已折叠/.test(m.content[0].output.value);
    const run = (count: number, toolName?: string) => {
      // 模拟逐步运行：每步新来一张快照，上一步折叠的结果带到下一步（AI SDK 的行为）
      let msgs: any[] = [{ role: 'user', content: '开始' }];
      const foldSteps: number[] = [];
      for (let i = 1; i <= count; i++) {
        const next = pruneOldBrowserSnapshots([...msgs, snap(i, toolName)]);
        if (next.slice(0, msgs.length).some((m, k) => m !== msgs[k])) foldSteps.push(i);
        msgs = next;
      }
      return { msgs, foldSteps };
    };

    it('浏览器：没折叠的攒到 10 张才一次折到 2 张；折过的不再改动', () => {
      const { msgs, foldSteps } = run(18);
      assert.deepEqual(foldSteps, [10, 18], '只在这几步改动了之前的内容');
      assert.deepEqual(msgs.slice(1).map(isFolded), [...Array(16).fill(true), false, false]);
    });

    it('手机：保留 1 张，攒到 5 张才折', () => {
      const { msgs, foldSteps } = run(9, 'mobile_snapshot');
      assert.deepEqual(foldSteps, [5, 9]);
      assert.deepEqual(msgs.slice(1).map(isFolded), [...Array(8).fill(true), false]);
    });

    it('普通文字页面（一张约 3.8 万字符，估算约 1.9 万 token）超过预算上限时提前折叠', () => {
      let msgs: any[] = [{ role: 'user', content: '开始' }];
      const foldSteps: number[] = [];
      for (let i = 1; i <= 10; i++) {
        const next = pruneOldBrowserSnapshots([...msgs, snap(i, 'browser_snapshot', 'x'.repeat(37_000))]);
        if (next.slice(0, msgs.length).some((m, k) => m !== msgs[k])) foldSteps.push(i);
        msgs = next;
      }
      assert.deepEqual(foldSteps, [9]);
    });

    it('没到批量但没折叠的快照太大（特别大的页面）：提前折叠', () => {
      const big = 'x'.repeat(110_000); // 估算约 5.5 万 token
      const msgs = [{ role: 'user', content: '开始' }, snap(1, 'browser_snapshot', big), snap(2, 'browser_snapshot', big), snap(3, 'browser_snapshot', big)];
      const out = pruneOldBrowserSnapshots(msgs);
      assert.deepEqual(out.slice(1).map(isFolded), [true, false, false]);
    });

    it('不需要折叠时原样返回同一个数组（不触发多余的消息替换）', () => {
      const msgs = [{ role: 'user', content: '开始' }, snap(1), snap(2), snap(3)];
      assert.equal(pruneOldBrowserSnapshots(msgs), msgs);
    });

    it('所有返回快照的浏览器动作（navigate/click/run/wait）共享分批折叠，且保留 run/wait 结果元数据', () => {
      const make = (n: number, toolName: string, extra: Record<string, unknown> = {}) => ({
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: `m${n}`, toolName, output: { type: 'json', value: { url: `https://p${n}.com`, title: `P${n}`, interactiveElements: '[1] button "A"\n'.repeat(100), text: 'T'.repeat(6000), ...extra } } }],
      });
      const seq = [
        make(1, 'browser_navigate'),
        make(2, 'browser_click'),
        make(3, 'browser_run', { run: { ok: true, completed: 3, total: 3 } }),
        make(4, 'browser_wait', { wait: { result: 'met', matched: '上传成功', waitedSec: 2.1 } }),
        make(5, 'browser_click'),
        make(6, 'browser_snapshot'),
      ];
      const out = pruneOldBrowserSnapshots([{ role: 'user', content: 'go' }, ...seq], 2, { batch: 4 });
      assert.deepEqual(out.slice(1).map(isFolded), [true, true, true, true, false, false]);
      const runFolded = JSON.parse(out[3].content[0].output.value);
      assert.deepEqual(runFolded.run, { ok: true, completed: 3, total: 3 });
      assert.equal(runFolded.interactiveElements, undefined);
      const waitFolded = JSON.parse(out[4].content[0].output.value);
      assert.equal(waitFolded.wait.result, 'met');
      assert.equal(waitFolded.text, undefined);
    });

    it('browser_screenshot 独立分批折叠，保留最新 1 张完整截图，旧图保留 path/url 摘要', () => {
      const shot = (n: number) => ({
        role: 'tool',
        content: [{
          type: 'tool-result',
          toolCallId: `s${n}`,
          toolName: 'browser_screenshot',
          output: {
            type: 'content',
            value: [
              { type: 'text', text: `截图已保存：/workspace/screenshots/shot-${n}.jpg（https://s${n}.com）` },
              { type: 'file', mediaType: 'image/jpeg', data: { type: 'data', data: 'A'.repeat(20_000) } },
            ],
          },
        }],
      });
      let msgs: any[] = [{ role: 'user', content: '截图' }];
      const foldSteps: number[] = [];
      for (let i = 1; i <= 9; i++) {
        const next = pruneOldBrowserSnapshots([...msgs, shot(i)]);
        if (next.slice(0, msgs.length).some((m, k) => m !== msgs[k])) foldSteps.push(i);
        msgs = next;
      }
      assert.deepEqual(foldSteps, [5, 9]);
      assert.deepEqual(msgs.slice(1).map(isFolded), [...Array(8).fill(true), false]);
      const folded = JSON.parse(msgs[1].content[0].output.value);
      assert.match(folded.summary, /shot-1\.jpg/);
      assert.equal(msgs[9].content[0].output.type, 'content');
    });
  });
});
