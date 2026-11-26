'use client';

/** 轻量纯 CSS Tooltip：悬停或键盘聚焦（focus-visible）时浮现，避免鼠标点击后残留 focus 导致提示常驻 */
export function Tooltip({ label, children, align = 'center', open = false }: { label: string; children: React.ReactNode; align?: 'left' | 'center' | 'right'; open?: boolean }) {
  const pos = align === 'left' ? 'left-0' : align === 'right' ? 'right-0' : 'left-1/2 -translate-x-1/2';
  return (
    <span className="group/tip relative inline-flex">
      {children}
      <span
        role="tooltip"
        className={`pointer-events-none absolute bottom-full ${pos} z-30 mb-1.5 whitespace-nowrap rounded-lg border border-line bg-panel px-2 py-0.5 text-[11px] font-medium leading-tight text-fg shadow-[var(--shadow)] transition-opacity duration-150 ${
          open ? 'opacity-100 delay-0' : 'opacity-0 delay-100 group-hover/tip:opacity-100 group-has-[:focus-visible]/tip:opacity-100'
        }`}
      >
        {label}
      </span>
    </span>
  );
}
