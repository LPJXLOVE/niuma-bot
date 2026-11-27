'use client';

import { createContext, useCallback, useContext, useId, useRef, useState, type ReactNode } from 'react';
import { useI18n, useMessages } from '@/lib/i18n';
import { shellMessages } from '@/lib/i18n/locales/shell';
import { Dialog } from './dialog';
import { TrashIcon } from './icons';

interface DeleteOptions {
  title: string;
  description?: string;
  confirmLabel?: string;
  matchText?: string;
}

type ConfirmDelete = (options: DeleteOptions) => Promise<boolean>;
const DeleteConfirmationContext = createContext<ConfirmDelete | null>(null);

export function useDeleteConfirmation() {
  const confirmDelete = useContext(DeleteConfirmationContext);
  if (!confirmDelete) throw new Error('DeleteConfirmationProvider is missing');
  return confirmDelete;
}

export function DeleteConfirmationProvider({ children }: { children: ReactNode }) {
  const [options, setOptions] = useState<DeleteOptions | null>(null);
  const resolve = useRef<((confirmed: boolean) => void) | null>(null);
  const confirmDelete = useCallback<ConfirmDelete>((next) => {
    if (resolve.current) return Promise.resolve(false);
    return new Promise((done) => {
      resolve.current = done;
      setOptions(next);
    });
  }, []);

  function finish(confirmed: boolean) {
    const done = resolve.current;
    resolve.current = null;
    setOptions(null);
    done?.(confirmed);
  }

  return (
    <DeleteConfirmationContext.Provider value={confirmDelete}>
      {children}
      {options && <DeleteDialog options={options} finish={finish} />}
    </DeleteConfirmationContext.Provider>
  );
}

function DeleteDialog({ options, finish }: { options: DeleteOptions; finish: (confirmed: boolean) => void }) {
  const { t: tc } = useI18n();
  const t = useMessages(shellMessages);
  const [typed, setTyped] = useState('');
  const formId = useId();
  const requiresInput = options.matchText !== undefined;
  const canConfirm = !requiresInput || typed === options.matchText;
  return (
    <Dialog
      title={options.title}
      description={options.description}
      icon={<span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-err/10 text-err"><TrashIcon className="size-4" /></span>}
      className="max-w-md"
      onClose={() => finish(false)}
      footer={<>
        <button className="btn" type="button" data-dialog-focus={!requiresInput ? '' : undefined} onClick={() => finish(false)}>{tc('cancel')}</button>
        <button
          className="btn-danger border-err/30"
          type={requiresInput ? 'submit' : 'button'}
          form={requiresInput ? formId : undefined}
          disabled={!canConfirm}
          onClick={requiresInput ? undefined : () => finish(true)}
        >
          {options.confirmLabel ?? tc('delete')}
        </button>
      </>}
    >
      {requiresInput && <form id={formId} onSubmit={(event) => {
        event.preventDefault();
        if (canConfirm) finish(true);
      }}>
        <label className="block space-y-2">
          <span className="block text-sm">{t('delete.typeToConfirm', { text: options.matchText! })}</span>
          <input className="input" data-dialog-focus autoComplete="off" value={typed} onChange={(event) => setTyped(event.target.value)} />
        </label>
      </form>}
    </Dialog>
  );
}
