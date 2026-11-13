'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

const items = [
  { href: '/', label: '对话', icon: '💬' },
  { href: '/bots', label: 'Bots', icon: '🤖' },
  { href: '/models', label: '模型', icon: '🧠' },
  { href: '/files', label: '文件', icon: '📁' },
];

export function Nav() {
  const path = usePathname();
  return (
    <nav className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-panel px-3 py-2 md:w-20 md:flex-col md:border-b-0 md:border-r md:px-2 md:py-4">
      <div className="mr-2 shrink-0 font-bold md:mb-4 md:mr-0">OpenBot</div>
      {items.map((it) => {
        const active = it.href === '/' ? path === '/' : path.startsWith(it.href);
        return (
          <Link
            key={it.href}
            href={it.href}
            className={`flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-sm md:w-full md:flex-col md:gap-0.5 md:py-2 md:text-xs ${active ? 'bg-accent-soft text-accent' : 'text-muted hover:bg-bg'}`}
          >
            <span className="text-base">{it.icon}</span>
            {it.label}
          </Link>
        );
      })}
    </nav>
  );
}
