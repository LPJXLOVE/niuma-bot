import * as React from 'react';
import * as JsxRuntime from 'react/jsx-runtime';
import { createRoot } from 'react-dom/client';
import { transform } from 'sucrase';
import * as sdk from './sdk';
import css from './style.css';

const post = (m: Record<string, unknown>) => { try { window.parent?.postMessage({ source: 'openbot-canvas', ...m }, '*'); } catch { /* 不在 iframe 里 */ } };

function showError(phase: string, err: unknown) {
  const e = err as Error;
  const message = String(e?.message ?? err);
  const stack = String(e?.stack ?? '').split('\n').slice(0, 6).join('\n');
  post({ type: 'error', phase, message, stack });
  let box = document.getElementById('oc-error');
  if (!box) { box = document.createElement('div'); box.id = 'oc-error'; document.body.appendChild(box); }
  const title = phase === 'compile' ? '代码有语法错误' : '页面运行出错';
  box.innerHTML = '';
  const h = document.createElement('h2'); h.textContent = title;
  const pre = document.createElement('pre'); pre.textContent = message + (phase === 'runtime' && stack ? '\n\n' + stack : '');
  const p = document.createElement('p'); p.style.color = 'var(--muted)'; p.textContent = '在 Niuma Bot 里点「让 Bot 修复」，Bot 会看到这段错误。';
  box.append(h, pre, p);
}

class Boundary extends React.Component<{ children: React.ReactNode }, { err: unknown }> {
  state = { err: null as unknown };
  static getDerivedStateFromError(err: unknown) { return { err }; }
  componentDidCatch(err: unknown) { showError('runtime', err); }
  render() { return this.state.err ? null : this.props.children; }
}

// 开发模式的 JSX：给用户自己写的原生元素标上源码行号，「选择元素」时能告诉 Bot 改哪一行
const jsxDEV = (type: unknown, props: Record<string, unknown>, key: unknown, isStatic: boolean, source?: { lineNumber?: number }) => {
  const p = typeof type === 'string' && source?.lineNumber ? { ...props, 'data-oc-line': source.lineNumber } : props;
  return isStatic ? JsxRuntime.jsxs(type as never, p, key as never) : JsxRuntime.jsx(type as never, p, key as never);
};

const MODULES: Record<string, unknown> = {
  react: React,
  'react/jsx-runtime': JsxRuntime,
  'react/jsx-dev-runtime': { jsxDEV, Fragment: JsxRuntime.Fragment, jsx: JsxRuntime.jsx, jsxs: JsxRuntime.jsxs },
  '@openbot/canvas': sdk,
};

export function compile(source: string): string {
  return transform(source, { transforms: ['typescript', 'jsx', 'imports'], jsxRuntime: 'automatic', production: false, filePath: 'canvas.tsx' }).code;
}

/** 「选择元素」模式：父窗口（Niuma Bot）发指令开启；悬停高亮，点击后把元素信息发回去 */
function setupSelect() {
  let on = false;
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #4f46e5;background:rgba(79,70,229,.12);border-radius:4px;display:none;transition:all .05s';
  const tag = document.createElement('div');
  tag.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;background:#4f46e5;color:#fff;font:11px/1.4 ui-monospace,Menlo,monospace;padding:1px 6px;border-radius:4px;display:none;white-space:nowrap';
  document.body.append(box, tag);
  const label = (el: Element) => {
    const name = el.getAttribute('data-oc');
    if (!name) return null;
    const title = el.getAttribute('data-oc-title');
    return title ? `${name}「${title}」` : name;
  };
  const describe = (el: Element) => {
    const path: string[] = [];
    for (let n: Element | null = el; n && n.id !== 'root'; n = n.parentElement) {
      const l = label(n);
      if (l) path.unshift(l);
    }
    const own = el.closest('[data-oc-line]');
    const component = el.closest('[data-oc]');
    const text = ((el as HTMLElement).innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim();
    const html = el.cloneNode(true) as Element;
    [html, ...html.querySelectorAll('[data-oc],[data-oc-line],[data-oc-title]')].forEach((x) => { x.removeAttribute('data-oc'); x.removeAttribute('data-oc-line'); x.removeAttribute('data-oc-title'); });
    return {
      tag: el.tagName.toLowerCase(),
      path: path.join(' > '),
      component: component ? label(component) : null,
      text: text.slice(0, 200),
      html: html.outerHTML.slice(0, 400),
      line: own ? Number(own.getAttribute('data-oc-line')) : null,
      lineTag: own ? own.tagName.toLowerCase() : null,
    };
  };
  const target = (e: Event) => { const t = e.target as Element | null; return t && t !== document.body && t.id !== 'root' && t.nodeType === 1 ? t : null; };
  const stop = (e: Event) => { if (on) { e.preventDefault(); e.stopPropagation(); } };
  const setOn = (v: boolean) => { on = v; document.documentElement.style.cursor = v ? 'crosshair' : ''; if (!v) { box.style.display = 'none'; tag.style.display = 'none'; } };
  document.addEventListener('mouseover', (e) => {
    if (!on) return;
    const t = target(e);
    if (!t) { box.style.display = 'none'; tag.style.display = 'none'; return; }
    const r = t.getBoundingClientRect();
    Object.assign(box.style, { display: 'block', left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    tag.textContent = label(t) ?? t.tagName.toLowerCase();
    Object.assign(tag.style, { display: 'block', left: `${Math.max(0, r.left)}px`, top: `${Math.max(0, r.top - 20)}px` });
  }, true);
  document.addEventListener('click', (e) => {
    if (!on) return;
    stop(e);
    const t = target(e);
    if (!t) return;
    post({ type: 'select', info: describe(t) });
    setOn(false);
  }, true);
  for (const type of ['mousedown', 'mouseup', 'submit', 'keydown']) document.addEventListener(type, (e) => { if (type === 'keydown' && (e as KeyboardEvent).key === 'Escape' && on) { setOn(false); post({ type: 'select-cancel' }); } else if (type !== 'keydown') stop(e); }, true);
  window.addEventListener('message', (e) => {
    if (e.source !== window.parent || e.data?.source !== 'openbot-canvas-parent') return;
    if (e.data.type === 'select') setOn(!!e.data.on);
  });
}

function run() {
  setupSelect();
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);
  window.addEventListener('error', (e) => showError('runtime', e.error ?? e.message));
  window.addEventListener('unhandledrejection', (e) => showError('runtime', e.reason));
  const raw = document.getElementById('oc-source')?.textContent ?? '""';
  const source: string = JSON.parse(raw);
  let App: React.ComponentType;
  try {
    const code = compile(source);
    const module = { exports: {} as Record<string, unknown> };
    const req = (name: string) => {
      if (name in MODULES) return MODULES[name];
      throw new Error(`不支持导入「${name}」。只能导入 react 和 @openbot/canvas；其他功能请自己用 React 和 SVG 写。`);
    };
    new Function('require', 'module', 'exports', code)(req, module, module.exports);
    App = (module.exports.default ?? module.exports.App) as React.ComponentType;
    if (typeof App !== 'function') throw new Error('代码需要 export default 一个 React 组件，例如：export default function App() { return <Page title="..." /> }');
  } catch (e) {
    showError('compile', e);
    return;
  }
  const rootEl = document.getElementById('root')!;
  createRoot(rootEl).render(<Boundary><App /></Boundary>);
  post({ type: 'ready' });
}
if (typeof document !== 'undefined' && document.getElementById('oc-source')) run();
