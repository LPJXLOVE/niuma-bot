'use client';
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { kindOf, uploadFiles, type Attachment, type DiscoveredSkill, type Skill } from '@/lib/api';
import { readDraft, writeDraft } from '@/lib/drafts';
import { useI18n, useMessages } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
import { Avatar } from './avatar';
import { FolderIcon, PlayIcon, PlusIcon, SendIcon, StopIcon, XIcon } from './icons';
import { formatPickedElementPrompt, type PickedElement } from './live-view';
import { FileChip } from './media';

export interface Mentionable { id: string; name: string; avatar: string; description?: string }

interface PendingFile { key: string; file: File; preview?: string; status: 'uploading' | 'done' | 'error'; att?: Attachment; error?: string }

export function Composer({ name, draftKey, disabled, running, onSend, onStop, skills, discoveredSkills = [], addFilesRef, fillRef, banner, mentions = [], mentionLabel, queueWhileRunning = false, isDraftBusy, runningHint, queueLabel, sending = false, stopping = false, onSwitchEngine, activeEngineLabel, pickedElements = [], onRemovePickedElement, onClearPickedElements }: {
  name: string;
  /** 草稿持久化键：按会话隔离保存未发送的输入内容 */
  draftKey?: string;
  disabled: boolean; running: boolean; mentions?: Mentionable[]; mentionLabel?: string;
  /** 群聊：Bot 发言期间也能发消息（排队或打断） */
  queueWhileRunning?: boolean;
  /** 可选：判断当前草稿的目标 Bot 是否正在忙（群聊多 Bot 并行时，目标空闲直接显示「发送」而非「打断 / 排队」） */
  isDraftBusy?: (text: string) => boolean;
  onSend: (t: string, atts: Attachment[], previews: Record<string, string>, opts?: { interrupt?: boolean }) => void;
  onStop: () => void; skills: Skill[]; discoveredSkills?: DiscoveredSkill[]; addFilesRef: React.RefObject<((files: File[]) => void) | null>;
  /** 从外面填入文字：编辑消息（替换）、引用（加在前面）、追加（如点击成员 @点名） */
  fillRef?: React.RefObject<((text: string, mode: 'replace' | 'quote' | 'append', opts?: { persist?: boolean }) => void) | null>;
  /** 输入框上方的提示条（比如「正在编辑消息」），带取消 */
  banner?: { text: string; onCancel: () => void } | null;
  /** Bot 工作时，输入框上方的说明；「排队」按钮的文字 */
  runningHint?: string; queueLabel?: string;
  /** 正在发送：可以继续打字，但先不能再发 */
  sending?: boolean;
  /** 已经点了停止，在等它停下 */
  stopping?: boolean;
  /** 在「+」菜单中提供本对话切换引擎/模型入口 */
  onSwitchEngine?: () => void;
  activeEngineLabel?: string;
  /** 从云电脑画面点选引用的页面元素（以 Chip 形式挂在输入框上方，发送时自动拼装上下文） */
  pickedElements?: PickedElement[];
  onRemovePickedElement?: (id: string) => void;
  onClearPickedElements?: () => void;
}) {
  const { t } = useI18n();
  const tc = useMessages(chatMessages);
  const resolvedMentionLabel = mentionLabel ?? tc('composer.defaultMentionLabel');
  const resolvedQueueLabel = queueLabel ?? tc('composer.defaultQueueLabel');
  const [text, setText] = useState('');
  const textRef = useRef('');
  const updateText = (next: string | ((prev: string) => string), persist = !banner) => {
    const value = typeof next === 'function' ? next(textRef.current) : next;
    textRef.current = value;
    setText(value);
    if (persist) writeDraft(draftKey, value);
  };
  useEffect(() => {
    const loaded = readDraft(draftKey);
    textRef.current = loaded;
    setText(loaded);
  }, [draftKey]);
  const [menu, setMenu] = useState(false);
  const [files, setFiles] = useState<PendingFile[]>([]);
  // 断网时不让发（发了也会失败），恢复后自动可以发
  const [online, setOnline] = useState(true);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => { window.removeEventListener('online', update); window.removeEventListener('offline', update); };
  }, []);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const slashQuery = text.startsWith('/') && !text.includes(' ') ? text.slice(1).toLowerCase() : null;
  type SlashOption = { id: string; name: string; description: string; scope?: 'workspace' | 'global' };
  const slash: SlashOption[] = slashQuery === null
    ? []
    : (() => {
        const matches = (s: { name: string; description: string }) =>
          !slashQuery || s.name.toLowerCase().includes(slashQuery) || s.description.toLowerCase().includes(slashQuery);
        const managed: SlashOption[] = skills
          .filter(matches)
          .map((s) => ({ id: s.id, name: s.name, description: s.description }));
        const ext: SlashOption[] = discoveredSkills
          .filter((d) => d.activeForEngine && !d.shadowedByBot && matches(d))
          .map((d) => ({ id: `disc:${d.id}`, name: d.name, description: d.description, scope: d.scope }));
        const limit = slashQuery ? 25 : 12;
        return [...managed, ...ext].slice(0, limit);
      })();
  const menuSkills: SlashOption[] = skills.map((s) => ({ id: s.id, name: s.name, description: s.description }));
  // 群聊：输入 @ 时提示成员（支持带空格的 Bot 名称，已完整命中 "@名称 " 后自动收起）
  const at = mentions.length ? /(?:^|\s)@([^\n@]{0,30})$/.exec(text) : null;
  const atQuery = at && !mentions.some((m) => at[1].startsWith(`${m.name} `)) ? at[1] : null;
  const atList = atQuery !== null ? mentions.filter((m) => m.name.toLowerCase().includes(atQuery.toLowerCase())) : [];
  const pickMention = (m: Mentionable) => {
    if (atQuery === null) return;
    updateText(`${text.slice(0, text.length - atQuery.length - 1)}@${m.name} `);
    ref.current?.focus();
  };

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  // 选中文件后立即上传
  const addFiles = (list: File[]) => {
    const items: PendingFile[] = list.slice(0, 10).map((file) => ({
      key: `${file.name}-${file.size}-${Math.random()}`,
      file,
      preview: file.type.startsWith('image/') || file.type.startsWith('video/') ? URL.createObjectURL(file) : undefined,
      status: 'uploading',
    }));
    setFiles((f) => [...f, ...items].slice(0, 10));
    for (const it of items) {
      uploadFiles([it.file])
        .then(([att]) => setFiles((f) => f.map((x) => (x.key === it.key ? { ...x, status: 'done', att } : x))))
        .catch((e) => setFiles((f) => f.map((x) => (x.key === it.key ? { ...x, status: 'error', error: e.message } : x))));
    }
  };
  addFilesRef.current = addFiles;
  if (fillRef) {
    fillRef.current = (t, mode, opts) => {
      const quoted = t.trim().split('\n').slice(0, 12).map((l) => `> ${l}`).join('\n');
      const shouldPersist = opts?.persist ?? !banner;
      updateText((prev) => {
        if (mode === 'replace') return t;
        if (mode === 'append') return prev && !prev.endsWith(' ') && !prev.endsWith('\n') ? `${prev} ${t}` : `${prev}${t}`;
        return `${quoted}\n\n${prev}`;
      }, shouldPersist);
      requestAnimationFrame(() => {
        const el = ref.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      });
    };
  }

  const uploading = files.some((f) => f.status === 'uploading');
  const ready = files.filter((f) => f.status === 'done' && f.att);
  const canSend = !disabled && !sending && online && (!running || queueWhileRunning) && !uploading && (!!text.trim() || ready.length > 0 || pickedElements.length > 0);

  const submit = (interrupt = false) => {
    if (!canSend) return;
    const previews = Object.fromEntries(ready.filter((f) => f.preview).map((f) => [f.att!.id, f.preview!]));
    const prefix = pickedElements.length > 0 ? `${pickedElements.map(formatPickedElementPrompt).join('\n')}\n` : '';
    const finalText = prefix ? (text.trim() ? `${prefix}\n${text.trim()}` : prefix.trim()) : text.trim();
    onSend(finalText, ready.map((f) => f.att!), previews, { interrupt });
    if (banner) {
      updateText(readDraft(draftKey), false);
    } else {
      updateText('', true);
    }
    setFiles([]);
    onClearPickedElements?.();
  };

  return (
    <div className="chat-composer shrink-0 px-2.5 pb-4 md:px-4">
      <div className="relative mx-auto max-w-3xl">
        {atList.length > 0 && (
          <div className="absolute bottom-full z-20 mb-2 w-full max-w-xs overflow-hidden rounded-2xl border border-line bg-panel p-1.5 shadow-soft">
            <div className="px-3 py-1 text-xs text-muted">{resolvedMentionLabel}</div>
            {atList.map((m) => (
              <button key={m.id} className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left hover:bg-hover" onClick={() => pickMention(m)}>
                <Avatar id={m.id} emoji={m.avatar} size={22} />
                <span className="min-w-0"><span className="block truncate">{m.name}</span>{m.description && <span className="block truncate text-xs text-muted">{m.description}</span>}</span>
              </button>
            ))}
          </div>
        )}
        {(menu || slash.length > 0) && (
          <>
            {menu && <div className="fixed inset-0 z-10" onClick={() => setMenu(false)} />}
            <div className="absolute bottom-full z-20 mb-2 max-h-[calc(var(--app-visible-height,100dvh)*0.45)] w-full max-w-sm overflow-y-auto rounded-2xl border border-line bg-panel p-1.5 shadow-soft">
              {menu && (
                <>
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left hover:bg-hover"
                    onClick={() => {
                      flushSync(() => setMenu(false));
                      fileInput.current?.click();
                    }}
                  >
                    <FolderIcon className="size-4" /> {tc('composer.uploadMediaOrFile')}
                  </button>
                  {onSwitchEngine && (
                    <button
                      type="button"
                      className="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left hover:bg-hover"
                      onClick={() => {
                        setMenu(false);
                        onSwitchEngine();
                      }}
                    >
                      <span className="flex items-center gap-2">{tc('composer.switchEngine')}</span>
                      {activeEngineLabel && <span className="max-w-[120px] truncate text-xs text-muted">{activeEngineLabel}</span>}
                    </button>
                  )}
                </>
              )}
              {(menu ? menuSkills : slash).length > 0 && <div className="px-3 pt-2 pb-1 text-xs text-muted">{tc('composer.skills')}</div>}
              {(menu ? menuSkills : slash).map((s) => (
                <button key={s.id} className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left hover:bg-hover" onClick={() => { updateText(`/${s.name} `); setMenu(false); ref.current?.focus(); }}>
                  <span className="shrink-0 font-mono">/{s.name}</span>
                  {s.description && <span className="min-w-0 flex-1 truncate text-sm text-muted">{s.description}</span>}
                  {s.scope && (
                    <span className="shrink-0 rounded-full bg-active px-1.5 py-0.5 text-[10px] text-muted">
                      {s.scope === 'workspace' ? tc('composer.skillWorkspace') : tc('composer.skillLocal')}
                    </span>
                  )}
                </button>
              ))}
            </div>
          </>
        )}
        <input ref={fileInput} type="file" multiple tabIndex={-1} className="sr-only" onChange={(e) => { if (e.target.files?.length) addFiles([...e.target.files]); e.target.value = ''; }} />
        {!online ? (
          <div className="mb-1.5 px-3 text-xs text-warn">{tc('composer.offline')}</div>
        ) : running && queueWhileRunning && text.trim() ? (
          <div className="mb-1.5 px-3 text-xs text-muted">{runningHint ?? tc('composer.defaultRunningHint')}</div>
        ) : null}
        <div className="rounded-[26px] border border-line bg-panel p-1.5 shadow-soft transition focus-within:border-accent/50">
          {banner && (
            <div className="mx-1.5 mt-0.5 mb-1 flex items-center gap-2 rounded-2xl bg-accent-soft px-3 py-1.5 text-xs text-accent">
              <span className="min-w-0 flex-1 truncate">{banner.text}</span>
              <button type="button" className="shrink-0 rounded-full p-0.5 hover:bg-panel" onClick={() => { banner.onCancel(); updateText(readDraft(draftKey), false); }} aria-label={t('cancel')} title={tc('composer.cancelEsc')}><XIcon className="size-3.5" /></button>
            </div>
          )}
          {pickedElements.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 px-2 pt-1.5 pb-1">
              {pickedElements.map((el) => {
                const label = el.text || el.ariaLabel || el.placeholder || '';
                const tip = [el.selector, el.pageTitle, el.url].filter(Boolean).join('\n');
                return (
                  <span
                    key={el.id}
                    title={tip || undefined}
                    className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-accent/25 bg-accent-soft/45 py-0.5 pr-1 pl-2 text-xs text-fg transition hover:border-accent/45"
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className="size-3.5 shrink-0 text-accent">
                      <circle cx="12" cy="12" r="7" />
                      <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
                      <path d="M12 2v3M12 19v3M2 12h3M19 12h3" />
                    </svg>
                    <span className="shrink-0 font-mono text-[11px] font-medium text-accent">
                      {el.found ? `<${el.tag || 'el'}>` : `${el.x},${el.y}`}
                    </span>
                    {label && <span className="max-w-[160px] truncate font-medium">{label}</span>}
                    {el.ref && <span className="shrink-0 font-mono text-[10px] text-muted">#{el.ref}</span>}
                    {onRemovePickedElement && (
                      <button
                        type="button"
                        onClick={() => onRemovePickedElement(el.id)}
                        aria-label={t('remove')}
                        className="ml-0.5 flex size-4 shrink-0 items-center justify-center rounded-full text-muted transition hover:bg-panel hover:text-fg"
                      >
                        <XIcon className="size-2.5" />
                      </button>
                    )}
                  </span>
                );
              })}
            </div>
          )}
          {files.length > 0 && (
            <div className="flex gap-2 overflow-x-auto px-1.5 pt-1.5 pb-1">
              {files.map((f) => (
                <div key={f.key} className="relative shrink-0">
                  {f.preview && kindOf(f.file.type) === 'image' ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={f.preview} alt="" className="size-16 rounded-xl border border-line object-cover" />
                  ) : f.preview && kindOf(f.file.type) === 'video' ? (
                    <div className="relative size-16 overflow-hidden rounded-xl border border-line bg-black">
                      <video src={f.preview} preload="metadata" className="size-full object-cover" muted playsInline />
                      <span className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/25 text-white">
                        <PlayIcon className="ml-0.5 size-4 drop-shadow" />
                      </span>
                    </div>
                  ) : (
                    <FileChip name={f.file.name} note={f.status === 'error' ? f.error : undefined} size={f.file.size} />
                  )}
                  {f.status === 'uploading' && <div className="absolute inset-0 flex items-center justify-center rounded-xl bg-panel/60"><span className="size-4 animate-spin rounded-full border-2 border-muted/40 border-t-accent" /></div>}
                  {f.status === 'error' && <div className="absolute inset-0 flex items-center justify-center rounded-xl bg-err/20 text-xs font-medium text-err" title={f.error}>{tc('composer.uploadError')}</div>}
                  <button type="button" className="absolute -top-1.5 -right-1.5 flex size-5 items-center justify-center rounded-full bg-fg text-bg shadow" onClick={() => { if (f.preview) URL.revokeObjectURL(f.preview); setFiles((x) => x.filter((y) => y.key !== f.key)); }} aria-label={t('remove')}><XIcon className="size-3" /></button>
                </div>
              ))}
            </div>
          )}
          <div className="flex items-end gap-1.5">
            <button className="icon-btn size-9 max-md:size-11" title={tc('composer.addAttachmentOrSkill')} aria-label={tc('composer.addAttachmentOrSkill')} aria-expanded={menu} disabled={disabled} onClick={() => setMenu(!menu)}><PlusIcon /></button>
            <textarea
              ref={ref}
              className="max-h-[200px] min-h-9 min-w-0 flex-1 resize-none bg-transparent py-2 leading-5 outline-none placeholder:text-muted"
              rows={1}
              placeholder={disabled ? '' : tc('composer.placeholder', { name })}
              aria-label={tc('composer.messageAria')}
              value={text}
              disabled={disabled}
              onChange={(e) => updateText(e.target.value)}
              onPaste={(e) => {
                const pasted = [...e.clipboardData.files];
                if (pasted.length) { e.preventDefault(); addFiles(pasted); }
              }}
              onKeyDown={(e) => {
                if (atList.length && (e.key === 'Enter' || e.key === 'Tab') && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  pickMention(atList[0]);
                  return;
                }
                if (e.key === 'Escape' && banner) {
                  e.preventDefault();
                  banner.onCancel();
                  updateText(readDraft(draftKey), false);
                  return;
                }
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !window.matchMedia('(pointer: coarse)').matches) {
                  e.preventDefault();
                  submit(false);
                }
              }}
            />
            {running && queueWhileRunning && text.trim() && (isDraftBusy ? isDraftBusy(text) : true) ? (
              <>
                <button className="shrink-0 cursor-pointer rounded-full border border-line px-3 py-1.5 text-sm transition hover:bg-hover disabled:cursor-default disabled:opacity-50 max-md:min-h-11" disabled={!canSend} onClick={() => submit(true)} title={tc('composer.interruptTitle')}>{tc('composer.interrupt')}</button>
                <button className="flex h-9 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-full bg-accent px-3 text-sm text-white transition hover:brightness-95 disabled:cursor-default disabled:bg-active disabled:text-muted max-md:h-11" disabled={!canSend} onClick={() => submit(false)} title={tc('composer.queueTitle')}>{resolvedQueueLabel} <SendIcon className="size-4" /></button>
              </>
            ) : running && !(queueWhileRunning && text.trim()) ? (
              <button className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-fg text-bg transition hover:opacity-80 disabled:cursor-default disabled:opacity-60 max-md:size-11" onClick={onStop} disabled={stopping} title={stopping ? tc('composer.stopping') : t('stop')} aria-label={stopping ? tc('composer.stoppingAria') : t('stop')}>
                {stopping ? <span className="size-4 animate-spin rounded-full border-2 border-bg/40 border-t-bg" /> : <StopIcon />}
              </button>
            ) : (
              <button className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-accent text-white transition hover:brightness-95 disabled:cursor-default disabled:bg-active disabled:text-muted max-md:size-11" onClick={() => submit()} disabled={!canSend} aria-label={t('send')} title={uploading ? tc('composer.uploadingTitle') : t('send')}><SendIcon /></button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

