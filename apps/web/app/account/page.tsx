'use client';
import { useEffect, useState } from 'react';
import { PageHeader } from '@/components/shell';
import { PushSettings } from '@/components/push-settings';
import { API_URL, api, TEAM_ROLE_LABEL, type SessionUser } from '@/lib/api';
import { CopyButton } from '@/components/tool-card';

export default function AccountPage() {
  const [user, setUser] = useState<SessionUser | null>(null);
  useEffect(() => {
    api<{ user: SessionUser | null }>('/api/auth/state').then((s) => setUser(s.user));
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title="账号" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-lg space-y-4 px-4 py-6">
          <div className="card p-4">
            <div className="label">当前登录</div>
            <div className="font-medium">{user?.email}</div>
            <div className="text-xs text-muted">在当前团队中是 {user ? TEAM_ROLE_LABEL[user.teamRole] : ''}</div>
          </div>
          <PushSettings />
          <QuickChatSettings />
          <PasswordForm />
          <a href="/team" className="card block p-4 transition hover:bg-hover">
            <div className="font-medium">团队成员与设置 →</div>
            <div className="text-xs text-muted">添加成员、调整角色、邮件触发等团队级设置已移到「团队设置」。</div>
          </a>
          <button className="btn-danger w-full" onClick={async () => { await api('/api/auth/logout', { method: 'POST' }); window.location.href = '/login'; }}>退出登录</button>
        </div>
      </div>
    </div>
  );
}

/** 快捷对话：页面里按 ⌘K；在 Mac 上任何地方用「快捷指令」绑定全局快捷键 */
function QuickChatSettings() {
  const [state, setState] = useState<{ exists: boolean; createdAt: string | null } | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [guide, setGuide] = useState(false);
  useEffect(() => { api<{ exists: boolean; createdAt: string | null }>('/api/quick-token').then(setState).catch(() => {}); }, []);
  const endpoint = `${API_URL || window.location.origin}/api/quick`;
  const curl = `curl -s ${endpoint} -H "Authorization: Bearer ${token ?? '你的令牌'}" -H "content-type: application/json" -d '{"text":"今天有什么要处理的？","wait":true}'`;
  return (
    <div className="card space-y-3 p-4">
      <div>
        <div className="font-medium">快捷对话</div>
        <div className="text-xs text-muted">在 Niuma Bot 里任何页面按 <kbd className="rounded bg-code px-1 font-mono">⌘K</kbd> 直接给 Bot 发消息。想在 Mac 上任何地方都能用，生成一个令牌，配合「快捷指令」绑定全局快捷键。</div>
      </div>
      {token ? (
        <div className="space-y-1.5">
          <div className="text-xs text-warn">令牌只显示这一次，请现在复制保存。它只能用来发快捷消息，不能做别的。</div>
          <div className="flex items-center gap-1.5">
            <code className="min-w-0 flex-1 truncate rounded-lg bg-code px-2 py-1 text-xs">{token}</code>
            <CopyButton text={token} />
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <button className="btn" onClick={async () => { if (state?.exists && !confirm('重新生成后，旧令牌立即失效。继续？')) return; setToken((await api<{ token: string }>('/api/quick-token', { method: 'POST' })).token); setState({ exists: true, createdAt: new Date().toISOString() }); }}>
            {state?.exists ? '重新生成令牌' : '生成令牌'}
          </button>
          {state?.exists && <button className="btn-danger" onClick={async () => { await api('/api/quick-token', { method: 'DELETE' }); setState({ exists: false, createdAt: null }); }}>停用</button>}
          {state?.exists && <span className="text-xs text-muted">已生成于 {new Date(state.createdAt!).toLocaleDateString('zh-CN')}</span>}
        </div>
      )}
      <button className="text-sm text-accent" onClick={() => setGuide(!guide)}>{guide ? '收起' : '怎么设置全局快捷键 ›'}</button>
      {guide && (
        <ol className="list-decimal space-y-1.5 pl-5 text-sm">
          <li>打开 Mac 上的「快捷指令」App，新建快捷指令</li>
          <li>加入「要求输入」（提示：让 Bot 做什么）</li>
          <li>
            加入「获取 URL 内容」：网址 <code className="rounded bg-code px-1 text-xs">{endpoint}</code>，方法 POST，头部加 <code className="rounded bg-code px-1 text-xs">Authorization: Bearer 令牌</code>，请求体选 JSON：<code className="rounded bg-code px-1 text-xs">text</code> = 上一步的输入，<code className="rounded bg-code px-1 text-xs">wait</code> = 是
          </li>
          <li>加入「获取词典值」取 <code className="rounded bg-code px-1 text-xs">reply</code>，再加「显示结果」</li>
          <li>在快捷指令的详情里「添加键盘快捷键」，比如 ⌥Space</li>
        </ol>
      )}
      <details className="text-xs text-muted">
        <summary className="cursor-pointer">用命令行试试</summary>
        <div className="relative mt-1.5">
          <pre className="overflow-x-auto rounded-lg bg-code p-2.5 pr-9 whitespace-pre-wrap">{curl}</pre>
          <div className="absolute top-1 right-1"><CopyButton text={curl} /></div>
        </div>
      </details>
    </div>
  );
}

function PasswordForm() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <form className="card space-y-3 p-4" onSubmit={async (e) => {
      e.preventDefault();
      setMsg(null);
      try {
        await api('/api/auth/password', { method: 'POST', body: { current, next } });
        setMsg('✅ 密码已修改');
        setCurrent(''); setNext('');
      } catch (err: any) { setMsg(`❌ ${err.message}`); }
    }}>
      <div className="font-medium">修改密码</div>
      <input className="input" type="password" placeholder="当前密码" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />
      <input className="input" type="password" placeholder="新密码（至少 8 位）" autoComplete="new-password" minLength={8} value={next} onChange={(e) => setNext(e.target.value)} required />
      {msg && <div className="text-sm">{msg}</div>}
      <button className="btn">保存</button>
    </form>
  );
}

