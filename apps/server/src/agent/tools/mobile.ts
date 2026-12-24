import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { audit } from '../../lib/audit.js';
import { getSecret } from '../../lib/vault.js';
import { sandboxCall, sandboxRaw } from '../../sandbox/index.js';
import {
  createMobileDriver,
  getCachedMobileElement,
  listTeamMobileDevices,
  probeMobileDevice,
  rememberMobileSnapshot,
  resolveMobileDevice,
} from '../../mobile/index.js';
import { getMobileLockOwner, withMobileLock } from '../../mobile/lock.js';
import type { MobileKey } from '../../mobile/types.js';
import { annotateAndCompressScreenshot, compressMobileScreenshot } from '../../mobile/visual.js';
import { executeMobileRun, type MobileRunStep } from '../../mobile/run.js';
import { selectionNote } from '../../mobile/state.js';
import { screenKey } from '../progress.js';
import type { RunContext } from '../approval.js';

/** 手机元素编号：兼容正整数与纯数字字符串（如 "16"），统一规范为正整数 */
const mobileRefSchema = z
  .union([z.number().int().positive(), z.string().regex(/^[1-9]\d*$/)])
  .transform((v) => Number(v));

/**
 * 原生手机工具集：仅在当前团队配置了手机设备时注入。
 * - 设备级互斥锁（withMobileLock）：多 Bot 并发操作同一台手机自动排队
 * - Set-of-Marks 编号叠加 + JPEG 压缩：提升多模态视觉定位精度并大幅节省 Token
 * - 返回 mobileLabels 给 guard/policy：按 ref 点击“付款/删除”等高风险按钮时精准触发审批
 */
