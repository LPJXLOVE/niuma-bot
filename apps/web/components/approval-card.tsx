'use client';
import { useState, type ReactNode } from 'react';
import { toolLabel, type Approval } from '@/lib/api';
import { describeCron } from './routines';

/** 审批卡片：按工具把“要做什么”写成人能一眼看懂的样子；原始参数折叠起来 */

const Code = ({ children }: { children: ReactNode }) => (
  <pre className="max-h-48 overflow-auto rounded-xl bg-panel/80 px-3 py-2 font-mono text-xs whitespace-pre-wrap">{children}</pre>
);
const Row = ({ k, children }: { k: string; children: ReactNode }) => (
  <div className="flex gap-2 text-sm">
    <span className="w-14 shrink-0 text-muted">{k}</span>
    <span className="min-w-0 flex-1 break-words">{children}</span>
  </div>
);

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

function Url({ url }: { url: string }) {
  const host = hostOf(url);
  return (
    <div className="text-sm">
      {host && <div className="font-medium">{host}</div>}
      <div className="font-mono text-xs break-all text-muted">{url}</div>
    </div>
  );
}

/** 写文件：显示前几行 */
function FilePreview({ path, content }: { path: string; content?: string }) {
  const lines = (content ?? '').replace(/\n$/, '').split('\n');
  return (
    <div className="space-y-1">
      <div className="font-mono text-sm break-all">{path}</div>
      {content !== undefined && (
        <>
          <Code>{lines.slice(0, 12).join('\n')}{lines.length > 12 ? '\n…' : ''}</Code>
          <div className="text-xs text-muted">共 {lines.length} 行</div>
        </>
      )}
    </div>
  );
}

/** 改文件：旧内容 → 新内容 */
function Diff({ path, before, after }: { path: string; before: string; after: string }) {
  const cut = (s: string) => s.split('\n').slice(0, 10);
  return (
    <div className="space-y-1">
      <div className="font-mono text-sm break-all">{path}</div>
      <pre className="max-h-56 overflow-auto rounded-xl bg-panel/80 px-3 py-2 font-mono text-xs whitespace-pre-wrap">
        {cut(before).map((l, i) => <div key={`a${i}`} className="text-err">- {l}</div>)}
        {cut(after).map((l, i) => <div key={`b${i}`} className="text-ok">+ {l}</div>)}
      </pre>
    </div>
  );
}

/** 不认识的工具：简单字段逐行列出 */
function Fields({ input }: { input: Record<string, unknown> }) {
  const entries = Object.entries(input).slice(0, 8);
  if (!entries.length) return null;
  return (
    <div className="space-y-1">
      {entries.map(([k, v]) => (
        <Row key={k} k={k}>
          {typeof v === 'string' ? (v.length > 300 ? `${v.slice(0, 300)}…` : v) : <span className="font-mono text-xs">{JSON.stringify(v).slice(0, 300)}</span>}
        </Row>
      ))}
    </div>
  );
}

const FIELD: Record<string, string> = { username: '用户名', password: '密码', value: '内容' };

