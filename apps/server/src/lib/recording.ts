import { RISKY_LABEL } from './policy.js';

/** 云电脑浏览器录下来的一个动作 */
export interface RecordedEvent {
  kind: 'navigate' | 'click' | 'type' | 'select' | 'press' | 'upload';
  url?: string;
  tag?: string;
  type?: string;
  label?: string;
  value?: string | null;
  sensitive?: boolean;
  checked?: boolean;
  key?: string;
  at?: number;
}

const q = (s?: string) => `「${(s || '（无名称的元素）').slice(0, 40)}」`;

function host(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** 把一个动作写成一句话；返回 null 表示忽略 */
function describe(ev: RecordedEvent): string | null {
  switch (ev.kind) {
    case 'navigate':
      return ev.url ? `打开 ${ev.url}` : null;
    case 'click': {
      const what = ev.tag === 'a' ? '链接' : ev.tag === 'button' || ev.type === 'submit' ? '按钮' : '';
      if (ev.type === 'checkbox') return `${ev.checked ? '勾选' : '取消勾选'}${q(ev.label)}`;
      return `点击${what}${q(ev.label)}`;
    }
    case 'type':
      if (ev.sensitive) return `在${q(ev.label)}填写凭据（用 browser_fill_secret 从保险库取，不要写在技能里）`;
      return `在${q(ev.label)}输入「${ev.value ?? ''}」`;
    case 'select':
      return `在${q(ev.label)}选择「${ev.value ?? ''}」`;
    case 'press':
      return `在${q(ev.label)}按回车`;
    case 'upload':
      return `在${q(ev.label)}上传文件（录制时选的是 ${ev.value || '一个文件'}，执行时换成任务里的文件）`;
  }
  return null;
}

export interface SkillDraft {
  name: string;
  description: string;
  content: string;
  steps: number;
}

/**
 * 把录制的动作整理成技能草稿（Markdown）。
 * 点击引起的跳转不单独写成「打开」，避免执行时绕过页面流程。
 */
export function draftFromRecording(events: RecordedEvent[], title?: string): SkillDraft {
  const steps: string[] = [];
  const risky: string[] = [];
  const sites = new Set<string>();
  let lastWasAction = false;
  for (const ev of events) {
    if (ev.kind === 'navigate') {
      if (!ev.url || !/^(https?|file):/.test(ev.url)) continue;
      sites.add(host(ev.url));
      // 紧跟在点击/回车后面的跳转，是那个动作的结果
      if (lastWasAction) {
        steps.push(`   （页面跳到 ${ev.url}）`);
        lastWasAction = false;
        continue;
      }
    }
    const line = describe(ev);
    if (!line) continue;
    steps.push(line);
    lastWasAction = ev.kind === 'click' || ev.kind === 'press';
    if ((ev.kind === 'click' || ev.kind === 'press') && RISKY_LABEL.test(ev.label ?? '')) risky.push(`${q(ev.label)}可能提交、付款或删除内容，执行到这一步前先跟用户确认`);
    if (ev.sensitive) risky.push(`${q(ev.label)}是密码等敏感信息，录制时没有保存内容`);
  }
  let n = 0;
  const numbered = steps.map((s) => (s.startsWith('   ') ? s : `${++n}. ${s}`));
  const siteList = [...sites];
  const name = title?.trim() || (siteList[0] ? `在 ${siteList[0]} 上的操作` : '录制的操作');
  const description = `按录制的 ${n} 个步骤${siteList.length ? `在 ${siteList.join('、')} ` : ''}完成操作`;
  const content = [
    `# ${name}`,
    '',
    '这个技能来自用户在云电脑里的一次操作录制。按下面的步骤执行；页面和录制时不一样时，按意思找到对应的元素，不要硬点坐标。',
    '每一步前先用 browser_snapshot 看清页面，输入框里录制时的内容只是示例，以任务要求为准。',
    '',
    '## 步骤',
    '',
    ...(numbered.length ? numbered : ['（没有录到操作）']),
    ...(risky.length ? ['', '## 需要注意', '', ...[...new Set(risky)].map((r) => `- ${r}`)] : []),
    '',
  ].join('\n');
  return { name, description, content, steps: n };
}
