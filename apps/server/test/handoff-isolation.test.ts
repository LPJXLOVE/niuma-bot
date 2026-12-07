import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isOthersPrivate, privateDirOf } from '../src/lib/bot-dir.ts';

describe('点对点文件交接的私有收件箱隔离', () => {
  it('投递到接收方私有 inbox 的文件仅接收方可读，对第三方 Bot 属于受保护私有目录', () => {
    const techBlogger = 'bot_emmukww1myrit35r';
    const douyinVibe = 'bot_lxh49gda8jw3z7uc';
    const dest = `${privateDirOf(techBlogger)}/inbox/from-Claude_视频剪辑/final.mp4`;

    assert.equal(isOthersPrivate(techBlogger, dest), false, '接收方自己可以读取收件箱文件');
    assert.equal(isOthersPrivate(douyinVibe, dest), true, '第三方 Bot 物理上不可读取别人的收件箱');
  });
});
