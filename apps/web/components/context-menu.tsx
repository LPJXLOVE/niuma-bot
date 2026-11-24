'use client';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

export type MenuItem = { label: string; icon?: ReactNode; onClick: () => void; danger?: boolean; hint?: string; disabled?: boolean } | 'sep';
export interface MenuState { x: number; y: number; items: MenuItem[] }

/**
 * 右键菜单：在鼠标位置（或按钮下方）弹出，自动留在屏幕内。
 * 点外面、按 Esc、滚动、换页面都会关掉；上下键可以选，回车执行。
 */
export function ContextMenu({ menu, onClose }: { menu: MenuState | null; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [focus, setFocus] = useState(-1);

  useLayoutEffect(() => {
    if (!menu || !ref.current) return setPos(null);
    const r = ref.current.getBoundingClientRect();
    const pad = 8;
    setPos({
      left: Math.max(pad, Math.min(menu.x, window.innerWidth - r.width - pad)),
      top: menu.y + r.height + pad > window.innerHeight ? Math.max(pad, menu.y - r.height) : menu.y,
    });
    setFocus(-1);
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const actionable = menu.items.map((it, i) => (it !== 'sep' && !it.disabled ? i : -1)).filter((i) => i >= 0);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') return onClose();
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setFocus((f) => {
          const k = actionable.indexOf(f);
          const next = e.key === 'ArrowDown' ? (k + 1) % actionable.length : (k <= 0 ? actionable.length : k) - 1;
          return actionable[next];
        });
      }
      if (e.key === 'Enter') {
        const it = menu.items[focus];
        if (it && it !== 'sep' && !it.disabled) {
          e.preventDefault();
          onClose();
          it.onClick();
        }
      }
    };
    const onDown = (e: MouseEvent | TouchEvent) => ref.current && !ref.current.contains(e.target as Node) && onClose();
    const onScroll = (e: Event) => {
      if (!(e.target instanceof Node) || !ref.current?.contains(e.target)) onClose();
    };
    const close = () => onClose();
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onDown);
    window.addEventListener('touchstart', onDown);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('touchstart', onDown);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
    };
  }, [menu, onClose, focus]);

  if (!menu) return null;
  return (
    <div
      ref={ref}
      role="menu"
      className="fixed z-50 max-h-[calc(100dvh-1rem)] min-w-52 overflow-y-auto overscroll-contain rounded-xl border border-line bg-panel p-1 shadow-soft"
      style={{ left: pos?.left ?? menu.x, top: pos?.top ?? menu.y, visibility: pos ? 'visible' : 'hidden' }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {menu.items.map((it, i) =>
        it === 'sep' ? (
          <div key={i} className="my-1 border-t border-line" />
        ) : (
          <button
            key={i}
            role="menuitem"
            disabled={it.disabled}
            onMouseEnter={() => setFocus(i)}
            onClick={() => {
              onClose();
              it.onClick();
            }}
            className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm transition disabled:opacity-40 ${focus === i ? (it.danger ? 'bg-err/10' : 'bg-hover') : ''} ${it.danger ? 'text-err' : ''}`}
          >
            <span className={`flex size-4 shrink-0 items-center justify-center ${it.danger ? '' : 'text-muted'}`}>{it.icon}</span>
            <span className="flex-1">{it.label}</span>
            {it.hint && <span className="text-[11px] text-muted">{it.hint}</span>}
          </button>
        ),
      )}
    </div>
  );
}

/** 手机上长按（500ms）当作右键 */
export function useLongPress(onLong: (x: number, y: number) => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fired = useRef(false);
  return {
    onTouchStart: (e: React.TouchEvent) => {
      fired.current = false;
      const t = e.touches[0];
      timer.current = setTimeout(() => {
        fired.current = true;
        onLong(t.clientX, t.clientY);
      }, 500);
    },
    onTouchMove: () => timer.current && clearTimeout(timer.current),
    onTouchEnd: (e: React.TouchEvent) => {
      if (timer.current) clearTimeout(timer.current);
      // 长按弹出了菜单：不再当作点击
      if (fired.current) e.preventDefault();
    },
  };
}
