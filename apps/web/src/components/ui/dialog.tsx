import { useEffect, useId } from 'react';
import { createPortal } from 'react-dom';
import { Button } from './button.js';

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel = '取消',
  tone = 'destructive',
  busy = false,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  description?: string;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: 'destructive' | 'primary';
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const titleId = useId();

  useEffect(() => {
    if (!open) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, busy, onClose]);

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-80 flex items-center justify-center p-4"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <div
        className="fixed inset-0 bg-black/40"
        onClick={() => !busy && onClose()}
        aria-hidden="true"
      />
      <div className="relative z-10 w-full max-w-[400px] rounded-[var(--radius-overlay)] bg-[var(--color-paper)] shadow-overlay animate-popover-enter">
        <div className="p-5 space-y-4">
          <div className="space-y-1.5">
            <h3 id={titleId} className="text-[15px] leading-5 font-medium text-[var(--color-ink)]">
              {title}
            </h3>
            {description && (
              <p className="text-[13px] leading-[19px] text-[var(--color-graphite)]">
                {description}
              </p>
            )}
          </div>
          <div className="flex items-center justify-end gap-2 pt-1">
            <Button size="sm" variant="outline" disabled={busy} onClick={onClose}>
              {cancelLabel}
            </Button>
            <Button
              size="sm"
              variant={tone === 'destructive' ? 'destructive' : 'primary'}
              disabled={busy}
              onClick={onConfirm}
            >
              {confirmLabel}
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