export async function mobileTools(ctx: RunContext): Promise<ToolSet> {
  // 这次运行里看过的界面（按设备 + 界面指纹）
  const seenScreens = new Set<string>();
  const devices = await listTeamMobileDevices(ctx.bot.teamId);
  if (!devices.length) return {};

  const botDeviceId = ctx.bot.agentConfig?.mobileDeviceId ?? null;
  const resolve = (deviceId?: string) => resolveMobileDevice(ctx.bot.teamId, { deviceId, botDeviceId });
  const summary = devices.map((d) => `${d.name}(id=${d.id}, ${d.os.toUpperCase()}, ${d.meta?.model || d.serial})`).join('；');

  return {
    mobile_list_devices: tool({
      description: `查看当前团队已配置的手机设备及在线/占用状态。已配置：${summary}`,
      inputSchema: z.object({}),
      execute: async () => {
        const list = await listTeamMobileDevices(ctx.bot.teamId);
        const items = await Promise.all(
          list.map(async (d) => {
            const [st, busyBy] = await Promise.all([probeMobileDevice(d), getMobileLockOwner(d.id)]);
            return {
              id: d.id,
              name: d.name,
              serial: d.serial,
              os: d.os,
              online: st.online,
              busyBy,
              model: st.model ?? d.meta?.model,
              version: st.androidVersion ?? d.meta?.iosVersion ?? d.meta?.androidVersion,
              portalEnabled: st.portalEnabled ?? false,
              error: st.error,
            };
          }),
        );
        return { devices: items };
      },
    }),

    mobile_snapshot: tool({
      description:
        '获取手机当前界面的结构化元素列表（每个元素带编号 [ref] 和中心坐标），多模态模型默认附带叠加了 [ref] 编号框的压缩截图（Set-of-Marks）。操作手机前必须先调用此工具看清界面。',
      inputSchema: z.object({
        deviceId: z.string().optional().describe('手机设备 ID；团队只有一台手机或使用 Bot 默认手机时可省略'),
        withScreenshot: z.boolean().optional().describe('是否同时附带编号标注截图（多模态模型默认开启）'),
      }),
      execute: async ({ deviceId, withScreenshot }: { deviceId?: string; withScreenshot?: boolean }) => {
        const dev = await resolve(deviceId);
        return withMobileLock(dev.id, ctx.bot.name, async () => {
          const driver = createMobileDriver(dev);
          const includeScreenshot = withScreenshot ?? ctx.imagesInToolResults;
          const snap = await driver.snapshot({ includeScreenshot });
          rememberMobileSnapshot(dev.id, snap);

          let screenshotBase64: string | undefined;
          let mediaType: 'image/jpeg' | 'image/png' = 'image/png';
          if (includeScreenshot && snap.screenshotBase64) {
            try {
              const rawBuf = Buffer.from(snap.screenshotBase64, 'base64');
              const annotated = await annotateAndCompressScreenshot(rawBuf, snap.width, snap.height, snap.elements);
              screenshotBase64 = annotated.base64;
              mediaType = annotated.mediaType;
            } catch {
              screenshotBase64 = snap.screenshotBase64;
              mediaType = 'image/png';
            }
          }

          const mobileLabels: Record<string, string> = {};
          for (const el of snap.elements) mobileLabels[String(el.ref)] = el.label;

          return {
            deviceId: dev.id,
            deviceName: dev.name,
            os: dev.os,
            width: snap.width,
            height: snap.height,
            currentPackage: snap.currentPackage,
            source: snap.source,
            elementCount: snap.elements.length,
            textTree: snap.textTree,
            stateReported: snap.stateReported,
            // 回到见过的界面：这正是反复核对的症状，读数说明只在这时出现（第一次看到不加，省 token）
            revisit: (() => {
              const key = `${dev.id}:${screenKey(snap.textTree)}`;
              const again = seenScreens.has(key);
              seenScreens.add(key);
              return again;
            })(),
            mobileLabels,
            screenshotBase64,
            mediaType,
          };
        });
      },
      toModelOutput: ({ output }: { output: any }) => {
        const header = `手机「${output?.deviceName ?? ''}」(id=${output?.deviceId ?? ''}, ${String(output?.os ?? '').toUpperCase()}, ${output?.source ?? ''})：\n${output?.textTree ?? ''}`;
        const withImage = !!(ctx.imagesInToolResults && output?.screenshotBase64);
        // 只在回到见过、又没有任何元素报告选中状态的界面时说明（旧记录没有这两个字段：不加）
        const note = output?.revisit ? selectionNote(output?.stateReported !== false, withImage) : '';
        if (withImage) {
          return {
            type: 'content',
            value: [
              { type: 'text', text: `${header}\n（附图已叠加 [ref] 编号框，点击时直接传对应 ref 即可）${note ? `\n${note}` : ''}` },
              { type: 'file', mediaType: output.mediaType ?? 'image/jpeg', data: { type: 'data', data: output.screenshotBase64 } },
            ],
          };
        }
        return { type: 'text', value: note ? `${header}\n${note}` : header };
      },
    } as any),

    mobile_screenshot: tool({
      description: '对手机当前屏幕截图（纯视觉查看，已自动压缩）。需要点击元素时优先用 mobile_snapshot。',
      inputSchema: z.object({
        deviceId: z.string().optional(),
      }),
      execute: async ({ deviceId }: { deviceId?: string }) => {
        const dev = await resolve(deviceId);
        return withMobileLock(dev.id, ctx.bot.name, async () => {
          const driver = createMobileDriver(dev);
          const rawBuf = await driver.screenshot();
          try {
            const compressed = await compressMobileScreenshot(rawBuf);
            return { deviceId: dev.id, deviceName: dev.name, base64: compressed.base64, mediaType: compressed.mediaType };
          } catch {
            return { deviceId: dev.id, deviceName: dev.name, base64: rawBuf.toString('base64'), mediaType: 'image/png' };
          }
        });
      },
      toModelOutput: ({ output }: { output: any }) =>
        ctx.imagesInToolResults && output?.base64
          ? {
              type: 'content',
              value: [
                { type: 'text', text: `手机「${output.deviceName}」当前截图：` },
                { type: 'file', mediaType: output.mediaType ?? 'image/jpeg', data: { type: 'data', data: output.base64 } },
              ],
            }
          : { type: 'text', value: `已获取手机「${output?.deviceName}」截图（当前模型不支持直接看图，请使用 mobile_snapshot 读取文字界面树）。` },
    } as any),

    mobile_run: tool({
      description:
        '在手机上一次连续执行多步操作（tap / type / swipe / press_key / open_app / wait），减少「点一下再 snapshot 一次」的往返。' +
        '每步支持按 target.text / target.resourceId 自动定位当前屏幕元素，或在第 1 步传上次快照的 ref；也可在步骤上写 expect: { text / gone, timeoutSec } 等待界面变化。默认在结束或失败时返回最新界面树与 [ref] 编号（无需额外再调 mobile_snapshot）。',
      inputSchema: z.object({
        deviceId: z.string().optional(),
        steps: z
          .array(
            z.object({
              action: z.enum(['tap', 'type', 'swipe', 'press_key', 'open_app', 'wait']),
              ref: mobileRefSchema.optional().describe('上次快照的元素编号（适合第 1 步）'),
              target: z
                .object({
                  text: z.string().optional().describe('元素文字或无障碍描述'),
                  resourceId: z.string().optional().describe('Android resource-id 片段'),
                  exact: z.boolean().optional(),
                  index: z.number().int().min(0).optional(),
                })
                .optional()
                .describe('按当前屏幕文字/ID 动态定位元素（推荐用于后续步骤）'),
              x: z.number().optional(),
              y: z.number().optional(),
              label: z.string().optional().describe('操作目标说明（坐标点击时用于风险审计）'),
              longPress: z.boolean().optional(),
              text: z.string().optional().describe('type 要输入的文字'),
              clear: z.boolean().optional(),
              submit: z.boolean().optional(),
              direction: z.enum(['up', 'down', 'left', 'right']).optional(),
              x1: z.number().optional(),
              y1: z.number().optional(),
              x2: z.number().optional(),
              y2: z.number().optional(),
              durationMs: z.number().int().min(100).max(2000).optional(),
              key: z.enum(['home', 'back', 'enter', 'recents', 'delete', 'power', 'wake', 'lock', 'volume_up', 'volume_down', 'escape']).optional(),
              app: z.string().optional().describe('open_app 的应用名或包名'),
              waitMs: z.number().int().min(50).max(15000).optional(),
              expect: z
                .object({
                  text: z.union([z.string(), z.array(z.string())]).optional().describe('等待屏幕上出现指定文字（数组为任一命中）'),
                  gone: z.string().optional().describe('等待指定文字消失'),
                  timeoutSec: z.number().min(1).max(30).optional().describe('等待超时秒数，默认 8'),
                })
                .optional(),
            }),
          )
          .min(1)
          .max(15),
        finalSnapshot: z.boolean().optional().describe('结束时是否返回最新界面树（默认 true）'),
        withScreenshot: z.boolean().optional().describe('结束快照是否附带标注截图（默认 false，省 token；需看画面时传 true）'),
      }),
      execute: async ({
        deviceId,
        steps,
        finalSnapshot = true,
        withScreenshot = false,
      }: {
        deviceId?: string;
        steps: MobileRunStep[];
        finalSnapshot?: boolean;
        withScreenshot?: boolean;
      }) => {
        const dev = await resolve(deviceId);
        return withMobileLock(dev.id, ctx.bot.name, async () => {
          const driver = createMobileDriver(dev);
          const includeScreenshot = Boolean(withScreenshot && ctx.imagesInToolResults);
          const outcome = await executeMobileRun({
            driver,
            steps: steps as MobileRunStep[],
            screenSize: {
              width: dev.meta?.width || (dev.os === 'ios' ? 402 : 1080),
              height: dev.meta?.height || (dev.os === 'ios' ? 874 : 2400),
            },
            getCachedElement: (ref) => getCachedMobileElement(dev.id, ref),
            onSnapshot: (snap) => rememberMobileSnapshot(dev.id, snap),
            finalSnapshot,
            includeScreenshot,
          });

          const snap = outcome.snapshot;
          let screenshotBase64: string | undefined;
          let mediaType: 'image/jpeg' | 'image/png' = 'image/png';
          if (includeScreenshot && snap?.screenshotBase64) {
            try {
              const rawBuf = Buffer.from(snap.screenshotBase64, 'base64');
              const annotated = await annotateAndCompressScreenshot(rawBuf, snap.width, snap.height, snap.elements);
              screenshotBase64 = annotated.base64;
              mediaType = annotated.mediaType;
            } catch {
              screenshotBase64 = snap.screenshotBase64;
              mediaType = 'image/png';
            }
          }

          const mobileLabels: Record<string, string> = {};
          if (snap) for (const el of snap.elements) mobileLabels[String(el.ref)] = el.label;

          return {
            ok: outcome.ok,
            completed: outcome.completed,
            total: outcome.total,
            results: outcome.results,
            ...(outcome.failed ? { failed: outcome.failed } : {}),
            deviceId: dev.id,
            deviceName: dev.name,
            os: dev.os,
            currentPackage: snap?.currentPackage,
            textTree: snap?.textTree,
            stateReported: snap?.stateReported,
            mobileLabels,
            screenshotBase64,
            mediaType,
          };
        });
      },
      toModelOutput: ({ output }: { output: any }) => {
        const status = output?.ok
          ? `手机连续操作完成（${output.completed}/${output.total} 步）`
          : `手机连续操作在第 ${output?.failed?.step ?? '?'} 步中断（已完成 ${output?.completed ?? 0}/${output?.total ?? 0} 步）：${output?.failed?.reason ?? ''}`;
        const stepLines = Array.isArray(output?.results)
          ? output.results
              .map((r: any) => `- #${r.step} ${r.action}${r.label ? `「${r.label}」` : ''}${r.detail ? ` (${r.detail})` : ''}: ${r.ok ? 'ok' : r.error ?? 'failed'}`)
              .join('\n')
          : '';
        const screen = output?.textTree ? `\n\n当前屏幕「${output.deviceName ?? ''}」：\n${output.textTree}` : '';
        const text = `${status}${stepLines ? `\n${stepLines}` : ''}${screen}`;
        if (ctx.imagesInToolResults && output?.screenshotBase64) {
          return {
            type: 'content',
            value: [
              { type: 'text', text: `${text}\n（附图已叠加 [ref] 编号框）` },
              { type: 'file', mediaType: output.mediaType ?? 'image/jpeg', data: { type: 'data', data: output.screenshotBase64 } },
            ],
          };
        }
        return { type: 'text', value: text };
      },
    } as any),

    mobile_tap: tool({
      description: '点击手机屏幕：优先传 mobile_snapshot 返回的元素编号 ref；元素没有编号时再传坐标 x, y 和说明 label。',
      inputSchema: z.object({
        deviceId: z.string().optional(),
        ref: mobileRefSchema.optional().describe('mobile_snapshot 返回的元素编号'),
        x: z.number().optional().describe('屏幕 X 坐标（未传 ref 时必填）'),
        y: z.number().optional().describe('屏幕 Y 坐标（未传 ref 时必填）'),
        label: z.string().optional().describe('点击目标的名称说明（用于风险审计）'),
        longPress: z.boolean().optional().describe('是否长按（约 700ms）'),
      }),
      execute: async ({ deviceId, ref, x, y, longPress }) => {
        const dev = await resolve(deviceId);
        return withMobileLock(dev.id, ctx.bot.name, async () => {
          const driver = createMobileDriver(dev);
          let tx = x;
          let ty = y;
          let targetLabel = '';
          if (ref !== undefined) {
            const el = getCachedMobileElement(dev.id, ref);
            if (!el) return { error: `找不到编号 [${ref}]，请先重新调用 mobile_snapshot` };
            tx = el.center.x;
            ty = el.center.y;
            targetLabel = el.label;
          }
          if (tx === undefined || ty === undefined) return { error: '请提供 ref 或 (x, y) 坐标' };
          if (longPress) await driver.longPress(tx, ty);
          else await driver.tap(tx, ty);
          return { ok: true, x: tx, y: ty, label: targetLabel || undefined };
        });
      },
    }),

    mobile_swipe: tool({
      description: '在手机屏幕上滑动/翻页。可以传方向 direction（up=向上滑看下方内容、down=向下拉刷新、left、right），或自定义起止坐标。',
      inputSchema: z.object({
        deviceId: z.string().optional(),
        direction: z.enum(['up', 'down', 'left', 'right']).optional().describe('常用滑动方向'),
        x1: z.number().optional(),
        y1: z.number().optional(),
        x2: z.number().optional(),
        y2: z.number().optional(),
        durationMs: z.number().int().min(100).max(2000).optional(),
      }),
      execute: async ({ deviceId, direction, x1, y1, x2, y2, durationMs }) => {
        const dev = await resolve(deviceId);
        return withMobileLock(dev.id, ctx.bot.name, async () => {
          const driver = createMobileDriver(dev);
          const w = dev.meta?.width || (dev.os === 'ios' ? 402 : 1080);
          const h = dev.meta?.height || (dev.os === 'ios' ? 874 : 2400);
          let sx = x1;
          let sy = y1;
          let ex = x2;
          let ey = y2;
          if (direction) {
            if (direction === 'up') { sx = w * 0.5; sy = h * 0.72; ex = w * 0.5; ey = h * 0.25; }
            else if (direction === 'down') { sx = w * 0.5; sy = h * 0.28; ex = w * 0.5; ey = h * 0.75; }
            else if (direction === 'left') { sx = w * 0.8; sy = h * 0.5; ex = w * 0.2; ey = h * 0.5; }
            else if (direction === 'right') { sx = w * 0.2; sy = h * 0.5; ex = w * 0.8; ey = h * 0.5; }
          }
          if (sx === undefined || sy === undefined || ex === undefined || ey === undefined) {
            return { error: '请提供 direction 或完整坐标 (x1, y1, x2, y2)' };
          }
          await driver.swipe(sx, sy, ex, ey, durationMs ?? 320);
          return { ok: true, from: [Math.round(sx), Math.round(sy)], to: [Math.round(ex), Math.round(ey)] };
        });
      },
    }),

    mobile_type: tool({
      description: '在手机当前聚焦的输入框里输入文字（支持中文）。可先传 ref 自动点击聚焦再输入。',
      inputSchema: z.object({
        deviceId: z.string().optional(),
        ref: mobileRefSchema.optional().describe('可选：先点击这个输入框元素再输入'),
        text: z.string().describe('要输入的文字'),
        clear: z.boolean().optional().describe('输入前是否清空原有内容'),
        submit: z.boolean().optional().describe('输入完成后是否按回车/搜索键'),
      }),
      execute: async ({ deviceId, ref, text, clear, submit }) => {
        const dev = await resolve(deviceId);
        return withMobileLock(dev.id, ctx.bot.name, async () => {
          const driver = createMobileDriver(dev);
          if (ref !== undefined) {
            const el = getCachedMobileElement(dev.id, ref);
            if (!el) return { error: `找不到编号 [${ref}]，请先重新调用 mobile_snapshot` };
            await driver.tap(el.center.x, el.center.y);
            await new Promise((r) => setTimeout(r, 250));
          }
          const res = await driver.typeText(text, { clear, submit });
          return { ok: true, method: res.method };
        });
      },
    }),

    mobile_fill_secret: tool({
      description:
        '把保险箱里的凭据安全填进手机输入框（模型全程看不到明文）。field：username / password / value。先用 list_secrets 查看可用凭据名称，再用 mobile_snapshot 拿到输入框编号 ref。',
      inputSchema: z.object({
        deviceId: z.string().optional(),
        name: z.string().min(1).describe('保险箱里的凭据名称'),
        field: z.enum(['username', 'password', 'value']),
        ref: mobileRefSchema.optional().describe('可选：先点击该输入框编号再填入'),
        clear: z.boolean().optional(),
        submit: z.boolean().optional(),
      }),
      execute: async ({ deviceId, name, field, ref, clear, submit }) => {
        const s = await getSecret(ctx.bot.teamId, name);
        if (!s) return { error: `保险箱里没有名为 ${name} 的凭据` };
        const text = s.value[field];
        if (!text) return { error: `凭据 ${name} 没有 ${field} 字段` };
        const dev = await resolve(deviceId);
        return withMobileLock(dev.id, ctx.bot.name, async () => {
          const driver = createMobileDriver(dev);
          if (ref !== undefined) {
            const el = getCachedMobileElement(dev.id, ref);
            if (!el) return { error: `找不到编号 [${ref}]，请先重新调用 mobile_snapshot` };
            await driver.tap(el.center.x, el.center.y);
            await new Promise((r) => setTimeout(r, 250));
          }
          await audit({
            teamId: ctx.bot.teamId,
            actor: { type: 'bot', id: ctx.bot.id, name: ctx.bot.name },
            action: 'secret.use',
            target: { type: 'secret', id: s.row.id },
            summary: `把凭据 ${name} 的 ${field} 填入手机「${dev.name}」`,
            detail: { runId: ctx.runId, deviceId: dev.id },
          });
          const res = await driver.typeText(text, { clear, submit });
          return { ok: true, method: res.method, note: `已安全填入凭据 ${name}.${field}` };
        });
      },
    }),

    mobile_press_key: tool({
      description: '按下手机系统按键：home（桌面）、back（返回）、enter（回车/搜索）、recents（多任务）、delete（退格）、wake（亮屏解锁）、lock（息屏锁屏）。',
      inputSchema: z.object({
        deviceId: z.string().optional(),
        key: z.enum(['home', 'back', 'enter', 'recents', 'delete', 'power', 'wake', 'lock', 'volume_up', 'volume_down', 'escape']),
      }),
      execute: async ({ deviceId, key }) => {
        const dev = await resolve(deviceId);
        return withMobileLock(dev.id, ctx.bot.name, async () => {
          const driver = createMobileDriver(dev);
          await driver.pressKey(key as MobileKey);
          return { ok: true, key };
        });
      },
    }),

    mobile_open_app: tool({
      description:
        '在手机上打开指定 App，支持常用中文名（如 微信、小红书、抖音、美团、淘宝、支付宝、设置、Safari）以及 Android 包名或 iOS Bundle ID（如 com.tencent.mm / com.tencent.xin）。',
      inputSchema: z.object({
        deviceId: z.string().optional(),
        app: z.string().min(1).describe('应用名称、Android 包名或 iOS Bundle ID'),
      }),
      execute: async ({ deviceId, app }) => {
        const dev = await resolve(deviceId);
        return withMobileLock(dev.id, ctx.bot.name, async () => {
          const driver = createMobileDriver(dev);
          const res = await driver.openApp(app);
          return { ok: true, packageName: res.packageName };
        });
      },
    }),

    mobile_list_apps: tool({
      description: '列出手机上已安装的第三方应用包名（用于找不到 App 名称时查询包名）。',
      inputSchema: z.object({
        deviceId: z.string().optional(),
        includeSystem: z.boolean().optional().describe('是否包含系统内置应用，默认 false'),
      }),
      execute: async ({ deviceId, includeSystem }) => {
        const dev = await resolve(deviceId);
        const driver = createMobileDriver(dev);
        const packages = await driver.listApps({ userOnly: !includeSystem });
        return { count: packages.length, packages };
      },
    }),

    mobile_push_file: tool({
      description:
        '把云电脑里的文件（如 /workspace/images/cover.png、视频或文档）传输到手机。图片/视频默认自动写入手机相册并刷新媒体库（Android MediaScanner / iOS 相册），可直接用于发小红书、微信、抖音。',
      inputSchema: z.object({
        deviceId: z.string().optional(),
        cloudPath: z.string().min(1).describe('云电脑里的文件路径，例如 /workspace/images/demo.png'),
        remotePath: z.string().optional().describe('可选：指定手机目标路径；留空时图片/视频自动进相册，其余文件进 Download'),
        toGallery: z.boolean().optional().describe('是否作为相册媒体导入（图片/视频默认 true）'),
      }),
      execute: async ({ deviceId, cloudPath, remotePath, toGallery }) => {
        const dev = await resolve(deviceId);
        return withMobileLock(dev.id, ctx.bot.name, async () => {
          const res = await sandboxRaw(ctx.userId, cloudPath, undefined, ctx.bot.id, 60_000);
          if (!res.ok) return { error: `无法从云电脑读取文件 ${cloudPath}（HTTP ${res.status}）` };
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length > 100 * 1024 * 1024) return { error: '单次传输文件不能超过 100MB' };

          const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'openbot-mob-push-'));
          try {
            const safeName = path.basename(cloudPath) || 'file.bin';
            const tmpFile = path.join(tmpDir, safeName);
            writeFileSync(tmpFile, buf);
            const driver = createMobileDriver(dev);
            const pushed = await driver.pushFile(tmpFile, { remotePath, toGallery });
            return { ok: true, deviceName: dev.name, cloudPath, bytes: buf.length, ...pushed };
          } finally {
            rmSync(tmpDir, { recursive: true, force: true });
          }
        });
      },
    }),

    mobile_pull_file: tool({
      description:
        '从手机列出最近文件或拉取文件到云电脑（/workspace/mobile/）。传 listOnly=true（或不传 remotePath）时列出手机下载/截图/相册里的最新文件；传 remotePath 时拉取到云电脑。',
      inputSchema: z.object({
        deviceId: z.string().optional(),
        remotePath: z.string().optional().describe('手机上的文件绝对路径；不传或 listOnly=true 时列出最近文件'),
        cloudPath: z.string().optional().describe('保存到云电脑的路径，默认 /workspace/mobile/<文件名>'),
        listOnly: z.boolean().optional().describe('仅列出手机目录里的最近文件，不拉取'),
      }),
      execute: async ({ deviceId, remotePath, cloudPath, listOnly }) => {
        const dev = await resolve(deviceId);
        return withMobileLock(dev.id, ctx.bot.name, async () => {
          const driver = createMobileDriver(dev);
          if (listOnly || !remotePath?.trim()) {
            const files = await driver.listFiles(remotePath?.trim() || undefined);
            return { deviceName: dev.name, count: files.length, files };
          }
          const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'openbot-mob-pull-'));
          try {
            const fileName = path.basename(remotePath) || `mobile-${Date.now()}.bin`;
            const tmpFile = path.join(tmpDir, fileName);
            const pulled = await driver.pullFile(remotePath, tmpFile);
            const buf = readFileSync(tmpFile);
            if (buf.length > 100 * 1024 * 1024) return { error: '拉取文件超过 100MB 上限' };
            const dest = cloudPath?.trim() || `/workspace/mobile/${fileName}`;
            await sandboxCall(
              ctx.userId,
              '/fs/write',
              { path: dest, content: buf.toString('base64'), encoding: 'base64', as: ctx.bot.id },
              120_000,
            );
            return { ok: true, deviceName: dev.name, remotePath: pulled.remotePath, cloudPath: dest, bytes: pulled.bytes };
          } finally {
            rmSync(tmpDir, { recursive: true, force: true });
          }
        });
      },
    }),
  };
}
