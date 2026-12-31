import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, PanelLeft } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { apiFetch } from './api/client.js';
import type { AuthMeResponse, OverviewResponse } from './api/responses.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import { Rail } from './components/Rail.js';
import { ConfirmDialog } from './components/ui/dialog.js';
import { findPage, hashOf, routeFromHash } from './nav.js';
import { AlertsPage } from './pages/AlertsPage.js';
import { AccountsPage } from './pages/accounts/AccountsPage.js';
import { EntitiesPage } from './pages/entities/EntitiesPage.js';
import { FilesPage } from './pages/files/FilesPage.js';
import { LoginPage } from './pages/LoginPage.js';
import { MediaPage } from './pages/media/MediaPage.js';
import { MemoryPage } from './pages/memory/MemoryPage.js';
import { ModelGroupsPage } from './pages/model-groups/ModelGroupsPage.js';
import { OverviewPage } from './pages/overview/OverviewPage.js';
import { PersonasPage } from './pages/personas/PersonasPage.js';
import { dropDrafts, hasDrafts } from './pages/personas/persona-draft.js';
import { ProvidersPage } from './pages/providers/ProvidersPage.js';
import { SettingsPage } from './pages/SettingsPage.js';
import { SkillsPage } from './pages/skills/SkillsPage.js';
import { StickerPacksPage } from './pages/stickers/StickerPacksPage.js';
import { TurnsPage } from './pages/turns/TurnsPage.js';
import { UsersGroupsPage } from './pages/users/UsersGroupsPage.js';
import { WakeupsPage } from './pages/wakeups/WakeupsPage.js';

/** Whether the owner hid the navigation rail on this device. */
const RAIL_KEY = 'eku-pi:rail';

