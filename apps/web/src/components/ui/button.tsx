import { RefreshCw } from 'lucide-react';
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from 'react';

type ButtonVariant = 'primary' | 'outline' | 'ghost' | 'destructive';

interface ButtonLook {
  variant?: ButtonVariant;
  /** `icon` is a square button for one icon; give it an aria-label. */
  size?: 'sm' | 'md' | 'icon';
  className?: string;
}

function buttonClass({ variant = 'outline', size = 'md', className = '' }: ButtonLook): string {
  const sizeCls = {
    sm: 'h-6 pointer-coarse:h-8 px-2 rounded-[var(--radius-chip)]',
    md: 'h-7 pointer-coarse:h-9 px-2.5 rounded-[var(--radius-control)]',
    icon: 'size-7 pointer-coarse:size-9 rounded-[var(--radius-control)]',
  }[size];
  const variantCls: Record<ButtonVariant, string> = {
    primary:
      'bg-[var(--color-contrast)] text-[var(--color-ink-inverse)] shadow-contrast hover:bg-[#3a3a3a] active:bg-[#4a4a4a]',
    outline:
      'bg-[var(--color-paper)] text-[var(--color-ink)] shadow-control hover:bg-[#f7f7f7] active:bg-[var(--color-inset)]',
    ghost:
      'bg-transparent text-[var(--color-graphite)] hover:text-[var(--color-ink)] hover:bg-[var(--color-veil)] active:bg-[var(--color-veil-hover)]',
    destructive:
      'bg-[var(--color-destructive)] text-white shadow-[0_1px_1.5px_rgb(0_0_0/16%)] hover:bg-[var(--color-destructive-fg)]',
  };
  return `inline-flex items-center justify-center gap-1.5 text-[13px] font-medium whitespace-nowrap transition-colors duration-150 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${sizeCls} ${variantCls[variant]} ${className}`;
}

export function Button({
  variant,
  size,
  className,
  children,
  ...rest
}: ComponentProps<'button'> & ButtonLook) {
  return (
    <button
      type={rest.type ?? 'button'}
      className={buttonClass({ variant, size, className })}
      {...rest}
    >
      {children}
    </button>
  );
}

/** A link that looks like a button, for going somewhere. */
export function LinkButton({
  variant,
  size,
  className,
  children,
  ...rest
}: ComponentProps<'a'> & ButtonLook) {
  return (
    <a className={buttonClass({ variant, size, className })} {...rest}>
      {children}
    </a>
  );
}

export function RefreshButton({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return (
    <Button size="icon" aria-label="刷新" title="刷新" disabled={busy} onClick={onClick}>
      <RefreshCw
        className={`w-4 h-4 ${busy ? 'animate-spin motion-reduce:animate-none' : ''}`}
        strokeWidth={1.75}
        aria-hidden="true"
      />
    </Button>
  );
}

export function InlineConfirmButton({
  onConfirm,
  children,
  confirmLabel = '确认删除',
  ariaLabel,
  disabled = false,
}: {
  onConfirm: () => void;
  children: ReactNode;
  confirmLabel?: string;
  ariaLabel?: string;
  disabled?: boolean;
}) {
  const [armed, setArmed] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!armed) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setArmed(false);
      }
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setArmed(false);
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [armed]);

  if (!armed) {
    return (
      <Button
        size="sm"
        variant="ghost"
        disabled={disabled}
        aria-label={ariaLabel}
        onClick={() => setArmed(true)}
      >
        {children}
      </Button>
    );
  }

  return (
    <div ref={wrapRef} className="inline-flex items-center gap-1">
      <Button
        size="sm"
        variant="destructive"
        disabled={disabled}
        onClick={() => {
          setArmed(false);
          onConfirm();
        }}
      >
        {confirmLabel}
      </Button>
      <Button size="sm" variant="ghost" onClick={() => setArmed(false)}>
        取消
      </Button>
    </div>
  );
}
