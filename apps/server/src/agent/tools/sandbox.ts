import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { audit } from '../../lib/audit.js';
import { redis } from '../../lib/redis.js';
import { getSecret, secretEnv } from '../../lib/vault.js';
import { sandboxCall } from '../../sandbox/index.js';
import type { RunContext } from '../approval.js';
import { browserCall } from './browser-backend.js';

/**
 * 视觉快照：能看图的模型拿到带编号的截图；不能看图的只拿文字。
 * OpenAI 兼容接口（DeepSeek、通义千问等）的工具结果只能是文字，图片会被转成一大串 base64 文字发过去——
 * 模型看不懂，还要按 token 计费（实测一张截图约 1.7 万 token）。
 */
export const visualOutput = (ctx: Pick<RunContext, 'imagesInToolResults'>) => ({ output }: { output: any }) => {
  if (!output?.base64) return { type: 'json', value: output };
  const { base64, mediaType, ...rest } = output;
  if (!ctx.imagesInToolResults) return { type: 'json', value: { ...rest, note: '当前模型看不到图片，已省略截图；请根据文字和 interactiveElements 操作' } };
  return {
    type: 'content',
    value: [
      { type: 'text', text: JSON.stringify({ ...rest, note: '截图上的黄色编号对应 interactiveElements 里的元素' }) },
      { type: 'file', mediaType: mediaType ?? 'image/jpeg', data: { type: 'data', data: base64 } },
    ],
  };
};

/** 每次运行只做一次快照（本机执行命令前） */
const snapshotted = new Set<string>();
async function snapshotOnce(bot: RunContext['bot'], runId: string) {
  if (snapshotted.has(runId)) return;
  snapshotted.add(runId);
  if (snapshotted.size > 500) snapshotted.delete(snapshotted.values().next().value!);
  const { takeSnapshot } = await import('../../lib/workdir-snapshots.js');
  await takeSnapshot(bot, runId).then((r) => { if (!r.ok) console.warn('[snapshot]', bot.id, r.reason); }).catch((e) => console.error('[snapshot] 出错', e?.message ?? e));
}

/** 浏览器元素编号：快照中表现为数字（如 16），同时兼容字符串与非负整数，统一规范为字符串 */
export const browserRefSchema = z
  .union([z.string(), z.number().int().nonnegative()])
  .transform((v) => String(v));

const BROWSER_RUN_VIEWS = new Set(['elements', 'full', 'none'] as const);
type BrowserRunView = 'elements' | 'full' | 'none';

const browserRunExpectSchema = z.looseObject({
  text: z.union([z.string(), z.array(z.string())]).optional().describe('页面新出现其中任意一段文字即满足'),
  gone: z.union([z.string(), z.array(z.string())]).optional().describe('这些文字全部消失即满足'),
  failOn: z.array(z.string()).optional().describe('页面新出现其中任意一段文字立即判失败'),
  url: z.string().optional().describe('当前网址包含此子串即满足'),
  changed: z.boolean().optional().describe('页面是否必须有变化；明知点击不会变化时写 false'),
}).describe('本步期望条件（只放 text / gone / failOn / url / changed；timeoutSec 请写在 step 顶层）');

