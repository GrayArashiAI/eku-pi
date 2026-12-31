import { REPOSITORY } from '@eku-pi/shared';
import { LogOut, X } from 'lucide-react';
import { type MouseEvent, type ReactNode, useEffect, useState } from 'react';
import mark from '../assets/favicon.png';
import { findPage, isSection, NAV, type NavKey } from '../nav.js';
import { Avatar } from './Avatar.js';
import { Wordmark } from './Wordmark.js';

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

const FOOT_ACTION =
  'p-1.5 rounded-[var(--radius-control)] text-[var(--color-graphite)] hover:text-[var(--color-ink)] hover:bg-[var(--color-veil)]';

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
  user,
  version,
  onNavigate,
  onClose,
  onLogout,
}: {
  activePage: NavKey;
  unread: number;
  user: { displayName: string; avatarUrl: string | null };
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
      <div className="shrink-0 flex items-center justify-between h-10 px-5">
        <div className="flex items-center gap-2.5">
          <img src={mark} alt="" width={40} height={40} draggable={false} />
          <div className="space-y-1">
            <Wordmark className="block h-5 w-auto" />
            {version && (
              <div className="text-[12px] leading-[14px] tabular-nums text-[var(--color-graphite)]">
                {version}
              </div>
            )}
          </div>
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

      {/* The avatar is centred under the 16px icons, and the name starts where their labels do. */}
      <div className="shrink-0 flex items-center gap-1.5 h-8 pl-[18px] pr-5">
        <Avatar src={user.avatarUrl} name={user.displayName} size={20} />
        <span className="flex-1 min-w-0 truncate text-[13px] text-[var(--color-graphite)]">
          {user.displayName}
        </span>
        <div className="shrink-0 -mr-1.5 flex items-center">
          <a
            href={`https://github.com/${REPOSITORY}`}
            target="_blank"
            rel="noreferrer"
            title="GitHub"
            className={FOOT_ACTION}
          >
            <svg
              viewBox="0 0 16 16"
              className="w-4 h-4"
              fill="currentColor"
              role="img"
              aria-label="GitHub"
            >
              <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
            </svg>
          </a>
          {onLogout && (
            <button
              type="button"
              onClick={onLogout}
              aria-label="退出登录"
              title="退出登录"
              className={`${FOOT_ACTION} cursor-pointer`}
            >
              <LogOut className="w-4 h-4" strokeWidth={1.5} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
