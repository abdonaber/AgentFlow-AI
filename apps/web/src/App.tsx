import { useEffect, useState } from 'react';
import { Loader2, LogOut, Menu, Waypoints, X } from 'lucide-react';
import { Button } from './components/ui/button';
import { Select } from './components/ui/input';
import { AuthProvider, useAuth } from './lib/auth';
import { cn } from './lib/utils';
import { AgentsPage } from './pages/agents-page';
import { AuthPage } from './pages/auth-page';
import { KnowledgePage } from './pages/knowledge-page';
import { MemoryPage } from './pages/memory-page';
import { Overview } from './pages/overview';
import { SectionPage } from './pages/section-page';
import { SettingsPage } from './pages/settings-page';
import { ToolsPage } from './pages/tools-page';
import { TriggersPage } from './pages/triggers-page';
import { WorkflowsPage } from './pages/workflows-page';
import { SECTIONS, getSection, type SectionId } from './sections';

/**
 * Console shell. Navigation is plain React state (no router yet): sections,
 * agent detail and conversations are views within the shell. Without a
 * session the sign-in / create-account screen is shown instead.
 *
 * Layout uses CSS logical properties (border-e, ms-auto, ps-*, text-start…)
 * and the document `dir` is switchable, so the shell is RTL-ready.
 */
export default function App() {
  return (
    <AuthProvider>
      <Shell />
    </AuthProvider>
  );
}

