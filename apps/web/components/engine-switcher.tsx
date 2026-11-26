'use client';
import { useEffect, useState } from 'react';
import { XIcon } from '@/components/icons';
import { api, ENGINE_LABEL, type Bot, type ConversationOverride, type Engine, type LocalAgent, type Provider } from '@/lib/api';

function formatActiveLabel(bot: Bot, override?: ConversationOverride | null): string {
  const activeEngine: Engine = override?.engine ?? bot.engine;
  if (activeEngine === 'model') {
    return override?.modelId ?? bot.modelId ?? '模型 API';
  }
  const model = override?.agentModel ?? bot.agentConfig?.model;
  return `${ENGINE_LABEL[activeEngine]}${model ? ` · ${model}` : ''}`;
}

/** 仅当对话处于临时切换引擎/模型状态时显示的轻量提示条 */
export function EngineOverrideBar({
  conversationId,
  bot,
  override,
  disabled,
  onOpenPicker,
  onChanged,
}: {
  conversationId: string;
  bot: Bot;
  override: ConversationOverride;
  disabled?: boolean;
  onOpenPicker: () => void;
  onChanged: () => void | Promise<void>;
}) {
  const [resetting, setResetting] = useState(false);

  async function reset() {
    setResetting(true);
    try {
      await api(`/api/conversations/${conversationId}/engine`, { method: 'PATCH', body: { reset: true } });
      await onChanged();
    } finally {
      setResetting(false);
    }
  }

  return (
    <div className="mx-auto mb-1.5 flex w-full max-w-3xl items-center justify-between gap-2 px-4">
      <div className="flex min-w-0 flex-1 items-center gap-2 rounded-2xl border border-accent/25 bg-accent-soft/70 px-3 py-1.5 text-xs text-accent">
        <span className="truncate">
          当前临时使用 <span className="font-medium">{formatActiveLabel(bot, override)}</span>
          {override.handoffFromLabel ? `（已从 ${override.handoffFromLabel} 交接上下文）` : ''}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <button type="button" disabled={disabled || resetting} onClick={onOpenPicker} className="hover:underline disabled:opacity-50">
            更换
          </button>
          <button type="button" disabled={disabled || resetting} onClick={reset} className="hover:underline disabled:opacity-50">
            {resetting ? '恢复中…' : '恢复默认'}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 从输入框「+」菜单或提示条打开的引擎/模型切换弹窗 */
export function EngineSwitcherDialog({
  open,
  onClose,
  conversationId,
  bot,
  override,
  onChanged,
}: {
  open: boolean;
  onClose: () => void;
  conversationId: string;
  bot: Bot;
  override: ConversationOverride | null | undefined;
  onChanged: () => void | Promise<void>;
}) {
  const [providers, setProviders] = useState<Provider[]>([]);
  const [agents, setAgents] = useState<LocalAgent[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setError('');
    Promise.all([
      api<Provider[]>('/api/providers').catch(() => []),
      api<LocalAgent[]>('/api/local-agents').catch(() => []),
    ]).then(([p, a]) => {
      setProviders(p);
      setAgents(a);
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const activeEngine: Engine = override?.engine ?? bot.engine;

  async function apply(body: Record<string, unknown>) {
    setSaving(true);
    setError('');
    try {
      await api(`/api/conversations/${conversationId}/engine`, { method: 'PATCH', body });
      await onChanged();
      onClose();
    } catch (e: any) {
      setError(e?.message || '切换失败');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label="切换本对话引擎或模型"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="w-full max-w-md overflow-hidden rounded-2xl border border-line bg-panel shadow-lg">
        <div className="flex items-start justify-between gap-2 border-b border-line px-4 py-3">
          <div>
            <div className="text-sm font-semibold">切换本对话引擎 / 模型</div>
            <p className="mt-0.5 text-xs text-muted">仅对当前对话生效，自动携带近期消息、命令与文件变更摘要交接</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <XIcon className="size-4" />
          </button>
        </div>

        <div className="max-h-96 space-y-3 overflow-y-auto p-3 text-xs">
          {override && (
            <div className="flex items-center justify-between rounded-xl bg-accent-soft/60 px-3 py-2 text-accent">
              <span>当前临时覆盖：{formatActiveLabel(bot, override)}</span>
              <button
                type="button"
                disabled={saving}
                onClick={() => apply({ reset: true })}
                className="font-medium hover:underline"
              >
                恢复 Bot 默认
              </button>
            </div>
          )}

          <div>
            <div className="px-2 py-1 text-[11px] font-medium text-muted">本机 Agent 引擎</div>
            <div className="space-y-0.5">
              {agents.map((a) => {
                const isCurrent = activeEngine === a.id;
                const unusable = !a.installed || (a.id === 'acp' && !bot.agentConfig?.acpCommand);
                return (
                  <button
                    key={a.id}
                    type="button"
                    disabled={saving || unusable}
                    onClick={() => apply({
                      engine: a.id,
                      agentModel: a.id === 'deepseek-harness' && bot.engine === a.id
                        ? bot.agentConfig?.model ?? null
                        : a.defaultModel ?? null,
                    })}
                    className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left transition ${
                      isCurrent ? 'bg-accent-soft font-medium text-accent' : 'hover:bg-hover'
                    } disabled:opacity-45`}
                  >
                    <span>{a.name}</span>
                    <span className="text-[11px] text-muted">
                      {a.id === 'acp'
                        ? (bot.agentConfig?.acpCommand || '需在 Bot 设置配置命令')
                        : a.installed
                          ? (a.version ?? '已安装')
                          : '未安装'}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {providers.filter((p) => p.models.length > 0).length > 0 && (
            <div>
              <div className="px-2 py-1 text-[11px] font-medium text-muted">云端 / 自定义模型</div>
              <div className="space-y-1.5">
                {providers
                  .filter((p) => p.models.length > 0)
                  .map((p) => (
                    <div key={p.id}>
                      <div className="px-2 py-0.5 text-[11px] text-muted/80">{p.name}</div>
                      {p.models.map((m) => {
                        const isCurrent = activeEngine === 'model' && (override?.providerId ?? bot.providerId) === p.id && (override?.modelId ?? bot.modelId) === m;
                        return (
                          <button
                            key={`${p.id}:${m}`}
                            type="button"
                            disabled={saving}
                            onClick={() => apply({ engine: 'model', providerId: p.id, modelId: m })}
                            className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left transition ${
                              isCurrent ? 'bg-accent-soft font-medium text-accent' : 'hover:bg-hover'
                            }`}
                          >
                            <span className="truncate font-mono text-xs">{m}</span>
                            {isCurrent && <span className="text-[11px]">当前</span>}
                          </button>
                        );
                      })}
                    </div>
                  ))}
              </div>
            </div>
          )}

          {error && <div className="rounded-xl bg-err/10 px-3 py-2 text-xs text-err">{error}</div>}
        </div>
      </div>
    </div>
  );
}