export function approvalBody(name: string, input: any): ReactNode {
  const i = input && typeof input === 'object' ? input : {};
  switch (name) {
    case 'bash':
    case 'cloud_bash':
    case 'Bash':
      return (
        <div className="space-y-1.5">
          {i.description && <div className="text-sm">{i.description}</div>}
          <Code>{i.command}</Code>
          {i.cwd && <Row k="目录">{i.cwd}</Row>}
          {i.secrets?.length > 0 && <Row k="凭据">会以环境变量注入：{i.secrets.join('、')}</Row>}
        </div>
      );
    case 'request_task_permissions': {
      const kinds: Record<string, string> = { site_actions: '在网站上上传、提交、发布', connector_write: '通过连接器新建、修改', git_push: '推送代码到', use_credential: '把凭据填进网页' };
      return (
        <div className="space-y-1.5">
          {i.purpose && <div className="text-sm font-medium">{i.purpose}</div>}
          <ul className="space-y-1 text-sm">
            {(Array.isArray(i.permissions) ? i.permissions : []).map((p: any, n: number) => (
              <li key={n} className="rounded-lg bg-panel/70 px-2.5 py-1.5">
                <span className="text-muted">{kinds[p?.kind] ?? p?.kind}</span> <code className="text-xs">{p?.where}</code>
                {p?.detail && <div className="text-xs text-muted">{p.detail}</div>}
              </li>
            ))}
          </ul>
          <div className="text-xs text-muted">批准后这个对话里 24 小时内，范围内的步骤不再逐一询问；删除、付款、强推这类撤不回的照样会问。</div>
        </div>
      );
    }
    case 'browser_navigate':
    case 'WebFetch':
      return <Url url={i.url} />;
    case 'browser_click':
      return <div className="text-sm">点击页面上编号为 [{i.ref}] 的元素{i.double ? '（双击）' : ''}</div>;
    case 'browser_click_xy':
      return <div className="text-sm">点击页面坐标 ({i.x}, {i.y})</div>;
    case 'browser_type':
      return (
        <div className="space-y-1">
          <div className="text-sm">在 [{i.ref}] 输入{i.submit ? '后按回车' : ''}：</div>
          <Code>{i.text}</Code>
        </div>
      );
    case 'browser_select':
      return <div className="text-sm">在 [{i.ref}] 选择：{(i.values ?? []).join('、')}</div>;
    case 'browser_upload':
      return <Row k="上传">{(i.paths ?? []).join('、')}</Row>;
    case 'browser_fill_secret':
      return <div className="text-sm">把保险箱「{i.name}」的{FIELD[i.field] ?? i.field}填进 [{i.ref}]{i.submit ? '，然后提交' : ''}（Bot 看不到明文）</div>;
    case 'browser_press':
      return <div className="text-sm">按键 <kbd className="rounded bg-panel px-1.5 font-mono text-xs">{i.key}</kbd></div>;
    case 'write_file':
    case 'cloud_write_file':
    case 'Write':
      return <FilePreview path={i.path ?? i.file_path} content={i.content} />;
    case 'Edit':
      return <Diff path={i.file_path} before={i.old_string ?? ''} after={i.new_string ?? ''} />;
    case 'MultiEdit':
      return <Row k="修改">{i.file_path}（{i.edits?.length ?? 0} 处）</Row>;
    case 'create_bot':
      return (
        <div className="space-y-1">
          <Row k="名称">{i.name}</Row>
          <Row k="职责"><span className="whitespace-pre-wrap">{i.role}</span></Row>
        </div>
      );
    case 'create_group':
      return (
        <div className="space-y-1">
          <Row k="群名称">{i.title}</Row>
          {Array.isArray(i.botIds) && <Row k="成员">{i.botIds.join('、')}{i.includeSelf ? '（含自己）' : ''}</Row>}
          {i.goal && <Row k="看板目标">{i.goal}</Row>}
          {i.routine && (
            <Row k="定时任务">
              {i.routine.cron ? `${describeCron(i.routine.cron)} · ` : i.routine.at ? `${i.routine.at} · ` : ''}
              {i.routine.prompt}
            </Row>
          )}
          {i.openingMessage && <Row k="开场消息"><span className="whitespace-pre-wrap">{i.openingMessage}</span></Row>}
        </div>
      );
    case 'create_routine':
    case 'update_routine':
      return (
        <div className="space-y-1">
          {i.name && <Row k="名称">{i.name}</Row>}
          {i.cron && <Row k="时间">{describeCron(i.cron)}</Row>}
          {i.at && <Row k="时间">{i.at}</Row>}
          {i.trigger === 'webhook' && <Row k="触发">Webhook 调用时</Row>}
          {i.enabled === false && <Row k="状态">暂停</Row>}
          {i.prompt && <Row k="要做">{i.prompt}</Row>}
        </div>
      );
    case 'send_email':
      return (
        <div className="space-y-1">
          <Row k="收件人">{i.reply && !i.to ? '回复收到的那封邮件的发件人' : i.to}</Row>
          {i.cc && <Row k="抄送">{i.cc}</Row>}
          <Row k="主题">{i.subject || (i.reply ? 'Re: 原邮件主题' : '（无主题）')}</Row>
          <Code>{i.body}</Code>
        </div>
      );
    case 'delegate_task':
      return <Row k="任务">{i.task}</Row>;
    case 'publish_page':
    case 'canvas_write':
      return <Row k="标题">{i.title}</Row>;
    default:
      return <Fields input={i} />;
  }
}

