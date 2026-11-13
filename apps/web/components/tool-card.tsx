'use client';
import { useState } from 'react';
import { toolLabel } from '@/lib/api';

function summarize(name: string, input: any): string {
  if (!input || typeof input !== 'object') return '';
  if (name === 'bash') return input.command;
  if (name === 'browser_navigate') return input.url;
  if (name === 'browser_type') return `[${input.ref}] ${input.text}`;
  if (name === 'browser_click') return `[${input.ref}]`;
  if (input.path) return input.path;
  if (name === 'remember') return input.content;
  if (name === 'use_skill') return input.name;
  if (name === 'delegate_task') return input.task;
  const s = JSON.stringify(input);
  return s === '{}' ? '' : s;
}

const pretty = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));

export function ToolCard({ name, input, output, isError, pending }: { name: string; input: unknown; output?: unknown; isError?: boolean; pending?: boolean }) {
  const [open, setOpen] = useState(false);
  const denied = (output as any)?.denied;
  const status = pending ? '⏳' : isError ? '✗' : denied ? '⊘' : '✓';
  const color = pending ? 'text-muted' : isError ? 'text-err' : denied ? 'text-warn' : 'text-ok';
  return (
    <div className="my-1.5 rounded-lg border border-line bg-bg/60 text-[13px]">
      <button onClick={() => setOpen(!open)} className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left">
        <span className={`w-4 shrink-0 text-center ${color}`}>{status}</span>
        <span className="shrink-0 font-medium">{toolLabel(name)}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted">{summarize(name, input)}</span>
        <span className="text-xs text-muted">{open ? '收起' : '详情'}</span>
      </button>
      {open && (
        <div className="space-y-2 border-t border-line px-2.5 py-2">
          <div>
            <div className="label">输入</div>
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap rounded bg-code p-2 font-mono text-xs">{pretty(input)}</pre>
          </div>
          {output !== undefined && (
            <div>
              <div className="label">输出</div>
              <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded bg-code p-2 font-mono text-xs">{pretty(output)}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