const browserRunStepSchema = z.looseObject({
  action: z.enum(['click', 'type', 'press', 'select', 'upload', 'navigate', 'scroll', 'hover', 'wait']),
  target: z.object({
    ref: browserRefSchema.optional(),
    text: z.string().optional(),
    label: z.string().optional(),
    placeholder: z.string().optional(),
    nth: z.number().int().min(0).optional(),
  }).optional().describe('目标元素：ref / text / label / placeholder 四选一，重名时加 nth（从 0 数）'),
  text: z.string().optional(),
  submit: z.boolean().optional(),
  key: z.string().optional(),
  value: z.union([z.string(), z.array(z.string())]).optional(),
  paths: z.array(z.string()).optional(),
  url: z.string().optional(),
  direction: z.enum(['up', 'down']).optional(),
  expect: browserRunExpectSchema.optional(),
  timeoutSec: z.number().int().min(1).max(600).optional().describe('本步最长等待秒数（默认 8，wait/upload 默认 60，最大 600）；写在 step 顶层，不要写进 expect'),
}).transform((raw) => {
  // 宽容归一化：部分 CLI（如 DeferExecuteTool）下模型常把 timeoutSec 写进 expect，或把 failOn/changed/until 写到 step 顶层。
  // 在 Schema 解析边界统一归位，确保后续 policy.ts / guard.ts 与浏览器后端拿到的都是规范结构。
  const {
    action, target, text, submit, key, value, paths, url, direction,
    expect: rawExpect, timeoutSec: rawTimeoutSec,
    failOn: topFailOn, changed: topChanged, until: topUntil,
  } = raw as Record<string, any>;

  const expObj = rawExpect && typeof rawExpect === 'object' ? rawExpect as Record<string, any> : undefined;
  const expect: { text?: string | string[]; gone?: string | string[]; failOn?: string[]; url?: string; changed?: boolean } = {};
  if (expObj?.text !== undefined) expect.text = expObj.text;
  else if (typeof expObj?.until === 'string' || Array.isArray(expObj?.until)) expect.text = expObj.until;
  else if (typeof topUntil === 'string' || Array.isArray(topUntil)) expect.text = topUntil;
  if (expObj?.gone !== undefined) expect.gone = expObj.gone;
  if (expObj?.failOn !== undefined) expect.failOn = expObj.failOn;
  else if (Array.isArray(topFailOn) && topFailOn.every((x) => typeof x === 'string')) expect.failOn = topFailOn;
  if (expObj?.url !== undefined) expect.url = expObj.url;
  if (expObj?.changed !== undefined) expect.changed = expObj.changed;
  else if (typeof topChanged === 'boolean') expect.changed = topChanged;

  const expTimeout = typeof expObj?.timeoutSec === 'number' && Number.isFinite(expObj.timeoutSec)
    ? Math.min(600, Math.max(1, Math.round(expObj.timeoutSec)))
    : undefined;
  const timeoutSec = rawTimeoutSec ?? expTimeout;

  return {
    action: action as 'click' | 'type' | 'press' | 'select' | 'upload' | 'navigate' | 'scroll' | 'hover' | 'wait',
    ...(target !== undefined ? { target } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(submit !== undefined ? { submit } : {}),
    ...(key !== undefined ? { key } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(paths !== undefined ? { paths } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(direction !== undefined ? { direction } : {}),
    ...(Object.keys(expect).length > 0 ? { expect } : {}),
    ...(timeoutSec !== undefined ? { timeoutSec } : {}),
  };
});

/** browser_run 入参 Schema（导出供单测验证 JSON Schema 与错位参数归一化） */
export const browserRunInputSchema = z.object({
  steps: z.array(browserRunStepSchema).min(1).max(20).describe('按顺序执行的动作数组（1–20 步），必须包在 steps 里'),
  view: z.string().optional()
    .describe('全部成功后返回的视图：仅支持 "elements"（默认）| "full" | "none"（不支持 "visual"，看截图请用 browser_snapshot(visual=true)）')
    .transform((v): BrowserRunView | undefined => {
      if (v === undefined) return undefined;
      const norm = v.trim().toLowerCase();
      return BROWSER_RUN_VIEWS.has(norm as BrowserRunView) ? (norm as BrowserRunView) : 'elements';
    }),
});

/** 宿主侧零暴露 HTTP 请求工具（不依赖 Docker 云电脑，云端模型与本机 CLI MCP 桥共用） */
export function httpRequestTools(ctx: RunContext): ToolSet {
  return {
    http_request: tool({
      description:
        '在宿主机安全发起 HTTP/HTTPS 请求（零凭据暴露）：请求头、URL 查询参数或请求体中可用 {{secret:凭据名}} 引用保险箱凭据，由宿主机校验绑定域名、网络白名单并单次 DNS 绑定 IP 后直接注入，沙箱与环境变量中不会出现明文密钥。调用外部 API 时优先于 bash+curl 使用。',
      inputSchema: z.object({
        url: z.string().describe('目标 http:// 或 https:// 网址（查询参数支持 {{secret:名称}}）'),
        method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']).optional().describe('HTTP 方法，默认 GET'),
        headers: z.record(z.string(), z.string()).optional().describe('请求头，可用 {{secret:名称}} 注入保险箱凭据'),
        body: z.string().optional().describe('请求体（字符串 / JSON 文本，支持 {{secret:名称}}）'),
        timeoutSec: z.number().int().min(1).max(120).optional().describe('超时秒数，默认 30'),
      }),
      execute: async ({ url, method, headers, body, timeoutSec }) => {
        const [{ executeSecretHttp }, { egressAllowList, secretDomains }] = await Promise.all([
          import('../../lib/secret-http.js'),
          import('../../lib/egress.js'),
        ]);
        const allowHosts = await egressAllowList(ctx.bot, ctx.conversationId);
        return executeSecretHttp({
          url,
          method,
          headers,
          body,
          timeoutSec,
          allowHosts,
          resolveSecret: async (name) => {
            const s = await getSecret(ctx.bot.teamId, name);
            if (!s) return null;
            const value = typeof s.value === 'string' ? s.value : (s.value.password ?? s.value.value ?? '');
            if (!value) return null;
            return { id: s.row.id, value, domains: secretDomains(s.row.domain ?? null) };
          },
          onSecretUsed: async (name, id) => {
            await audit({
              teamId: ctx.bot.teamId,
              actor: { type: 'bot', id: ctx.bot.id, name: ctx.bot.name },
              action: 'secret.use',
              target: { type: 'secret', id },
              summary: `通过零暴露 HTTP 代理使用凭据 ${name}`,
              detail: { runId: ctx.runId },
            });
          },
        });
      },
    }),
  };
}

export function sandboxTools(ctx: RunContext): ToolSet {
  // as：以这个 Bot 的身份在云电脑里执行（每个 Bot 是独立的 Linux 用户，看不到其他 Bot 的私有目录）；浏览器用 owner 区分标签页
  const call = async (route: Parameters<typeof sandboxCall>[1], body: unknown, timeoutMs?: number) => {
    // 第一次用云电脑：把记忆导出成文件放进私有目录（失败不影响任务）
    // 动态导入：这条依赖链会连 Redis，不要让只想用 builtin 里纯函数的代码（单元测试）也连上
    if (route === '/exec' || route.startsWith('/fs/')) await (await import('../../lib/memory-files.js')).ensureMemoryFiles(ctx.bot, ctx.userId, ctx.runId);
    try {
      return await sandboxCall(ctx.userId, route, route === '/browser' ? body : { ...(body as object), as: ctx.bot.id }, timeoutMs);
    } catch (e: any) {
      // 团队固定用云电脑、云电脑暂时连不上：给模型能照着跟用户说的话，不把 Docker 的报错原样丢给它
      if (e?.code === 'sandbox_unavailable') throw new Error((await import('../../lib/workspace.js')).CLOUD_OFFLINE);
      throw e;
    }
  };
  // owner：每个 Bot 用自己的标签页；profile：使用分配给这个 Bot 的云电脑浏览器身份（同网址多账号隔离）
  const browserProfile = ctx.bot.agentConfig?.browserProfileId || 'default';
  const browser = (body: Record<string, unknown>) => browserCall(ctx.userId, { ...body, owner: ctx.browserOwner || ctx.bot.id, profile: browserProfile });
  // 文件工具走 Bot 工作区：有云电脑在云电脑上，没有时模型 Bot 落在本机工作目录（lib/workspace.ts）
  const local = async () => {
    const { botWorkspace } = await import('../../lib/workspace.js');
    const ws = await botWorkspace(ctx.bot, ctx.userId);
    return ws.kind === 'local' ? ws : null;
  };

  return {
    bash: tool({
      description:
        '在你的云电脑（Linux，工作目录 /workspace）里执行 bash 命令。可用 git、curl、python3、node、jq、rg 等。长时间运行的命令请加超时；需要持久保存的文件放在 /workspace 下。' +
        '网络：命令只能访问用户授权过的网站（pip / npm 的包仓库默认可用）。要访问别的网站，先调用 request_network_access 一次性列出要访问的域名并说明用途，用户批准后整个对话都可用。' +
        '删除文件：用 rm 加绝对路径（/workspace/…），不要先 cd 再用相对路径——这样删除前会自动备份、用户可以撤销，不用等用户确认。',
      inputSchema: z.object({
        command: z.string().describe('要执行的命令'),
        cwd: z.string().optional().describe('工作目录，默认 /workspace'),
        timeoutSec: z.number().int().min(1).max(1800).optional().describe('超时秒数，默认 120'),
        secrets: z
          .array(z.string())
          .optional()
          .describe('要注入为环境变量的保险箱凭据名。令牌类注入为 $名称；登录类注入为 $名称_USERNAME 和 $名称_PASSWORD。命令里用变量引用，不要把值打印出来'),
        proxySecrets: z
          .boolean()
          .optional()
          .describe(
            '仅云电脑可用：设为 true 时环境变量只拿到不透明占位符，并自动注入 $OPENBOT_HTTPS_GATEWAY 和 $OPENBOT_PROXY_AUTH。下载/请求示例：curl -fsSL --noproxy \'*\' -H "x-openbot-proxy-auth: $OPENBOT_PROXY_AUTH" -H "Authorization: Bearer $凭据名" "$OPENBOT_HTTPS_GATEWAY/域名/路径" -o 文件名（出站代理按绑定域名校验后替换真实凭据，实现零明文暴露）',
          ),
      }),
      execute: async ({ command, cwd, timeoutSec = 120, secrets, proxySecrets }) => {
        const { botWorkspace, NO_CLOUD_FOR_COMMANDS } = await import('../../lib/workspace.js');
        const ws = await botWorkspace(ctx.bot, ctx.userId);
        const { localExec, localExecSupported } = await import('../../lib/local-exec.js');
        if (ws.kind === 'local' && !localExecSupported()) return { error: NO_CLOUD_FOR_COMMANDS };
        const { egressAllowList, restrictForSecrets, secretDomains } = await import('../../lib/egress.js');
        const { randomBytes } = await import('node:crypto');
        let env: Record<string, string> = {};
        const secretDomainList: (string | null)[] = [];
        const unboundSecretNames: string[] = [];
        const usedSecrets: { name: string; id: string }[] = [];
        const secretRules: { placeholder: string; value: string; hosts: string[] }[] = [];
        const useProxySecrets = Boolean(proxySecrets && ws.kind !== 'local');
        for (const name of secrets ?? []) {
          const s = await getSecret(ctx.bot.teamId, name);
          if (!s) return { error: `保险箱里没有名为 ${name} 的凭据，请先调用 list_secrets` };
          const domains = secretDomains(s.row.domain ?? null);
          secretDomainList.push(s.row.domain ?? null);
          if (!domains?.length) unboundSecretNames.push(name);
          if (useProxySecrets) {
            if (!domains?.length) {
              return { error: `凭据「${name}」未绑定域名，无法启用 proxySecrets 零暴露代理模式；可调用 request_secret（传入同名凭据 ${name} 与目标 domain）请用户一键确认绑定域名，或在保险箱为该凭据绑定允许的域名` };
            }
            const rawEnv = secretEnv(name, s.value);
            for (const [k, v] of Object.entries(rawEnv)) {
              const placeholder = `OPENBOT_SECRET_REF_${randomBytes(12).toString('hex')}`;
              env[k] = placeholder;
              secretRules.push({ placeholder, value: v, hosts: domains });
            }
          } else {
            env = { ...env, ...secretEnv(name, s.value) };
          }
          usedSecrets.push({ name, id: s.row.id });
        }
        // tag：用户点“停止”时按运行结束这些命令；egress：这次命令能连的域名（沙箱代理按它放行）
        // 带了绑定域名的凭据：这条命令只能连凭据允许的域名（见 restrictForSecrets）
        const bound = secretDomainList.map(secretDomains);
        const secretBound = bound.some((b) => b !== null);
        let egress = restrictForSecrets(await egressAllowList(ctx.bot, ctx.conversationId), bound, ctx.bot.approvalRules);
        // 安全一致性：网络全开放（*）时若携带未绑定域名的明文凭据，收紧该命令出口为禁止联网（本地离线命令仍可运行，外发请求会被出站代理拦截）
        const unboundEgressClamped = unboundSecretNames.length > 0 && egress.some((h) => h.trim() === '*');
        if (unboundEgressClamped) egress = [];
        for (const u of usedSecrets) {
          await audit({ teamId: ctx.bot.teamId, actor: { type: 'bot', id: ctx.bot.id, name: ctx.bot.name }, action: 'secret.use', target: { type: 'secret', id: u.id }, summary: useProxySecrets ? `通过沙箱代理占位符使用凭据 ${u.name}` : `以环境变量使用凭据 ${u.name}`, detail: { runId: ctx.runId } });
        }
        let r: any;
        if (ws.kind === 'local') {
          // 没有云电脑：在本机工作目录里执行，套系统沙箱（lib/local-exec.ts）。这次运行第一次执行前给工作目录做快照，删改的文件能恢复
          await snapshotOnce(ctx.bot, ctx.runId);
          try {
            r = await localExec({ root: ws.root, command, cwd, timeoutMs: timeoutSec * 1000, env, tag: ctx.runId, egress });
          } catch (e: any) {
            return { error: e?.message ?? String(e) };
          }
        } else {
          r = await call('/exec', { command, cwd, timeoutMs: timeoutSec * 1000, env, tag: ctx.runId, egress, ...(secretRules.length ? { secretRules } : {}) }, timeoutSec * 1000 + 10_000);
        }
        if (Array.isArray(r?.egressBlocked) && r.egressBlocked.length) {
          const { egressBlocked, ...rest } = r;
          const note = unboundEgressClamped
            ? `凭据「${unboundSecretNames.join('、')}」未绑定域名，全开放网络模式下已拦截发往 ${egressBlocked.join('、')} 的请求；可调用 request_secret（传入同名凭据与 domain: "${egressBlocked[0]}"）请用户一键确认绑定域名，或在保险箱为该凭据绑定允许的域名。`
            : secretBound
              ? `这条命令带着凭据，只能访问凭据绑定的网站（${egress.join('、') || '没有共同的网站'}），连接被拦下了：${egressBlocked.join('、')}。需要访问别的网站时，把不需要凭据的部分拆成另一条命令（不带 secrets），不要换别的办法绕过。`
              : `这些网站没有授权，连接被拦下了：${egressBlocked.join('、')}。确实需要的话，调用 request_network_access 说明用途请用户确认，不要换别的办法绕过。`;
          return { ...rest, networkBlocked: egressBlocked, note };
        }
        return r;
      },
    }),
    request_task_permissions: tool({
      description:
        '开始一件要对外产生效果的任务之前，一次性请用户批准这次任务的范围，批准后范围内的步骤不再一步一问（这个对话里 24 小时有效）。' +
        '可申请的种类：site_actions（在某个网站上传文件、填写提交、点发布/发送；where 写域名，如 creator.douyin.com）、' +
        'connector_write（通过某个连接器新建/修改内容；where 写连接器名，如 Notion）、git_push（推送代码；where 写远程名，如 origin）、' +
        'use_credential（把保险箱里的某个凭据填进网页；where 写凭据名）。' +
        '删除、归档、付款、强推这类撤不回的操作不在任何授权范围里，到时候照样会问。只申请这次任务真正要用的，不要写 *。',
      inputSchema: z.object({
        purpose: z.string().min(1).max(300).describe('这次任务要做成什么，例如「把 EP07 视频发布到抖音」'),
        permissions: z
          .array(z.object({
            kind: z.enum(['site_actions', 'connector_write', 'git_push', 'use_credential']),
            where: z.string().min(1).max(120),
            detail: z.string().max(200).optional().describe('具体要做什么，例如「上传 ep07.mp4 和封面并点发布」'),
          }))
          .min(1)
          .max(10),
      }),
      execute: async ({ permissions }) => {
        const { addGrants, normalizeGrants, describeGrant } = await import('../../lib/task-grants.js');
        const { ok, bad } = normalizeGrants(permissions);
        if (!ok.length) return { error: `没有可用的授权：${bad.join('、')}（网站写域名，连接器、远程、凭据写名字，不接受 *）` };
        await addGrants(ctx.conversationId, ok);
        return { granted: ok.map(describeGrant), ...(bad.length ? { rejected: bad } : {}), message: '已获批准：这个对话里 24 小时内，范围内的步骤不再逐一询问。删除、付款这类撤不回的操作照样会问。' };
      },
    }),
    propose_changes: tool({
      description:
        '批量修改业务数据（改价、改库存、改状态、批量回复/上下架等，通常 3 条以上）之前：先把现在的值读出来，再用这个工具把要改的逐条列出来（对象、字段、改前、改后、理由），提交一张改动单给用户审一次。' +
        '用户可能去掉其中几条：只改批准的那些。批准后在 scope 范围里的操作不再逐条询问，但每一步都会对照批准的清单复查，不在单子里的照样问；删除、付款这类撤不回的操作照样会问。' +
        '每改完一条（或一批）调用 report_changes 回报结果，失败的写明原因。只改一两处不需要改动单。',
      inputSchema: z.object({
        title: z.string().min(1).max(120).describe('这张单子要做成什么，例如「双十一前把 37 件商品调到活动价」'),
        scope: z.object({
          kind: z.enum(['site_actions', 'connector_write']).describe('site_actions：在网站上改；connector_write：通过连接器改'),
          where: z.string().min(1).max(120).describe('网站写域名（如 myseller.taobao.com；内网后台写 localhost、内网 IP 或主机名），连接器写名字（如 Shopify）'),
        }),
        items: z
          .array(z.object({
            target: z.string().min(1).max(200).describe('改哪个对象，例如商品名 + 编号'),
            field: z.string().max(100).optional().describe('改哪个字段，例如「售价」「库存」'),
            before: z.string().max(500).optional().describe('现在的值（先读出来，不要猜）'),
            after: z.string().min(1).max(500).describe('改成什么'),
            note: z.string().max(300).optional().describe('为什么这么改'),
          }))
          .min(1)
          .max(200),
      }),
      execute: async ({ title, scope, items }) => {
        const cs = await import('../../lib/change-sets.js');
        const where = cs.normalizeScope(scope);
        if (!where) return { error: '范围不可用：网站写具体的域名（内网后台写 localhost、内网 IP 或主机名，不带端口也行），连接器写名字，不接受 *' };
        const list = cs.normalizeItems(items);
        if (!list.length) return { error: '没有有效的条目：每条至少要写对象和改后的值' };
        const row = await cs.createChangeSet({ teamId: ctx.bot.teamId, botId: ctx.bot.id, conversationId: ctx.conversationId, runId: ctx.runId, title, scope: where, items: list });
        const { requestApprovalWithNote } = await import('../approval.js');
        const { cancelKey } = await import('../../queue/index.js');
        const { status, note } = await requestApprovalWithNote(ctx, cs.CHANGE_SET_TOOL, { changeSetId: row.id, title: row.title, scope: where, items: list }, cs.describeChangeSet(row));
        if (await redis.get(cancelKey(ctx.runId))) {
          ctx.abort?.();
          throw new Error('任务已被用户停止');
        }
        if (status === 'expired') await cs.markExpired(row.id);
        const after = await cs.getChangeSet(row.id);
        if (status !== 'approved' || after?.status !== 'approved') {
          return { changeSetId: row.id, denied: true, message: status === 'expired' ? '改动单审批超时，没有执行任何修改。' : note ? `用户拒绝了这张改动单，没有执行任何修改。用户的话：「${note}」。请照用户说的调整后再提一张。` : '用户拒绝了这张改动单，没有执行任何修改。请询问用户要怎么调整。' };
        }
        const { addGrants } = await import('../../lib/task-grants.js');
        await addGrants(ctx.conversationId, [{ kind: where.kind, where: where.where, detail: row.title, changeSetId: row.id }]);
        const approved = after.items.filter((i) => i.selected);
        const excluded = after.items.filter((i) => !i.selected).map((i) => i.id);
        return {
          changeSetId: row.id,
          approved: approved.map((i) => ({ id: i.id, target: i.target, field: i.field, after: i.after })),
          ...(excluded.length ? { excluded } : {}),
          message: `已批准 ${approved.length} 条${excluded.length ? `，用户去掉了 ${excluded.join('、')}，这些不要改` : ''}。请按单执行，每改完一条（或一批）调用 report_changes（changeSetId=${row.id}）回报结果。`,
        };
      },
    }),
    report_changes: tool({
      description: '按改动单执行时回报结果：每条写 done（改好了）、failed（没改成，写原因）或 skipped（没做，写原因）。所有批准的条目都回报之后，这张单子就完成了，范围授权随之失效。',
      inputSchema: z.object({
        changeSetId: z.string().min(1),
        results: z.array(z.object({ id: z.string().min(1), status: z.enum(['done', 'failed', 'skipped']), error: z.string().max(300).optional() })).min(1).max(200),
      }),
      execute: async ({ changeSetId, results }) => {
        const cs = await import('../../lib/change-sets.js');
        const row = await cs.getChangeSet(changeSetId, ctx.bot.teamId);
        if (!row || row.conversationId !== ctx.conversationId) return { error: '这个对话里没有这张改动单' };
        if (row.status !== 'approved') return { error: row.status === 'done' ? '这张改动单已经完成了' : '这张改动单没有被批准，不能回报' };
        const r = await cs.reportResults(row, results);
        const { publish } = await import('../../lib/events.js');
        await publish(ctx.conversationId, { type: 'change-set-updated', changeSetId }).catch(() => {});
        return {
          ...r,
          message: r.status === 'done' ? `改动单完成：成功 ${r.done} 条，失败 ${r.failed} 条，跳过 ${r.skipped} 条。把结果简要告诉用户。` : `还剩 ${r.remaining.length} 条没回报：${r.remaining.join('、')}`,
          ...(r.unknown.length ? { note: `这些编号不在批准的条目里，没有记录：${r.unknown.join('、')}` } : {}),
        };
      },
    }),
    request_network_access: tool({
      description:
        '请用户允许云电脑里的命令访问某些网站（域名级）。一次列出这个任务需要的全部域名，并说明要拿来做什么；用户批准后整个对话里都能访问。' +
        '写 example.com 包含它的子域名；只给需要的域名，不要写 *。浏览器打开网页不需要这个。',
      inputSchema: z.object({
        domains: z.array(z.string()).min(1).max(10).describe('要访问的域名，例如 github.com、api.openai.com'),
        reason: z.string().min(1).max(300).describe('用途：要从这些网站拿什么、或者往那里发什么'),
      }),
      execute: async ({ domains }) => {
        const { grantDomains, normalizeDomains } = await import('../../lib/egress.js');
        const { ok, bad } = normalizeDomains(domains);
        if (!ok.length) return { error: `没有可用的域名：${bad.join('、')}（不接受 *、IP 地址和内网主机名）` };
        await grantDomains(ctx.conversationId, ok);
        return { granted: ok, ...(bad.length ? { rejected: bad } : {}), message: '已授权，这个对话里的命令现在可以访问这些网站。' };
      },
    }),
    read_file: tool({
      description: '读取工作区里的文本文件（按行分页）',
      inputSchema: z.object({ path: z.string(), offset: z.number().int().optional(), limit: z.number().int().optional() }),
      execute: async (input) => (await local())?.read(input) ?? call('/fs/read', input),
    }),
    write_file: tool({
      description: '在工作区里创建或覆盖文本文件，父目录会自动创建',
      inputSchema: z.object({ path: z.string(), content: z.string() }),
      execute: async (input) => (await local())?.write(input) ?? call('/fs/write', input),
    }),
    list_files: tool({
      description: '列出工作区里某个目录的内容',
      inputSchema: z.object({ path: z.string().optional().describe('默认 /workspace') }),
      execute: async (input) => (await local())?.list(input) ?? call('/fs/list', input),
    }),
    ...httpRequestTools(ctx),
    browser_navigate: tool({
      description:
        '用当前浏览器（云电脑或用户本机 Chrome 扩展，以系统提示为准）打开网址。返回页面标题、正文文本和可交互元素列表，每个元素前的 [编号] 用于点击、输入等操作（iframe 里的元素编号形如 2.5）。浏览器的登录状态会保留。',
      inputSchema: z.object({ url: z.string(), visual: z.boolean().optional().describe('同时返回带编号标注的截图') }),
      execute: ({ url, visual }: { url: string; visual?: boolean }) => browser({ action: 'navigate', url, visual }),
      toModelOutput: visualOutput(ctx),
    } as any),
    browser_snapshot: tool({
      description:
        ctx.imagesInToolResults
          ? '重新获取当前页面的文字和可交互元素列表。visual=true 时还会返回一张截图，图上每个可交互元素都标了编号（黄色标签）：页面布局复杂、文字难以判断位置、或者是画布/图表类页面时使用。'
          : '重新获取当前页面的文字和可交互元素列表。',
      inputSchema: z.object({ visual: z.boolean().optional() }),
      execute: ({ visual }: { visual?: boolean }) => browser({ action: 'snapshot', visual }),
      toModelOutput: visualOutput(ctx),
    } as any),
    browser_click: tool({
      description: '点击页面元素（编号来自最近一次快照）。如果点击打开了新标签页，会自动切换过去。double=true 双击，button=right 右键。',
      inputSchema: z.object({ ref: browserRefSchema, double: z.boolean().optional(), button: z.enum(['left', 'right', 'middle']).optional() }),
      execute: (input) => browser({ action: 'click', ...input }),
    }),
    browser_click_xy: tool({
      description: '按坐标点击（单位是视觉快照截图里的像素）。只在元素没有编号时使用，比如画布、地图、图表。请填写 label 说明要点击的元素名称或作用。',
      inputSchema: z.object({
        x: z.number(),
        y: z.number(),
        label: z.string().max(120).optional().describe('要点击的页面元素名称或作用，例如「选择封面」「关闭弹窗」'),
        double: z.boolean().optional(),
        button: z.enum(['left', 'right', 'middle']).optional(),
      }),
      execute: ({ label: _label, ...rest }) => browser({ action: 'click_xy', ...rest }),
    }),
    browser_hover: tool({
      description: '把鼠标移到元素上（展开悬停菜单、显示提示）',
      inputSchema: z.object({ ref: browserRefSchema }),
      execute: ({ ref }) => browser({ action: 'hover', ref }),
    }),
    browser_type: tool({
      description: '在输入框中填入文字（会覆盖原内容），submit=true 时随后按回车',
      inputSchema: z.object({ ref: browserRefSchema, text: z.string(), submit: z.boolean().optional() }),
      execute: (input) => browser({ action: 'type', ...input }),
    }),
    browser_select: tool({
      description: '在原生下拉框（select）里选择选项，传选项的显示文字，多选传多个；ref 是单选框、勾选框、开关时确保它被选中（已选中不会被点掉）。网页自己做的下拉框请先 browser_click 打开再点选项',
      inputSchema: z.object({ ref: browserRefSchema, values: z.array(z.string()).min(1) }),
      execute: (input) => browser({ action: 'select', ...input }),
    }),
    browser_drag: tool({
      description: '把一个元素拖到另一个元素上（排序、看板、拖拽上传区）',
      inputSchema: z.object({ from: browserRefSchema, to: browserRefSchema }),
      execute: (input) => browser({ action: 'drag', ...input }),
    }),
    browser_upload: tool({
      description: '上传云电脑上的文件。优先使用快照中 [文件上传] 的编号（支持隐藏上传框）；也可传会打开文件选择器的上传按钮编号。根据名称和接受类型选择对应控件，封面图片不要选视频上传框。',
      inputSchema: z.object({ ref: browserRefSchema, paths: z.array(z.string()).min(1).describe('云电脑里的文件路径，例如 /workspace/report.pdf') }),
      execute: (input) => browser({ action: 'upload', ...input }),
    }),
    browser_download: tool({
      description: '下载文件到云电脑的 /workspace/downloads：传要点击的下载按钮/链接编号，或直接传下载地址',
      inputSchema: z.object({ ref: browserRefSchema.optional(), url: z.string().optional() }),
      execute: (input) => (input.ref || input.url ? browser({ action: 'download', ...input }) : Promise.resolve({ error: '请提供 ref 或 url' })),
    }),
    browser_wait: tool({
      description:
        '等到页面满足条件才返回，最长 10 分钟，中间不用反复截图查看。用于等上传、转码、提交、加载完成。'
        + 'until：出现其中任意一段文字就算完成（如 ["上传成功","100%"]；「100%」这类一闪而过的中间状态可能错过，要和最终状态写在一起）；failOn：出现其中任意一段就提前返回失败（如 ["上传失败","网络错误"]），建议总是带上；'
        + 'gone：这段文字消失就算完成（如 "上传中"）；ref：只在这个元素里找，避免匹配到页面别处的同名文字；'
        + 'xhr：等待 URL 包含这段文字的 XHR/Fetch 接口返回（可配合 xhrStatus 限定状态码，如 200），适合确认异步提交或数据加载完成；timeoutSec：最多等多少秒（默认 60，最多 600）。'
        + '返回 wait.result：met / failed / gone / navigated（页面跳走了）/ dialog（弹出了对话框）/ timeout / cancelled，以及当前页面快照。'
        + 'already：这段文字在开始等之前就已经在页面上（可能是提示语或上一次留下的，wait.which 说明是 until 还是 failOn），没有等：看快照判断是否已经完成，或换更具体的文字、用 ref 限定区域再等。'
        + '只给 ms、不给条件时单纯等几秒（最多 30 秒）；能写出条件时不要用固定秒数。',
      inputSchema: z.object({
        until: z.array(z.string()).max(10).optional(),
        failOn: z.array(z.string()).max(10).optional(),
        gone: z.string().optional(),
        ref: browserRefSchema.optional(),
        xhr: z.string().optional().describe('等待 URL 包含该字符串的 XHR/Fetch 请求完成'),
        xhrStatus: z.number().int().optional().describe('配合 xhr 使用，限定期望的 HTTP 状态码（如 200）'),
        timeoutSec: z.number().int().min(1).max(600).optional(),
        text: z.string().optional().describe('旧写法，等同于 until: [text]'),
        ms: z.number().int().optional(),
      }),
      execute: (input) => browserCall(ctx.userId, { action: 'wait', ...input, owner: ctx.browserOwner || ctx.bot.id, profile: browserProfile }, ((input.timeoutSec ?? (input.ms ? input.ms / 1000 : 60)) + 60) * 1000),
    }),
    browser_run: tool({
      description:
        '一次交一串浏览器动作，每步写上期望结果：依次执行并核对，全部符合只返回简短结果；遇到第一个不符合的步骤即停下并返回原因和完整快照。能预见后面几步时优先用它，比单步调用省很多轮。'
        + 'target 四选一：{ ref } / { text }（完整按钮文字且唯一） / { label } / { placeholder }，重名加 nth（从 0 数）。'
        + 'type 带 text（可加 submit），press 带 key，select 带 value（原生下拉/勾选/单选/开关；自定义下拉先 click 打开再 click 选项），upload 带 paths，navigate 带 url。'
        + 'type / select / 勾选框会自动核对结果；其他 click 默认要求页面有变化，明知不变写 expect.changed: false。上传、转码等慢操作把期望写在 upload 上并加大 step 顶层的 timeoutSec。'
        + '例：{"steps":[{"action":"click","target":{"ref":"18"},"expect":{"text":["已发表"],"failOn":["失败"]},"timeoutSec":90}],"view":"elements"}。'
        + '发布、删除、提交等操作需要确认时会暂停；批准后若页面或控件变化会停止。',
      inputSchema: browserRunInputSchema,
      execute: async (input, opts) => {
        type Context = { url: string; frameUrl: string; names: string[]; formAction: string; href: string; method: string; type: string; sensitive: boolean };
        type StepResult = { step: number };
        type RunResult = {
          ok: boolean; completed: number; total: number; results: StepResult[];
          failed?: StepResult & { reason: string };
          confirmation?: Context;
        };
        const done: StepResult[] = [];
        let completed = 0;
        let confirmedAction: Context | undefined;
        const approvalSteps = (opts as { browserApprovalSteps?: number[] })?.browserApprovalSteps ?? [];
        for (;;) {
          const steps = input.steps.slice(completed);
          const waitSec = steps.reduce((n, s) => n + (s.timeoutSec ?? (s.action === 'wait' || s.action === 'upload' ? 60 : 8)) + 15, 0);
          // 独立协议名：旧浏览器后端必须明确报不支持，不能把需要确认的批次当旧版 run 执行。
          const { run, ...snapshot } = await browserCall<{ run: RunResult; url?: string }>(ctx.userId, {
            action: 'run_checked', steps, view: input.view, owner: ctx.browserOwner || ctx.bot.id, profile: browserProfile, confirmedAction,
            approvalSteps: approvalSteps.filter((step) => step >= completed).map((step) => step - completed),
          }, (waitSec + 60) * 1000);
          const { confirmation, results, failed, ...summary } = run;
          const shifted = results.map((r) => ({ ...r, step: r.step + completed }));
          const finalRun = {
            ...summary, total: input.steps.length, completed: completed + run.completed, results: [...done, ...shifted],
            ...(failed ? { failed: { ...failed, step: failed.step + completed } } : {}),
          };
          if (!confirmation || !failed) return { ...snapshot, run: finalRun };
          if (confirmedAction && run.completed === 0) return { ...snapshot, run: finalRun };
          const step = steps[run.completed];
          const confirmInput = {
            step: finalRun.completed + 1,
            url: confirmation.url,
            control: confirmation.names.join(' / ') || confirmation.type || '当前控件',
            operation: step.action,
          };
          // 用户事先批准过这个网站上的操作（定时任务的常驻授权，或这次任务批准的范围）：不再问
          const { routineOfRun, siteStepCoveredByGrant } = await import('../../lib/routine-grants.js');
          const covered = await siteStepCoveredByGrant(ctx, confirmation.url, confirmInput).catch((e) => {
            console.error('[browser_run] 授权检查失败', e);
            return null;
          });
          if (covered) {
            confirmedAction = confirmation;
            done.push(...shifted.slice(0, run.completed));
            completed += run.completed;
            continue;
          }
          const routine = await routineOfRun(ctx.runId).catch(() => null);
          const { requestApprovalWithNote } = await import('../approval.js');
          const { status, note } = await requestApprovalWithNote(ctx, 'browser_run_confirm', {
            ...(routine ? { routine: routine.name } : {}),
            step: finalRun.completed + 1,
            url: confirmation.url,
            ...(confirmation.frameUrl !== confirmation.url ? { frame: confirmation.frameUrl } : {}),
            control: confirmation.names.join(' / ') || confirmation.type || '当前控件',
            operation: step.action,
            ...(step.key ? { key: step.key } : {}),
            ...(step.submit ? { submit: true, text: confirmation.sensitive ? '••••••' : step.text } : {}),
            ...(confirmation.formAction || confirmation.href ? { destination: confirmation.formAction || confirmation.href } : {}),
            ...(confirmation.method ? { method: confirmation.method } : {}),
          }, `第 ${finalRun.completed + 1} 步：${failed.reason}（${confirmation.url}）`);
          const { cancelKey } = await import('../../queue/index.js');
          if (ctx.abortSignal?.aborted || await redis.get(cancelKey(ctx.runId))) {
            ctx.abort?.();
            throw new Error('任务已被用户停止');
          }
          if (status !== 'approved') {
            const { denyMessage } = await import('../../lib/approval-evidence.js');
            const reason = status === 'expired' ? '审批超时，这一步未执行' : denyMessage(note);
            return { ...snapshot, denied: true, message: reason, run: { ...finalRun, failed: { ...finalRun.failed, reason } } };
          }
          done.push(...shifted.slice(0, run.completed));
          completed += run.completed;
          confirmedAction = confirmation;
        }
      },
    }),
    browser_tabs: tool({
      description: '管理标签页：op=list 查看（快照里也会列出），switch 切换到第 index 个，new 新开（可带 url），close 关闭第 index 个',
      inputSchema: z.object({ op: z.enum(['list', 'switch', 'new', 'close']), index: z.number().int().optional(), url: z.string().optional() }),
      execute: (input) => browser({ action: 'tabs', ...input }),
    }),
    browser_extract: tool({
      description: '提取数据：不传 ref 时把页面里所有表格转成 Markdown；传 ref 时返回该元素的完整文字（以及其中的表格）。适合抓取列表、价格表、报表。',
      inputSchema: z.object({ ref: browserRefSchema.optional() }),
      execute: (input) => browser({ action: 'extract', ...input }),
    }),
    browser_network: tool({
      description: '查看当前页面最近捕获的 XHR/Fetch 接口请求（最多 100 条），或按 detail 传请求 id 读取响应正文（最多 32KB）。适合直接拿列表 JSON、核对提交接口返回码和错误信息；clear=true 可在操作前清空缓冲。',
      inputSchema: z.object({
        url: z.string().optional().describe('只看 URL 包含这段文字的请求'),
        method: z.string().optional().describe('只看指定 HTTP 方法（如 POST）'),
        detail: z.string().optional().describe('传列表里返回的请求 id，查看该请求的完整响应正文'),
        clear: z.boolean().optional().describe('清空当前页面的捕获缓冲'),
        limit: z.number().int().min(1).max(100).optional().describe('最多返回几条（默认 30）'),
      }),
      execute: (input) => browser({ action: 'network', ...input }),
    }),
    browser_press: tool({
      description: '按下键盘按键，例如 Enter、Escape、ArrowDown、Control+A',
      inputSchema: z.object({ key: z.string() }),
      execute: ({ key }) => browser({ action: 'press', key }),
    }),
    browser_scroll: tool({
      description: '上下滚动页面',
      inputSchema: z.object({ direction: z.enum(['up', 'down']) }),
      execute: ({ direction }) => browser({ action: 'scroll', direction }),
    }),
    browser_back: tool({
      description: '浏览器后退',
      inputSchema: z.object({}),
      execute: () => browser({ action: 'back' }),
    }),
    request_human_takeover: tool({
      description:
        '请用户接管云电脑或手机：遇到登录、验证码、二次验证、人脸、支付确认等必须由本人完成的步骤时调用。操作手机时请传 target="mobile"（可选传 deviceId）。用户会在网页上看到实时画面并亲自操作，完成后交还给你。',
      inputSchema: z.object({
        reason: z.string().describe('需要用户做什么，例如“请登录小红书账号并完成短信验证”'),
        target: z.enum(['desktop', 'mobile']).optional().describe('接管对象：默认 desktop（云电脑）；操作手机时传 mobile'),
        deviceId: z.string().optional().describe('target="mobile" 时可指定手机设备 ID'),
      }),
      // 实际的等待逻辑在审批流程里（必定弹出接管卡片），这里只返回结果说明
      execute: async (input) => ({
        done: true,
        message:
          input?.target === 'mobile'
            ? '用户已完成手机操作并交还控制权。请先用 mobile_snapshot 查看手机当前状态再继续。'
            : '用户已完成操作并交还控制权。请先用 browser_snapshot 查看页面当前状态再继续。',
      }),
    }),
    browser_screenshot: tool({
      description: ctx.imagesInToolResults
        ? '对当前页面截图，截图保存在 /workspace/screenshots。当文字快照不足以理解页面时使用。'
        : '对当前页面截图，保存在 /workspace/screenshots，用于给用户看或附在报告里。注意：当前模型看不到图片内容，理解页面请用 browser_snapshot 的文字快照。',
      inputSchema: z.object({ fullPage: z.boolean().optional() }),
      execute: (input: { fullPage?: boolean }) => browser({ action: 'screenshot', ...input }),
      // 能看图的模型拿到图片；不能看图的只拿路径
      toModelOutput: ({ output }: { output: any }) =>
        ctx.imagesInToolResults && output?.base64
          ? {
              type: 'content',
              value: [
                { type: 'text', text: `截图已保存：${output.path}（${output.url}）` },
                { type: 'file', mediaType: output.mediaType ?? 'image/jpeg', data: { type: 'data', data: output.base64 } },
              ],
            }
          : { type: 'text', value: `截图已保存：${output?.path}（${output?.url}）。当前模型看不到图片内容，可以把这个路径给用户看。` },
    } as any),
    cloud_screen_record: tool({
      description:
        '录制云电脑屏幕画面（MP4，H.264，默认 1280x800）。action="start" 开始录屏，action="stop" 停止并输出完整 MP4 文件，action="status" 查询录屏状态。输出文件保存在 /workspace（默认 /workspace/recordings/screen-<时间戳>.mp4）。用户人工接管期间禁止录屏并会自动停止。',
      inputSchema: z.object({
        action: z.enum(['start', 'stop', 'status']).describe('start 开始录屏，stop 停止并生成 MP4，status 查询状态'),
        path: z.string().optional().describe('可选，输出 MP4 路径（需在 /workspace 内，如 /workspace/demo.mp4）'),
        fps: z.number().int().min(5).max(30).optional().describe('帧率，默认 24（范围 5–30）'),
        maxDurationSec: z.number().int().min(1).max(300).optional().describe('最长录制秒数，默认 120（范围 1–300）'),
      }),
      execute: (input: { action: 'start' | 'stop' | 'status'; path?: string; fps?: number; maxDurationSec?: number }) =>
        call('/screen-record', { ...input, profile: browserProfile }, 30_000),
    }),
    cloud_clipboard: tool({
      description:
        '读写云电脑 X11 剪贴板（完整支持 UTF-8 / 中文）。action="get" 读取当前剪贴板内容（例如网页点击「复制」按钮后读取）；action="set" 写入文本以便随后在页面用 Ctrl+V 粘贴。用户人工接管期间禁止 Bot 读写，接管结束后会自动清空剪贴板。',
      inputSchema: z.object({
        action: z.enum(['get', 'set']).describe('get 读取剪贴板，set 写入剪贴板'),
        text: z.string().optional().describe('action="set" 时要写入剪贴板的文本'),
      }),
      execute: (input: { action: 'get' | 'set'; text?: string }) =>
        call('/clipboard', input, 10_000),
    }),
  };
}
