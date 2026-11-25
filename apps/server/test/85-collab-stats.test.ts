import './unit-env.js';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { looksLikeCorrection } from '../src/lib/outcomes.js';
import { redis } from '../src/lib/redis.js';
import { chat, Client, mockBot, newTeam, waitRun } from './helpers.js';

after(() => { redis.disconnect(); });

describe('返工与目标达成埋点', () => {
  it('纠正式措辞才算返工，普通跟进不算', () => {
    for (const t of ['不对，重新写一遍', '这个不是我要的', '改一下标题', '漏了第二点', 'that is wrong, try again']) assert.ok(looksLikeCorrection(t), t);
    for (const t of ['谢谢，继续下一个', '再帮我查一下天气', '好的', '', 'x'.repeat(700) + '不对']) assert.ok(!looksLikeCorrection(t), t);
  });

  describe('端到端', () => {
    let c: Client, bot: string, conv: string;
    before(async () => {
      ({ c } = await newTeam('协作统计测试'));
      bot = (await mockBot(c)).id;
      conv = (await chat(c, bot, '你好')).conversationId;
      await waitRun(c, conv);
    });

    it('普通跟进不算返工；纠正式跟进和重新生成算返工，并指向上一次运行', async () => {
      await chat(c, bot, '谢谢，再说说别的', conv);
      await waitRun(c, conv);
      await chat(c, bot, '不对，重新写一遍', conv);
      await waitRun(c, conv);
      await c.ok('POST', `/api/conversations/${conv}/regenerate`);
      await waitRun(c, conv);
      const { kinds } = await c.ok('GET', '/api/collab-stats?days=1');
      const direct = kinds.find((k: any) => k.kind === 'direct');
      assert.equal(direct.userRuns, 4);
      assert.equal(direct.correctionRuns, 1);
      assert.equal(direct.regenerateRuns, 1);
      assert.equal(direct.reworkRate, 0.5);
    });

    it('👍 / 👎 记成这次运行的结果，覆盖率如实反映', async () => {
      const d = await c.ok('GET', `/api/conversations/${conv}`);
      const replies = d.messages.filter((m: any) => m.role === 'assistant');
      assert.ok(replies.length >= 2);
      await c.ok('POST', `/api/messages/${replies[0].id}/feedback`, { rating: 'up' });
      await c.ok('POST', `/api/messages/${replies[replies.length - 1].id}/feedback`, { rating: 'down' });
      const { kinds } = await c.ok('GET', '/api/collab-stats?days=1');
      const direct = kinds.find((k: any) => k.kind === 'direct');
      assert.equal(direct.achieved, 1);
      assert.equal(direct.failed, 1);
      assert.equal(direct.rated, 2);
      assert.equal(direct.achievedRate, 0.5);
      assert.ok(direct.ratedCoverage > 0 && direct.ratedCoverage < 1);
    });
  });
});
