import { toolTitle } from '../agent/tool-names.js';

export type ViewMediaKind = 'image' | 'video' | 'audio' | 'pdf' | 'markdown' | 'htmlPage' | 'file';

export interface ViewDeliverable {
  id: string;
  name: string;
  kind: ViewMediaKind;
  mediaType?: string | null;
  size?: number | null;
  summary?: string | null;
  sourceType: 'upload' | 'botMedia' | 'artifactPage';
  uploadId?: string;
  botId?: string;
  path?: string;
  pageId?: string;
  version?: number | null;
}

export interface ViewToolStep {
  id: string;
  name: string;
  label: string;
  summary?: string | null;
  failed: boolean;
}

export interface ViewTurn {
  id: string;
  role: string;
  author?: string | null;
  mine: boolean;
  text: string;
  deliverables: ViewDeliverable[];
  toolSteps: ViewToolStep[];
}

const EXT_KIND: Record<string, ViewMediaKind> = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', svg: 'image', avif: 'image', heic: 'image', heif: 'image',
  mp4: 'video', webm: 'video', mov: 'video', m4v: 'video',
  mp3: 'audio', wav: 'audio', m4a: 'audio', ogg: 'audio', flac: 'audio', aac: 'audio', opus: 'audio', weba: 'audio',
  pdf: 'pdf', md: 'markdown', markdown: 'markdown',
};

