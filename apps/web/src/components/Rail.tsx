import { LogOut, X } from 'lucide-react';
import { type MouseEvent, type ReactNode, useEffect, useState } from 'react';
import { findPage, isSection, NAV, type NavKey } from '../nav.js';
import { Avatar } from './Avatar.js';

/** The sections the owner closed on this device, separated by commas. */
const CLOSED_KEY = 'eku-pi:nav-closed';

function readClosed(): string[] {
  return (localStorage.getItem(CLOSED_KEY) ?? '').split(',').filter(Boolean);
}

const ROW =
  'w-full flex items-center gap-2 h-8 pointer-coarse:h-10 pr-2 rounded-[var(--radius-control)] text-[13px] font-medium text-left transition-colors duration-100 cursor-pointer';
const ACTIVE = 'bg-[var(--color-veil-hover)] text-[var(--color-ink)]';
const IDLE =
  'text-[var(--color-graphite)] hover:bg-[var(--color-veil)] hover:text-[var(--color-ink)]';

function PageLink({
  page,
  active,
  className,
  onNavigate,
  children,
}: {
  page: NavKey;
  active: boolean;
  className: string;
  onNavigate: (page: NavKey) => void;
  children: ReactNode;
}) {
  const go = (e: MouseEvent) => {
    // The browser handles a click that opens a new tab or window.
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    onNavigate(page);
  };
  return (
    <a
      href={`#/${page}`}
      onClick={go}
      aria-current={active ? 'page' : undefined}
      className={`${ROW} ${className} ${active ? ACTIVE : IDLE}`}
    >
      {children}
    </a>
  );
}

export function Rail({
  activePage,
  unread,
  userName,
  version,
  onNavigate,
  onClose,
  onLogout,
}: {
  activePage: NavKey;
  unread: number;
  userName: string;
  version: string | null;
  onNavigate: (page: NavKey) => void;
  /** Closes the drawer the rail sits in on a small screen. */
  onClose: () => void;
  /** Left out when there is no session to end. */
  onLogout?: () => void;
}) {
  const [closed, setClosed] = useState(readClosed);

  const save = (next: string[]) => {
    setClosed(next);
    localStorage.setItem(CLOSED_KEY, next.join(','));
  };

  // Going to a page opens its section, so the rail always shows where you are.
  useEffect(() => {
    const id = findPage(activePage).section?.id;
    if (id !== undefined) setClosed((prev) => prev.filter((c) => c !== id));
  }, [activePage]);

  return (
    <div className="flex flex-col h-full pt-4 pb-3">
      <div className="shrink-0 flex items-center justify-between h-8 px-5">
        <div className="flex items-center gap-2">
          <span className="w-4 h-4 rounded-[4px] bg-[var(--color-contrast)] text-[var(--color-ink-inverse)] flex items-center justify-center text-[11px] leading-none font-medium select-none">
            π
          </span>
          <span className="text-[13px] font-medium text-[var(--color-ink)]">Eku π</span>
          {version && (
            <span className="text-[12px] tabular-nums text-[var(--color-graphite)]">{version}</span>
          )}
        </div>
        <button
          type="button"
          className="md:hidden p-1.5 -mr-1.5 rounded-[var(--radius-control)] hover:bg-[var(--color-veil)] cursor-pointer"
          onClick={onClose}
          aria-label="关闭导航"
        >
          <X className="w-4 h-4" strokeWidth={1.5} />
        </button>
      </div>

      <nav className="flex-1 min-h-0 overflow-y-auto px-3 pt-3 pb-4" aria-label="主导航">
        <ul className="space-y-px">
          {NAV.map((entry) => {
            const Icon = entry.icon;
            if (!isSection(entry)) {
              return (
                <li key={entry.key}>
                  <PageLink
                    page={entry.key}
                    active={activePage === entry.key}
                    className="pl-2"
                    onNavigate={onNavigate}
                  >
                    <Icon className="w-4 h-4 shrink-0" strokeWidth={1.5} />
                    <span className="flex-1 truncate">{entry.label}</span>
                    {entry.key === 'alerts' && unread > 0 && (
                      <span className="text-[12px] tabular-nums text-[var(--color-destructive-fg)]">
                        {unread}
                      </span>
                    )}
                  </PageLink>
                </li>
              );
            }
            const open = !closed.includes(entry.id);
            const holdsActive = entry.pages.some((p) => p.key === activePage);
            const listId = `nav-${entry.id}`;
            return (
              <li key={entry.id} className={open ? 'pb-2' : ''}>
                <button
                  type="button"
                  aria-expanded={open}
                  aria-controls={listId}
                  onClick={() =>
                    save(open ? [...closed, entry.id] : closed.filter((c) => c !== entry.id))
                  }
                  className={`group ${ROW} pl-2 ${!open && holdsActive ? ACTIVE : IDLE}`}
                >
                  <Icon className="w-4 h-4 shrink-0" strokeWidth={1.5} />
                  <span className="flex-1 truncate">{entry.label}</span>
                  <svg
                    viewBox="0 0 16 16"
                    className={`w-4 h-4 shrink-0 text-[#aeaeae] group-hover:text-[var(--color-graphite)] transition-[rotate,color] duration-100 ${
                      open ? '' : '-rotate-90'
                    }`}
                    aria-hidden="true"
                  >
                    <path d="M5 6.25h6L8 10z" fill="currentColor" />
                  </svg>
                </button>
                <ul id={listId} hidden={!open} className="nav-branch mt-px pl-[22px] space-y-px">
                  {entry.pages.map((p) => (
                    <li key={p.key}>
                      <PageLink
                        page={p.key}
                        active={activePage === p.key}
                        className="pl-2.5"
                        onNavigate={onNavigate}
                      >
                        <span className="flex-1 truncate">{p.label}</span>
                      </PageLink>
                    </li>
                  ))}
                </ul>
              </li>
            );
          })}
        </ul>
      </nav>

      <div className="shrink-0 flex items-center gap-2 h-8 px-5">
        <Avatar src={null} name={userName} size={16} />
        <span className="flex-1 min-w-0 truncate text-[13px] text-[var(--color-graphite)]">
          {userName}
        </span>
        {onLogout && (
          <button
            type="button"
            onClick={onLogout}
            aria-label="退出登录"
            title="退出登录"
            className="p-1.5 -mr-1.5 rounded-[var(--radius-control)] text-[var(--color-graphite)] hover:text-[var(--color-ink)] hover:bg-[var(--color-veil)] cursor-pointer"
          >
            <LogOut className="w-4 h-4" strokeWidth={1.5} />
          </button>
        )}
      </div>
    </div>
  );
}
