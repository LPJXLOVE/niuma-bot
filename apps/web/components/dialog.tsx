'use client';

import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { useMessages } from '@/lib/i18n';
import { shellMessages } from '@/lib/i18n/locales/shell';
import { XIcon } from './icons';

export function Dialog({ title, description, icon, children, footer, className = 'max-w-lg', onClose, busy, dismissOnBackdrop }: {
  title: string;
  description?: string;
  icon?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
  onClose: () => void;
  busy?: boolean;
  dismissOnBackdrop?: boolean;
}) {
  const t = useMessages(shellMessages);
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    element.querySelector<HTMLElement>('[data-dialog-focus]')?.focus();
    return () => element.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      className={`dialog-panel ${className}`}
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(event) => {
        if (dismissOnBackdrop && !busy && event.target === event.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[calc(100dvh-2rem-2px)] flex-col">
        <header className="flex shrink-0 items-start gap-3 border-b border-line px-5 py-4">
          {icon}
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-base leading-6 font-semibold wrap-anywhere">{title}</h2>
            {description && <p id={descriptionId} className="mt-1 max-h-[min(35dvh,16rem)] overflow-y-auto text-sm wrap-anywhere whitespace-pre-line text-muted">{description}</p>}
          </div>
          <button type="button" className="icon-btn -mt-1 -mr-1 disabled:opacity-50" aria-label={t('dialog.close')} disabled={busy} onClick={onClose}>
            <XIcon className="size-4" />
          </button>
        </header>
        {children && <div className="min-h-0 overflow-y-auto overscroll-contain px-5 py-4">{children}</div>}
        {footer && <footer className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-line bg-sidebar px-5 py-3">{footer}</footer>}
      </div>
    </dialog>
  );
}