export function App() {
  const qc = useQueryClient();
  const [route, setRoute] = useState(() => routeFromHash(window.location.hash));
  const activeTab = route.page;
  const [isAskingLogout, setIsAskingLogout] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [railHidden, setRailHidden] = useState(() => localStorage.getItem(RAIL_KEY) === 'hidden');
  const scrollRef = useRef<HTMLDivElement>(null);

  // Every page starts at its top, unless it then goes to a part of itself.
  useLayoutEffect(() => {
    scrollRef.current?.scrollTo(0, 0);
    window.scrollTo(0, 0);
    document.title = `${findPage(activeTab).page.label} · Eku π`;
  }, [activeTab]);

  const toggleRail = () => {
    const next = !railHidden;
    setRailHidden(next);
    localStorage.setItem(RAIL_KEY, next ? 'hidden' : 'shown');
  };

  useEffect(() => {
    const sync = () => setRoute(routeFromHash(window.location.hash));
    window.addEventListener('hashchange', sync);
    window.addEventListener('popstate', sync);
    return () => {
      window.removeEventListener('hashchange', sync);
      window.removeEventListener('popstate', sync);
    };
  }, []);

  const authQ = useQuery({
    queryKey: ['auth-me'],
    queryFn: () => apiFetch<AuthMeResponse>('/api/auth/me'),
    retry: false,
  });

  const overviewBadgeQ = useQuery({
    queryKey: ['overview'],
    queryFn: () => apiFetch<OverviewResponse>('/api/overview'),
    enabled: Boolean(authQ.data?.authenticated),
    refetchInterval: 30_000,
  });

  if (authQ.isLoading) {
    return (
      <div className="min-h-screen bg-[var(--color-canvas)] flex items-center justify-center p-6">
        <div className="w-full max-w-sm space-y-3 animate-pulse">
          <div className="h-5 w-28 rounded-[var(--radius-chip)] bg-[var(--color-veil)]" />
          <div className="h-24 rounded-[var(--radius-panel)] bg-[var(--color-veil)]" />
        </div>
      </div>
    );
  }

  if (!authQ.data?.authenticated) {
    return (
      <LoginPage
        authMode={authQ.data?.authMode ?? 'local'}
        providerName={authQ.data?.oidcProviderName ?? ''}
        onSuccess={() => void qc.invalidateQueries({ queryKey: ['auth-me'] })}
      />
    );
  }

  const unackCount = overviewBadgeQ.data?.counts.unacknowledgedAlerts ?? 0;

  const handleNavigate = (tab: string, target?: string, { replace = false } = {}) => {
    const next = { page: findPage(tab).page.key, target };
    setRoute(next);
    const hash = hashOf(next);
    if (window.location.hash !== hash) {
      const url = hash || window.location.pathname;
      if (replace) window.history.replaceState(null, '', url);
      else window.history.pushState(null, '', url);
    }
    setMobileMenuOpen(false);
  };

  const logout = async () => {
    await apiFetch('/api/auth/logout', { method: 'POST' });
    dropDrafts();
    // A full load drops every chat this page has cached.
    window.location.replace('/');
  };

  const handleLogout = () => {
    if (hasDrafts()) setIsAskingLogout(true);
    else void logout();
  };

  const { page, section } = findPage(activeTab);

  const renderRail = () => (
    <Rail
      activePage={activeTab}
      unread={unackCount}
      user={authQ.data.principal ?? { displayName: '管理员', avatarUrl: null }}
      version={authQ.data.version}
      onNavigate={handleNavigate}
      onClose={() => setMobileMenuOpen(false)}
      onLogout={authQ.data.authMode === 'dev_bypass' ? undefined : handleLogout}
    />
  );

  const toggleClass =
    'p-1.5 -ml-1.5 rounded-[var(--radius-control)] text-[var(--color-graphite)] hover:text-[var(--color-ink)] hover:bg-[var(--color-veil)] cursor-pointer';

  return (
    <div className="min-h-screen bg-[var(--color-canvas)] md:h-dvh md:flex md:overflow-hidden">
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 md:hidden flex">
          <div
            className="fixed inset-0 bg-black/40"
            onClick={() => setMobileMenuOpen(false)}
            aria-hidden="true"
          />
          <aside className="relative z-10 w-64 max-w-[82vw] bg-[var(--color-canvas)] h-full shadow-overlay">
            {renderRail()}
          </aside>
        </div>
      )}

      {!railHidden && (
        <aside className="hidden md:block w-[224px] shrink-0 h-full">{renderRail()}</aside>
      )}

      <main
        className={`flex flex-col min-w-0 flex-1 min-h-screen md:min-h-0 md:my-2 md:mr-2 bg-[var(--color-paper)] md:rounded-[var(--radius-frame)] md:shadow-raised md:overflow-hidden ${
          railHidden ? 'md:ml-2' : ''
        }`}
      >
        <header className="sticky top-0 z-20 shrink-0 flex items-center gap-2.5 h-12 px-5 md:px-4 bg-[var(--color-paper)] border-b border-[var(--color-hairline)] md:rounded-t-[var(--radius-frame)]">
          <button
            type="button"
            onClick={() => setMobileMenuOpen(true)}
            className={`md:hidden ${toggleClass}`}
            aria-label="打开导航"
          >
            <PanelLeft className="w-4 h-4" strokeWidth={1.5} />
          </button>
          <button
            type="button"
            onClick={toggleRail}
            className={`hidden md:block ml-0 ${toggleClass}`}
            aria-label={railHidden ? '显示导航' : '收起导航'}
            title={railHidden ? '显示导航' : '收起导航'}
          >
            <PanelLeft className="w-4 h-4" strokeWidth={1.5} />
          </button>
          <div className="flex-1 min-w-0 flex items-center gap-1.5 text-[13px] font-medium text-[var(--color-graphite)]">
            {section && (
              <>
                <span className="truncate">{section.label}</span>
                <ChevronRight
                  className="w-3.5 h-3.5 shrink-0 text-[var(--color-faint)]"
                  strokeWidth={1.5}
                  aria-hidden="true"
                />
              </>
            )}
            <span className="truncate text-[var(--color-ink)]">{page.label}</span>
          </div>
          {unackCount > 0 && activeTab !== 'alerts' && (
            <button
              type="button"
              onClick={() => handleNavigate('alerts')}
              className="shrink-0 inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full bg-[var(--color-layer)] border border-[var(--color-hairline)] text-[13px] font-medium text-[var(--color-graphite)] hover:text-[var(--color-ink)] hover:bg-[var(--color-inset)] transition-colors cursor-pointer"
            >
              <span
                className="w-1.5 h-1.5 rounded-full bg-[var(--color-destructive)]"
                aria-hidden="true"
              />
              {unackCount} 条未读通知
            </button>
          )}
        </header>

        {activeTab === 'turns' || activeTab === 'files' ? (
          <div className="h-[calc(100dvh-48px)] md:h-auto md:flex-1 min-h-0">
            <ErrorBoundary key={activeTab} resetKey={route.target}>
              {activeTab === 'turns' ? (
                <TurnsPage
                  target={route.target}
                  onOpen={(target) => handleNavigate('turns', target)}
                />
              ) : (
                <FilesPage target={route.target} onNavigate={handleNavigate} />
              )}
            </ErrorBoundary>
          </div>
        ) : (
          <div
            ref={scrollRef}
            // `relative` keeps hidden inputs inside it; placed from the window they would make the
            // whole page scroll.
            className="relative flex-1 min-h-0 md:overflow-y-auto md:[scrollbar-gutter:stable] md:scroll-pt-4 md:scroll-pb-20"
          >
            <div
              key={activeTab}
              className="max-w-[1208px] mx-auto px-5 pt-8 pb-20 md:px-8 md:pt-14 animate-view-enter"
            >
              <ErrorBoundary resetKey={route.target}>
                {activeTab === 'overview' && <OverviewPage onNavigate={handleNavigate} />}
                {activeTab === 'alerts' && <AlertsPage />}
                {activeTab === 'providers' && <ProvidersPage />}
                {activeTab === 'model-groups' && <ModelGroupsPage />}
                {activeTab === 'personas' && (
                  <PersonasPage
                    target={route.target}
                    onOpen={(target, options) => handleNavigate('personas', target, options)}
                  />
                )}
                {activeTab === 'accounts' && <AccountsPage />}
                {activeTab === 'entities' && <EntitiesPage onNavigate={handleNavigate} />}
                {activeTab === 'settings' && <SettingsPage target={route.target} />}
                {activeTab === 'users-groups' && <UsersGroupsPage />}
                {activeTab === 'stickers' && <StickerPacksPage />}
                {activeTab === 'media' && <MediaPage target={route.target} />}
                {activeTab === 'memories' && <MemoryPage />}
                {activeTab === 'skills' && <SkillsPage />}
                {activeTab === 'wakeups' && <WakeupsPage onNavigate={handleNavigate} />}
              </ErrorBoundary>
            </div>
          </div>
        )}
      </main>

      <ConfirmDialog
        open={isAskingLogout}
        title="退出登录？"
        description="角色设定里有未保存的改动，退出后会丢失。"
        confirmLabel="退出登录"
        onClose={() => setIsAskingLogout(false)}
        onConfirm={() => {
          setIsAskingLogout(false);
          void logout();
        }}
      />
    </div>
  );
}
