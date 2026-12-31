import { type ReactNode, useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Button } from './button.js';

/**
 * A window over the page. Escape and the area around it close it, and the focus goes back to where
 * it was.
 */
export function Modal({
  label,
  className,
  onClose,
  children,
}: {
  label: string;
  /** For the window itself. */
  className: string;
  onClose: () => void;
  children: (close: () => void) => ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  // Gives the focus back, which removing the dialog alone does not; `onClose` follows it.
  const close = () => ref.current?.close();
  return createPortal(
    <dialog
      ref={ref}
      aria-label={label}
      onClose={onClose}
      className="fixed inset-0 m-0 size-full max-w-none max-h-none p-3 md:p-8 open:flex items-center justify-center bg-transparent text-[13px] text-[var(--color-ink)] backdrop:bg-black/40"
    >
      <button
        type="button"
        aria-label="关闭"
        tabIndex={-1}
        onClick={close}
        className="absolute inset-0 cursor-default"
      />
      <div
        className={`relative flex overflow-hidden rounded-[var(--radius-overlay)] bg-[var(--color-paper)] shadow-overlay animate-popover-enter ${className}`}
      >
        {children(close)}
      </div>
    </dialog>,
    document.body,
  );
}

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
