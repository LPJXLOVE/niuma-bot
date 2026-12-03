// 截取官网用的真实应用画面（深色主题）。
//   SEED_JSON=<init 输出文件> node website/tools/capture.mjs <zh|en> <name> [mobile] [path] [click]
// 输出到 website/assets/app/<lang>/<name>[-mobile].png
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('../../node_modules/playwright');

const [lang, name, mode, path, click] = process.argv.slice(2);
const seed = JSON.parse(fs.readFileSync(process.env.SEED_JSON, 'utf8'));
const locale = lang === 'en' ? 'en' : 'zh-CN';
const dir = `website/assets/app/${lang}`;
fs.mkdirSync(dir, { recursive: true });
const out = `${dir}/${name}${mode === 'mobile' ? '-mobile' : ''}.png`;

const browser = await chromium.launch();
const ctx = await browser.newContext(mode === 'mobile'
  ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, locale, colorScheme: 'dark', reducedMotion: 'reduce' }
  : { viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, locale, colorScheme: 'dark', reducedMotion: 'reduce' });
await ctx.addCookies([{ name: seed.cookie.name, value: seed.cookie.value, domain: 'localhost', path: '/', httpOnly: true, sameSite: 'Lax' }]);
await ctx.addInitScript((loc) => { localStorage.setItem('openbot:theme', 'dark'); localStorage.setItem('openbot:locale', loc); }, locale);
const page = await ctx.newPage();
await page.goto(`http://localhost:3000${path && path !== '-' ? path : `/g/${seed.group}`}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2000);
if (click) { await page.locator(`text=${click} >> visible=true`).first().click(); await page.waitForTimeout(Number(process.env.WAIT || 1500)); }
await page.screenshot({ path: out });
console.log(out);
await browser.close();