function Shell() {
  const { session, restoring, logout, switchOrganization } = useAuth();
  const [activeSection, setActiveSection] = useState<SectionId>('overview');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [dir, setDir] = useState<'ltr' | 'rtl'>('ltr');
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    document.documentElement.dir = dir;
  }, [dir]);

  const toggleDir = () => setDir((current) => (current === 'ltr' ? 'rtl' : 'ltr'));

  if (restoring) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background text-foreground">
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden />
          Restoring your session…
        </p>
      </div>
    );
  }

  if (!session) {
    return <AuthPage dir={dir} onToggleDir={toggleDir} />;
  }

  const navigate = (section: SectionId) => {
    setActiveSection(section);
    setMobileNavOpen(false);
  };

  const signOut = async () => {
    setSigningOut(true);
    try {
      await logout();
      setActiveSection('overview');
    } finally {
      setSigningOut(false);
    }
  };

  const navList = (
    <nav aria-label="Primary" className="flex flex-col gap-1">
      {SECTIONS.map((section) => {
        const Icon = section.icon;
        const isActive = section.id === activeSection;
        return (
          <button
            key={section.id}
            type="button"
            onClick={() => navigate(section.id)}
            aria-current={isActive ? 'page' : undefined}
            className={cn(
              'flex items-center gap-3 rounded-md px-3 py-2 text-start text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              isActive
                ? 'bg-primary/15 text-foreground'
                : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground',
            )}
          >
            <Icon className={cn('size-4 shrink-0', isActive && 'text-primary')} aria-hidden />
            <span className="flex-1">{section.label}</span>
            {section.status !== 'Available' && (
              <span className="text-[10px] font-normal uppercase tracking-wide text-muted-foreground">
                Later
              </span>
            )}
          </button>
        );
      })}
    </nav>
  );

  const brand = (
    <div className="flex items-center gap-2.5">
      <span className="flex size-9 items-center justify-center rounded-lg bg-gradient-to-br from-primary to-fuchsia-500 text-primary-foreground">
        <Waypoints className="size-5" aria-hidden />
      </span>
      <span className="leading-tight">
        <span className="block font-bold tracking-tight">AgentFlow AI</span>
        <span className="block text-xs text-muted-foreground">Agent platform console</span>
      </span>
    </div>
  );

  const organizationSwitcher =
    session.organizations.length > 1 ? (
      <div>
        <label htmlFor="organization-switcher" className="sr-only">
          Active organization
        </label>
        <Select
          id="organization-switcher"
          value={session.organization.id}
          onChange={(e) => switchOrganization(e.target.value)}
          className="h-8 text-xs"
        >
          {session.organizations.map((entry) => (
            <option key={entry.organization.id} value={entry.organization.id}>
              {entry.organization.name} ({entry.role})
            </option>
          ))}
        </Select>
      </div>
    ) : (
      <p className="truncate text-xs text-muted-foreground">
        {session.organization.name} · {session.role}
      </p>
    );

  const accountBlock = (
    <div className="space-y-2.5 border-t border-sidebar-border p-4">
      <div className="min-w-0">
        <p className="truncate text-sm font-medium">{session.user.name}</p>
        <p className="truncate text-xs text-muted-foreground">{session.user.email}</p>
      </div>
      {organizationSwitcher}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="w-full"
        onClick={() => void signOut()}
        disabled={signingOut}
      >
        {signingOut ? <Loader2 className="animate-spin" aria-hidden /> : <LogOut aria-hidden />}
        Sign out
      </Button>
    </div>
  );

  return (
    <div className="min-h-screen bg-background text-foreground">
      {/* Sidebar (tablet/desktop) */}
      <aside className="fixed inset-y-0 start-0 z-40 hidden w-64 flex-col border-e border-sidebar-border bg-sidebar text-sidebar-foreground md:flex">
        <div className="border-b border-sidebar-border p-4">{brand}</div>
        <div className="flex-1 overflow-y-auto p-3">{navList}</div>
        {accountBlock}
      </aside>

      <div className="flex min-h-screen flex-col md:ps-64">
        {/* Top bar (always visible; carries the mobile menu toggle) */}
        <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b bg-background/85 px-4 backdrop-blur sm:px-6">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="md:hidden"
            aria-label={mobileNavOpen ? 'Close navigation menu' : 'Open navigation menu'}
            aria-expanded={mobileNavOpen}
            onClick={() => setMobileNavOpen((open) => !open)}
          >
            {mobileNavOpen ? <X aria-hidden /> : <Menu aria-hidden />}
          </Button>
          <div className="md:hidden">{brand}</div>
          <span className="hidden text-sm font-medium text-muted-foreground md:block">
            {getSection(activeSection).label}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="ms-auto"
            onClick={toggleDir}
            aria-label="Toggle text direction between left-to-right and right-to-left"
          >
            {dir === 'ltr' ? 'Switch to RTL' : 'Switch to LTR'}
          </Button>
        </header>

        {/* Collapsible navigation (mobile) */}
        {mobileNavOpen && (
          <div className="border-b border-sidebar-border bg-sidebar text-sidebar-foreground md:hidden">
            <div className="p-3">{navList}</div>
            {accountBlock}
          </div>
        )}

        {/* Keying by organization remounts pages so tenant data never leaks
            across a workspace switch. */}
        <main key={session.organization.id} className="flex-1 px-4 py-6 sm:px-6 sm:py-8">
          {activeSection === 'overview' && <Overview onNavigate={navigate} />}
          {activeSection === 'agents' && <AgentsPage />}
          {activeSection === 'knowledge' && <KnowledgePage />}
          {activeSection === 'memory' && <MemoryPage />}
          {activeSection === 'tools' && <ToolsPage />}
          {activeSection === 'workflows' && <WorkflowsPage />}
          {activeSection === 'triggers' && <TriggersPage />}
          {activeSection === 'settings' && <SettingsPage />}
          {activeSection !== 'overview' &&
            activeSection !== 'agents' &&
            activeSection !== 'knowledge' &&
            activeSection !== 'memory' &&
            activeSection !== 'tools' &&
            activeSection !== 'workflows' &&
            activeSection !== 'triggers' &&
            activeSection !== 'settings' && (
              <SectionPage section={getSection(activeSection)} />
            )}
        </main>

        <footer className="border-t px-4 py-4 text-xs text-muted-foreground sm:px-6">
          AgentFlow AI · {session.organization.name}
        </footer>
      </div>
    </div>
  );
}