function classifyMedia(name: string, mediaType?: string | null): ViewMediaKind {
  if (mediaType && mediaType.includes('/')) {
    const [major, sub = ''] = mediaType.toLowerCase().split('/', 2);
    if (major === 'image' || major === 'video' || major === 'audio') return major;
    if (sub.startsWith('pdf')) return 'pdf';
    if (major === 'text' && (sub.startsWith('markdown') || sub.startsWith('x-markdown'))) return 'markdown';
  }
  const clean = name.split(/[?#]/)[0];
  const ext = clean.split('.').pop()?.toLowerCase() ?? '';
  return EXT_KIND[ext] ?? 'file';
}

function basename(p: string): string {
  const clean = p.split(/[?#]/)[0];
  const raw = clean.split('/').pop() || clean;
  try { return decodeURIComponent(raw); } catch { return raw; }
}

export function approvalSummary(toolName: string, rawInput: unknown): string | null {
  if (!rawInput || typeof rawInput !== 'object') return null;
  const i = rawInput as Record<string, any>;
  switch (toolName) {
    case 'bash':
    case 'cloud_bash':
    case 'Bash':
    case 'run_command':
      return typeof i.command === 'string' ? i.command : typeof i.CommandLine === 'string' ? i.CommandLine : null;
    case 'browser_navigate':
    case 'WebFetch':
    case 'web_fetch':
      return typeof i.url === 'string' ? i.url : null;
    case 'write_file':
    case 'Write':
    case 'edit_file':
    case 'Edit':
    case 'read_file':
    case 'Read':
      return typeof i.path === 'string' ? i.path : typeof i.file_path === 'string' ? i.file_path : null;
    case 'send_email': {
      const parts = [
        typeof i.to === 'string' && i.to ? `收件人：${i.to}` : null,
        typeof i.subject === 'string' && i.subject ? `主题：${i.subject}` : null,
      ].filter(Boolean);
      return parts.length ? parts.join('\n') : null;
    }
    case 'request_task_permissions': {
      const lines: string[] = [];
      if (typeof i.purpose === 'string' && i.purpose) lines.push(i.purpose);
      if (Array.isArray(i.permissions)) {
        for (const p of i.permissions) {
          const line = [p?.kind, p?.where, p?.detail].filter((x) => typeof x === 'string' && x).join(' · ');
          if (line) lines.push(`• ${line}`);
        }
      }
      return lines.length ? lines.join('\n') : null;
    }
    case 'propose_changes': {
      const items = Array.isArray(i.items) ? i.items : [];
      const lines = [typeof i.title === 'string' ? `${i.title}（${items.length} 条）` : `${items.length} 条改动`];
      for (const it of items.slice(0, 5)) lines.push(`• ${it?.target ?? ''}${it?.field ? ` · ${it.field}` : ''}：${it?.before || '（空）'} → ${it?.after ?? ''}`);
      if (items.length > 5) lines.push(`…还有 ${items.length - 5} 条`);
      return lines.join('\n');
    }
    default:
      if (typeof i.description === 'string' && i.description) return i.description;
      if (typeof i.path === 'string' && i.path) return i.path;
      if (typeof i.url === 'string' && i.url) return i.url;
      return null;
  }
}

export function enrichApproval<T extends { toolName: string; input: unknown }>(approval: T): T & { toolLabel: string; summary: string | null } {
  return {
    ...approval,
    toolLabel: toolTitle(approval.toolName),
    summary: approvalSummary(approval.toolName, approval.input),
  };
}

function unwrapOutput(raw: any): { value: unknown; isError: boolean } {
  if (raw && typeof raw === 'object' && 'type' in raw) {
    const isError = raw.type === 'error-text' || raw.type === 'error-json';
    if (raw.type === 'content' && Array.isArray(raw.value)) {
      const text = raw.value.filter((p: any) => p?.type === 'text').map((p: any) => p.text ?? '').join('\n');
      return { value: text, isError };
    }
    return { value: raw.value, isError };
  }
  return { value: raw, isError: false };
}

function parseStructured(value: unknown): Record<string, any> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, any>;
  if (typeof value === 'string') {
    const cleaned = value.replace(/^(?:Created At:[^\n]*\nCompleted At:[^\n]*\n)+/, '').trim();
    if (cleaned.startsWith('{')) {
      try {
        const parsed = JSON.parse(cleaned);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function isFailure(parsed: Record<string, any> | null, isError: boolean): boolean {
  if (isError) return true;
  if (!parsed) return false;
  if (parsed.denied === true || parsed.timedOut === true) return true;
  if (typeof parsed.exitCode === 'number' && parsed.exitCode !== 0) return true;
  if (typeof parsed.error === 'string' && parsed.error) return true;
  return false;
}

function messageParts(msg: { content: any }): any[] {
  const payload = msg.content && typeof msg.content === 'object' && 'content' in msg.content ? msg.content.content : msg.content;
  if (typeof payload === 'string') return [{ type: 'text', text: payload }];
  return Array.isArray(payload) ? payload : [];
}

function messageText(msg: { content: any }): string {
  return messageParts(msg)
    .filter((p) => p?.type === 'text' && typeof p.text === 'string' && p.text.trim())
    .map((p) => p.text)
    .join('\n\n');
}

function extractUserAttachments(msg: { content: any }): ViewDeliverable[] {
  const out: ViewDeliverable[] = [];
  for (const p of messageParts(msg)) {
    const ref: unknown = p?.type === 'image' ? p.image : p?.type === 'file' ? p.data : null;
    if (typeof ref !== 'string') continue;
    const m = /^openbot-upload:\/\/([^/]+)\/(.+)$/.exec(ref);
    if (!m) continue;
    const id = m[1];
    let name = m[2];
    try { name = decodeURIComponent(name); } catch { /* keep raw */ }
    const mediaType = typeof p.mediaType === 'string' ? p.mediaType : null;
    out.push({
      id: `upload:${id}:${name}`,
      name,
      kind: classifyMedia(name, mediaType),
      mediaType,
      sourceType: 'upload',
      uploadId: id,
    });
  }
  return out;
}

const MEDIA_EXT = 'png|jpe?g|gif|webp|svg|avif|mp4|webm|mov|m4v|mp3|wav|m4a|ogg|flac|aac|opus|weba|pdf|zip';
const PLACEHOLDER_RE = /YYYY|MM-DD|\bDD\b|<[^>]*>|\{[^}]*\}|\$\{?\w+|\*|\bxxx+\b|\.\.\./i;
const MD_LINK_RE = /!?\[[^\]]*\]\(([^)\s]+)\)/g;
const INLINE_MEDIA_RE = new RegExp(
  `(?:\`([^\`\\n]+?\\.(?:${MEDIA_EXT}|md|markdown))\`)|((?:~|\\.{0,2})?/[^\\s\`'"()<>（）【】，。；、]+?\\.(?:${MEDIA_EXT}))(?=[\\s\`'"()<>（）【】，。；、:：]|$)`,
  'gi',
);

function findReferencedPaths(text: string): string[] {
  const out = new Set<string>();
  const accept = (raw: string) => {
    const p = raw.trim();
    if (!p || /^(?:https?:|mailto:|data:|#)/i.test(p) || PLACEHOLDER_RE.test(p)) return;
    out.add(p);
  };
  for (const m of text.matchAll(MD_LINK_RE)) {
    let raw = m[1] ?? '';
    if (raw.startsWith('<') && raw.endsWith('>') && raw.length > 2) raw = raw.slice(1, -1);
    if (classifyMedia(raw) !== 'file' || /\.zip$/i.test(raw)) accept(raw);
  }
  for (const m of text.matchAll(INLINE_MEDIA_RE)) {
    const candidate = m[1] ?? m[2];
    if (candidate) accept(candidate);
  }
  return [...out];
}

export function buildDisplayTurns(
  messages: { id: string; runId: string | null; role: string; authorBotId?: string | null; content: any }[],
  defaultBotId: string | null,
  memberNames: Record<string, string>,
): ViewTurn[] {
  const toolResults = new Map<string, { value: unknown; isError: boolean }>();
  const visible: typeof messages = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      for (const p of messageParts(m)) {
        if (p?.type === 'tool-result' && typeof p.toolCallId === 'string') {
          toolResults.set(`${m.runId ?? ''}:${p.toolCallId}`, unwrapOutput(p.output));
        }
      }
    } else {
      visible.push(m);
    }
  }

  const turns: ViewTurn[] = [];
  let assistantGroup: typeof messages = [];

  const flushAssistant = () => {
    if (!assistantGroup.length) return;
    const group = assistantGroup;
    assistantGroup = [];
    const first = group[0];
    const ownerBotId = first.authorBotId ?? defaultBotId;
    const author = first.authorBotId ? (memberNames[first.authorBotId] ?? null) : null;
    const combinedText = group.map(messageText).filter(Boolean).join('\n\n');

    const deliverables: ViewDeliverable[] = [];
    const toolSteps: ViewToolStep[] = [];
    const seenIds = new Set<string>();
    const deliveredNames = new Set<string>();

    const pushDeliverable = (item: ViewDeliverable) => {
      if (seenIds.has(item.id)) return;
      seenIds.add(item.id);
      deliverables.push(item);
      deliveredNames.add(item.name.toLowerCase());
    };

    for (const msg of group) {
      const fallbackBot = msg.authorBotId ?? ownerBotId;
      for (const p of messageParts(msg)) {
        if (p?.type !== 'tool-call' || typeof p.toolCallId !== 'string' || typeof p.toolName !== 'string') continue;
        const res = toolResults.get(`${msg.runId ?? ''}:${p.toolCallId}`);
        const parsed = res ? parseStructured(res.value) : null;
        const failed = res ? isFailure(parsed, res.isError) : false;

        toolSteps.push({
          id: `${msg.id}:${p.toolCallId}`,
          name: p.toolName,
          label: toolTitle(p.toolName),
          summary: approvalSummary(p.toolName, p.input),
          failed,
        });

        if (!res) continue;
        if (p.toolName === 'deliver_files' || p.toolName === 'cloud_task') {
          if (Array.isArray(parsed?.files)) {
            for (const f of parsed.files) {
              const filePath = typeof f?.path === 'string' ? f.path : '';
              const bid = typeof f?.botId === 'string' ? f.botId : fallbackBot;
              if (!filePath || !bid) continue;
              const name = typeof f?.title === 'string' && f.title ? f.title : basename(filePath);
              pushDeliverable({
                id: `media:${bid}:${filePath}`,
                name,
                kind: classifyMedia(filePath),
                size: typeof f?.size === 'number' ? f.size : null,
                summary: typeof f?.meta?.summary === 'string' ? f.meta.summary : null,
                sourceType: 'botMedia',
                botId: bid,
                path: filePath,
              });
            }
          }
          continue;
        }
        if (failed) continue;
        if (p.toolName === 'generate_image' || /screenshot/i.test(p.toolName)) {
          if (typeof parsed?.path === 'string' && parsed.path && fallbackBot) {
            pushDeliverable({
              id: `media:${fallbackBot}:${parsed.path}`,
              name: basename(parsed.path),
              kind: classifyMedia(parsed.path),
              size: typeof parsed.size === 'number' ? parsed.size : null,
              sourceType: 'botMedia',
              botId: fallbackBot,
              path: parsed.path,
            });
          }
        } else if (p.toolName === 'publish_page' || p.toolName === 'canvas_write' || p.toolName === 'canvas_edit') {
          if (typeof parsed?.pageId === 'string' && parsed.pageId) {
            const title = typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : '网页成果';
            pushDeliverable({
              id: `page:${parsed.pageId}`,
              name: title,
              kind: 'htmlPage',
              mediaType: 'text/html',
              sourceType: 'artifactPage',
              pageId: parsed.pageId,
              version: typeof parsed.version === 'number' ? parsed.version : null,
            });
          }
        }
      }
    }

    if (ownerBotId && combinedText) {
      for (const filePath of findReferencedPaths(combinedText)) {
        const base = basename(filePath).toLowerCase();
        if (deliveredNames.has(base)) continue;
        pushDeliverable({
          id: `media:${ownerBotId}:${filePath}`,
          name: basename(filePath),
          kind: classifyMedia(filePath),
          sourceType: 'botMedia',
          botId: ownerBotId,
          path: filePath,
        });
      }
    }

    if (combinedText || deliverables.length || toolSteps.length) {
      turns.push({
        id: group[group.length - 1].id,
        role: 'assistant',
        author,
        mine: false,
        text: combinedText,
        deliverables,
        toolSteps,
      });
    }
  };

  for (const m of visible) {
    if (m.role === 'assistant') {
      const prev = assistantGroup[assistantGroup.length - 1];
      if (prev && (prev.authorBotId !== m.authorBotId || (prev.runId && m.runId && prev.runId !== m.runId))) {
        flushAssistant();
      }
      assistantGroup.push(m);
    } else {
      flushAssistant();
      const text = messageText(m);
      const deliverables = extractUserAttachments(m);
      if (text || deliverables.length) {
        turns.push({
          id: m.id,
          role: m.role,
          author: m.role === 'user' ? '你' : null,
          mine: m.role === 'user',
          text,
          deliverables,
          toolSteps: [],
        });
      }
    }
  }
  flushAssistant();
  return turns;
}
