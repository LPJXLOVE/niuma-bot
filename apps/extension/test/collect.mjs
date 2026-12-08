// 共用的 collect（sandbox/browser-dom.mjs）两种模式的对照测试，直接在 Chromium 里跑，不需要扩展。
//   默认模式（云电脑）：每次重新编号，写 data-ob-ref 属性——这是云电脑一直以来的行为，不能变。
//   stable 模式（扩展）：编号稳定，不写 DOM。
import { createRequire } from 'node:module';
import { collect } from '../../../sandbox/browser-dom.mjs';
const require = createRequire(new URL('../../server/package.json', import.meta.url));
const { chromium } = require('playwright');
const check = (c, m) => { console.log(c ? '✔' : '✘', m); if (!c) process.exitCode = 1; };

const browser = await chromium.launch({ executablePath: process.env.CHROME_EXE || undefined, channel: process.env.CHROME_EXE ? undefined : 'chromium' });
const page = await browser.newPage();
await page.setContent(`<button>搜索</button><a href="/x">首页</a><input type=password value=hunter2 placeholder=密码>
  <input autocomplete="one-time-code" value="246810" placeholder="验证码"><input autocomplete="cc-number" value="4111111111111111" placeholder="卡号">
  <input placeholder="昵称" value="牛马"><input type=text style="-webkit-text-security:disc" value="伪密码123" placeholder="伪密码">`);
const parse = (r) => r.elements.map((l) => l.match(/^\[([\d.]+)\] \S+ "(.*?)"/)).filter(Boolean).map((m) => [m[1], m[2]]);

// 默认模式
const a = await page.evaluate(collect, { prefix: '', max: 300 });
check(parse(a).length === a.elements.length && a.elements.every((l) => /^\[\d+\] /.test(l)), '默认模式：输出格式和服务端解析用的正则一致');
check(JSON.stringify(a).includes('epoch') === false, '默认模式：没有 epoch');
check((await page.evaluate(() => document.querySelectorAll('[data-ob-ref]').length)) === a.elements.length, '默认模式：每个元素的 data-ob-ref 属性都写了（云电脑靠它找元素）');
await page.evaluate(() => document.body.prepend(Object.assign(document.createElement('button'), { textContent: '新按钮' })));
const b = await page.evaluate(collect, { prefix: '', max: 300 });
check(parse(b)[0][1] === '新按钮' && parse(b)[0][0] === '1' && parse(b).find(([, t]) => t === '搜索')[0] === '2', '默认模式：每次重新编号（插入元素后「搜索」从 1 变成 2），这是云电脑的既有行为');
const txt = JSON.stringify(a);
for (const secret of ['hunter2', '246810', '4111111111111111', '伪密码123']) check(!txt.includes(secret), `默认模式：敏感内容 ${secret} 不进快照`);
check(txt.includes('牛马'), '默认模式：普通输入框的内容照常显示');

// 稳定模式
await page.reload();
await page.setContent(`<button>搜索</button><a href="/x">首页</a><input autocomplete="one-time-code" value="246810" placeholder="验证码">`);
const s1 = await page.evaluate(collect, { prefix: '', max: 300, stable: true });
check(typeof s1.epoch === 'string', '稳定模式：返回 epoch');
check((await page.evaluate(() => document.querySelectorAll('[data-ob-ref]').length)) === 0, '稳定模式：不写 DOM');
const id1 = parse(s1).find(([, t]) => t === '搜索')[0];
await page.evaluate(() => document.body.prepend(Object.assign(document.createElement('button'), { textContent: '新按钮' })));
const s2 = await page.evaluate(collect, { prefix: '', max: 300, stable: true });
check(parse(s2).find(([, t]) => t === '搜索')[0] === id1 && s2.epoch === s1.epoch, `稳定模式：插入元素后「搜索」仍是 ${id1}`);
check(await page.evaluate((id) => window.__obResolve(id)?.textContent, id1) === '搜索', '稳定模式：__obResolve 能按编号找回元素');
await page.evaluate(() => document.querySelector('button:not(:first-child)')?.remove());
check(await page.evaluate((id) => window.__obResolve(id), id1) === null, '稳定模式：元素被移除后找不到，而不是点到别的');
check(!JSON.stringify(s2).includes('246810'), '稳定模式：验证码不进快照');
// 稳定模式 + 编号段：新文档的编号和旧文档不重叠，旧编号在新文档里找不到
await page.goto('about:blank'); // setContent 不会新建文档，前面的编号表还在；换一个全新的文档
await page.setContent('<button>甲</button><button>乙</button>');
const d1 = await page.evaluate(collect, { prefix: '', max: 300, stable: true, base: 50000 });
check(d1.fresh === true && parse(d1)[0][0] === '50001', `编号段：第一个文档从 base+1 开始（${parse(d1)[0][0]}）`);
const d1b = await page.evaluate(collect, { prefix: '', max: 300, stable: true, base: 70000 });
check(d1b.fresh === false && parse(d1b)[0][0] === '50001', '编号段：同一文档再次快照不会重新分配');
await page.goto('about:blank');
await page.setContent('<button>丙</button><button>丁</button>');
const d2 = await page.evaluate(collect, { prefix: '', max: 300, stable: true, base: 60000 });
check(d2.fresh === true && parse(d2)[0][0] === '60001' && d2.epoch !== d1.epoch, '编号段：新文档用新的段和新的 epoch');
check((await page.evaluate(() => window.__obResolve('50001'))) === null, '编号段：旧文档的编号在新文档里找不到（不会点到别的元素）');

// 复合表单控件信息展开（date/time/number/select）
await page.goto('about:blank');
const manyOpts = Array.from({ length: 55 }, (_, i) => `<option value="v${i}"${i === 0 ? ' disabled' : ''}${i === 2 ? ' selected' : ''}>项${i}</option>`).join('');
await page.setContent(`
  <input type="date" min="2026-01-01" max="2026-12-31" value="2026-06-15">
  <input type="datetime-local" value="2026-06-15T10:30">
  <input type="time" step="60">
  <input type="number" min="0" max="100" step="5" value="10">
  <select multiple>${manyOpts}</select>
`);
const comp = await page.evaluate(collect, { prefix: '', max: 300 });
const compText = comp.elements.join('\n');
check(compText.includes('格式: YYYY-MM-DD, 最小: 2026-01-01, 最大: 2026-12-31'), '复合表单：date 带格式与 min/max');
check(compText.includes('格式: YYYY-MM-DDTHH:MM'), '复合表单：datetime-local 带格式');
check(compText.includes('格式: HH:MM, 步长: 60'), '复合表单：time 带格式与步长');
check(compText.includes('最小: 0, 最大: 100, 步长: 5'), '复合表单：number 带 min/max/step');
check(compText.includes('[多选] 选项: 项0(不可选) | 项1 | *项2') && compText.includes('…(共55项)'), '复合表单：select 带多选、不可选项、选中项与总数截断提示');
await browser.close();
