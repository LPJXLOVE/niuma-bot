/**
 * 技能检查（src/lib/skill-lint.ts）：要求确认、却没写怎么算确认的地方要提示出来。
 * 用例来自真实技能（2026-11-30 校准）：根源那句要抓到；修改后的写法、以及语料里出现过的误报句式都不能报。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { lintMessage, lintSkill } from '../src/lib/skill-lint.ts';

/** 「科技短视频发布」修改前的 AI 声明一节：小红书声明面板打转的根源 */
const BEFORE = `## 各平台AI声明
B站：创作声明→AI生成/含AI生成内容。视频号：视频标注→含AI生成内容。头条：作品声明→AI生成。抖音：内容由AI生成。小红书：笔记含AI合成内容。入口名称随实际界面核验，必须确认设置生效。任何平台入口缺失、置灰或无法确认时暂停该平台并问用户，不能绕过。
用户要求对外正文不放声明文字和URL时遵守，内置AI标注仍必须设置；其他情况下AI制作说明须符合实际。
`;

/** 修改后：写了判定标准（以截图为准、详情页显示的声明为最终凭证）和兜底（最多复查一次，确认不了就停下问用户） */
const AFTER = `## 各平台AI声明
B站：创作声明→AI生成/含AI生成内容。小红书：笔记内容声明→含 AI 合成内容。入口名称随实际界面核验，必须确认设置生效。确认方式：设置后当场看一次界面确认（勾选、开关这类状态文字读数常常没有，以截图为准），确认了就记下，不再反复回去核对；发布后以作品详情页或作品管理里显示的声明为最终凭证。同一处最多复查一次，仍无法确认，或入口缺失、置灰时，暂停该平台并问用户，不能绕过，也不要原地重复操作。
`;

describe('技能检查：确认要写清怎么算确认', () => {
  it('修改前的写法：抓到「必须确认设置生效」，缺的是判定标准', () => {
    const w = lintSkill(BEFORE);
    assert.equal(w.length, 1);
    assert.match(w[0].excerpt, /必须确认设置生效/);
    assert.equal(w[0].section, '各平台AI声明');
    assert.deepEqual(w[0].missing, ['evidence']);
  });

  it('修改后的写法：同一节里写了判定标准和兜底，不再提示', () => {
    assert.deepEqual(lintSkill(AFTER), []);
  });

  it('判定标准和兜底都没写：两样都提示', () => {
    const w = lintSkill('## 发布\n发布后确认上传成功。\n');
    assert.deepEqual(w[0].missing, ['evidence', 'fallback']);
  });

  it('真实技能里出现过的误报句式都不报', () => {
    for (const s of [
      '新作品：上传已确认的最终MP4，待处理完成；', // 「已确认的」是形容词
      '说明已发布/审核中/公开核验通过的准确阶段、双封面状态和待办。', // 修饰语
      '不把格式与几何检查通过等同于画质通过。', // 否定句
      '任何平台声明缺失、置灰或无法确认生效时，暂停该平台并询问用户，不绕过声明发布。', // 这本身就是兜底
      '登录、验证码或二次验证通过request_human_takeover由用户本人完成，完成后继续既有任务。', // 「通过」= 借助
      '实际完成的QA结果、待人耳检查项、版权顾虑与未完成事项。', // 名词、否定
      '发布前必须核对昵称及抖音号；', // 要核对的东西本身就具体
      '三种尺寸都核对无缺字、无遮挡。', // 标准本身可观察
    ]) {
      assert.deepEqual(lintSkill(`## 某节\n${s}\n`), [], s);
    }
  });

  it('英文技能也检查', () => {
    assert.equal(lintSkill('## Publish\nMake sure the setting took effect.\n').length, 1);
    assert.deepEqual(lintSkill("## Publish\nMake sure the setting took effect: the detail page shows the AI label. If you can't tell after one check, stop and ask the user.\n"), []);
  });

  it('说明文字：列出位置和缺什么，并给出补法', () => {
    const msg = lintMessage(lintSkill(BEFORE));
    assert.match(msg, /1 处要求确认/);
    assert.match(msg, /「各平台AI声明」里「.*必须确认设置生效。?」：没写看到什么才算确认/);
    assert.match(msg, /以哪里显示什么为准/);
    assert.equal(lintMessage([]), '');
  });
});
