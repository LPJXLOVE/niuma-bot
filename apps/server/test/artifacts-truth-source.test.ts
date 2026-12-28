import './unit-env.js';
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../src/db/index.js';
import { isAllowedDeliverablePath, isMachineWorkingFile } from '../src/lib/artifacts.js';

describe('artifacts 单一事实源与过程文件过滤', () => {
  it('isMachineWorkingFile 识别面向机器的内部状态/清单/过程截图，归入 working', () => {
    for (const p of [
      '/workspace/tech-shorts/webhook/job-1/payload.json',
      '/workspace/tech-shorts/webhook/job-1/publish_status.json',
      '/workspace/tech-shorts/webhook/job-1/status-douyin.json',
      '/workspace/analytics/run_manifest.json',
      '/workspace/analytics/snapshot.json',
      '/workspace/analytics/local_inventory.json',
      '/workspace/tech-shorts/webhook/job-1/shipinhao_create_state.jpg',
      '/workspace/screenshots/shot-1798430161583.jpg',
    ]) {
      assert.equal(isMachineWorkingFile(p), true, `应识别为 working 过程文件：${p}`);
    }
  });

  it('isMachineWorkingFile 不误伤面向人的正式成品文件', () => {
    for (const p of [
      '/workspace/tech-shorts/webhook/job-1/publish_report.md',
      '/workspace/tech-shorts/webhook/job-1/video.mp4',
      '/workspace/tech-shorts/webhook/job-1/cover_3x4.png',
      '/workspace/analytics/weekly_review_bundle.zip',
      '/workspace/reports/q4-summary.pdf',
      '/workspace/data/export.json',
    ]) {
      assert.equal(isMachineWorkingFile(p), false, `不应误伤正式交付物：${p}`);
    }
  });

  it('isAllowedDeliverablePath 放行 Bot 自己的私有目录，拦截其他 Bot 私有目录与隐藏文件', () => {
    assert.equal(isAllowedDeliverablePath('/workspace/.bots/bot_a/douyin/report.md', 'bot_a'), true);
    assert.equal(isAllowedDeliverablePath('/workspace/reports/summary.md', 'bot_a'), true);
    assert.equal(isAllowedDeliverablePath('/workspace/.bots/bot_b/douyin/report.md', 'bot_a'), false);
    assert.equal(isAllowedDeliverablePath('/workspace/.bots/bot_a/.env', 'bot_a'), false);
    assert.equal(isAllowedDeliverablePath('/workspace/.browser-profile/Cookies', 'bot_a'), false);
    assert.equal(isAllowedDeliverablePath('/workspace/.git/config', 'bot_a'), false);
  });

  after(async () => {
    await pool.end();
  });
});
