import {
  Content, GlobalTheme, Header, HeaderContainer, HeaderGlobalAction, HeaderGlobalBar, HeaderMenuButton, HeaderName,
  Loading, SideNav, SideNavItems, SideNavLink, SkipToContent, Theme,
} from '@carbon/react';
import { Activity, Folders, Logout, Settings as SettingsIcon } from '@carbon/icons-react';
import { useEffect, useState } from 'react';
import { Link, Route, Routes, useLocation } from 'react-router';
import { api, SESSION_ENDED } from './api';
import { LoginPage } from './pages/LoginPage';
import { ProjectPage } from './pages/ProjectPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { RunPage } from './pages/RunPage';
import { RunsPage } from './pages/RunsPage';
import { SettingsPage } from './pages/SettingsPage';

function useDarkMode(): boolean {
  const query = window.matchMedia('(prefers-color-scheme: dark)');
  const [dark, setDark] = useState(query.matches);
  useEffect(() => {
    const update = () => setDark(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return dark;
}

const NAV = [
  { to: '/', label: 'Projects', icon: Folders, active: (p: string) => p === '/' || p.startsWith('/projects') },
  { to: '/builds', label: 'Builds', icon: Activity, active: (p: string) => p.startsWith('/builds') },
  { to: '/settings', label: 'Settings', icon: SettingsIcon, active: (p: string) => p.startsWith('/settings') },
];

function Shell({ onLogout }: { onLogout: () => void }) {
  const { pathname } = useLocation();
  return (
    <HeaderContainer
      render={({ isSideNavExpanded, onClickSideNavExpand }) => (
        <>
          <Theme theme="g100">
            <Header aria-label="Builder">
              <SkipToContent />
              <HeaderMenuButton
                aria-label={isSideNavExpanded ? 'Close menu' : 'Open menu'}
                isActive={isSideNavExpanded}
                onClick={onClickSideNavExpand}
              />
              <HeaderName as={Link} to="/" prefix="">
                Builder
              </HeaderName>
              <HeaderGlobalBar>
                <HeaderGlobalAction aria-label="Log out" tooltipAlignment="end" onClick={onLogout}>
                  <Logout size={20} />
                </HeaderGlobalAction>
              </HeaderGlobalBar>
            </Header>
          </Theme>
          <SideNav className="app-nav" aria-label="Main" expanded={isSideNavExpanded} onOverlayClick={onClickSideNavExpand}>
            <SideNavItems>
              {NAV.map(({ to, label, icon, active }) => (
                <SideNavLink
                  key={to}
                  as={Link}
                  to={to}
                  renderIcon={icon}
                  isActive={active(pathname)}
                  onClick={isSideNavExpanded ? onClickSideNavExpand : undefined}
                >
                  {label}
                </SideNavLink>
              ))}
            </SideNavItems>
          </SideNav>
          <Content className="page">
            <Routes>
              <Route path="/" element={<ProjectsPage />} />
              <Route path="/projects/:id" element={<ProjectPage />} />
              <Route path="/builds" element={<RunsPage />} />
              <Route path="/builds/:id" element={<RunPage />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="*" element={<h1>Page not found</h1>} />
            </Routes>
          </Content>
        </>
      )}
    />
  );
}

export function App() {
  const dark = useDarkMode();
  const theme = dark ? 'g100' : 'white';
  const [session, setSession] = useState<'loading' | 'in' | 'out'>('loading');

  useEffect(() => {
    api('/me').then(() => setSession('in'), () => setSession('out'));
    const ended = () => setSession('out');
    window.addEventListener(SESSION_ENDED, ended);
    return () => window.removeEventListener(SESSION_ENDED, ended);
  }, []);

  return (
    <GlobalTheme theme={theme}>
      <Theme theme={theme} className="app-theme">
        {session === 'loading' && <Loading description="Loading" />}
        {session === 'out' && <LoginPage onLogin={() => setSession('in')} />}
        {session === 'in' && <Shell onLogout={() => void api('/logout', { method: 'POST' }).finally(() => setSession('out'))} />}
      </Theme>
    </GlobalTheme>
  );
}