/** 词级差异：旧规则 → 新规则，删掉的划线、新增的高亮 */
function wordDiff(before: string, after: string) {
  const a = before.split(/(\s+|[，。；、,.;])/).filter(Boolean);
  const b = after.split(/(\s+|[，。；、,.;])/).filter(Boolean);
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: { t: string; k: 'same' | 'del' | 'add' }[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ t: a[i], k: 'same' }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ t: a[i++], k: 'del' });
    else out.push({ t: b[j++], k: 'add' });
  }
  while (i < a.length) out.push({ t: a[i++], k: 'del' });
  while (j < b.length) out.push({ t: b[j++], k: 'add' });
  return out;
}

/** 分类器起草的允许规则：点「以后都允许」就存进 Bot；是在改旧规则时显示新旧差异 */
function ProposedRule({ rule, replaces }: { rule: string; replaces?: string | null }) {
  return (
    <div className="mt-2.5 rounded-xl border border-line bg-panel/70 px-3 py-2 text-sm">
      <div className="mb-0.5 text-xs text-muted">{replaces ? '点「以后都允许」会把这条允许规则改成：' : '点「以后都允许」会新增这条允许规则：'}</div>
      {replaces ? (
        <div className="break-words">
          {wordDiff(replaces, rule).map((w, n) => (
            <span key={n} className={w.k === 'del' ? 'text-err line-through' : w.k === 'add' ? 'rounded bg-ok/15 text-ok' : ''}>{w.t}</span>
          ))}
        </div>
      ) : (
        <div className="break-words">{rule}</div>
      )}
    </div>
  );
}

export function ApprovalCard({ a, who, onDecide }: { a: Approval; who: string; onDecide: (d: 'approve' | 'deny' | 'always') => void }) {
  const [raw, setRaw] = useState(false);
  return (
    <div className="max-w-[min(560px,90%)] rounded-[20px] rounded-bl-md border border-warn/30 bg-warn-soft p-3.5">
      <div className="font-medium">{who} 想要{toolLabel(a.toolName)}</div>
      {a.reason && <div className="mt-0.5 text-xs text-warn">{a.reason}</div>}
      <div className="mt-2.5">{approvalBody(a.toolName, a.input)}</div>
      {a.proposedRule && <ProposedRule rule={a.proposedRule} replaces={a.proposedReplaces} />}
      <button className="mt-2 text-xs text-muted hover:text-fg" onClick={() => setRaw(!raw)}>{raw ? '收起原始参数' : '查看原始参数'}</button>
      {raw && <pre className="mt-1 max-h-40 overflow-auto rounded-xl bg-panel/70 p-2.5 font-mono text-xs whitespace-pre-wrap">{JSON.stringify(a.input, null, 2)}</pre>}
      <div className="mt-3 flex flex-wrap gap-2 max-md:[&>button]:min-h-11">
        <button className="btn-primary" onClick={() => onDecide('approve')}>允许</button>
        {a.toolName !== 'request_task_permissions' && <button className="btn" onClick={() => onDecide('always')}>{a.proposedRule ? '以后都允许' : '始终允许'}</button>}
        <button className="btn-danger" onClick={() => onDecide('deny')}>拒绝</button>
      </div>
    </div>
  );
}
