import { useEffect, useState } from 'react';
import { Menu, Waypoints, X } from 'lucide-react';
import { Button } from './components/ui/button';
import { Overview } from './pages/overview';
import { SectionPage } from './pages/section-page';
import { SECTIONS, getSection, type SectionId } from './sections';
import { cn } from './lib/utils';

/**
 * Phase 1 navigation is plain React state on purpose: there is a single
 * shell with seven sections and no deep-linking requirement yet. A router
 * (with real URLs per section/agent) arrives when agents get detail pages.
 *
 * The layout uses CSS logical properties (border-e, ms-auto, ps-*, text-start…)
 * and the document `dir` is switchable, so the shell is RTL-ready even though
 * the UI language of this phase is English.
 */
export default function App() {
  const [activeSection, setActiveSection] = useState<SectionId>('overview');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [dir, setDir] = useState<'ltr' | 'rtl'>('ltr');

  useEffect(() => {
    document.documentElement.dir = dir;
  }, [dir]);

  const navigate = (section: SectionId) => {
    setActiveSection(section);
    setMobileNavOpen(false);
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
            {section.label}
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

  return (
    <div className="min-h-screen bg-background text-foreground">
      {/* Sidebar (tablet/desktop) */}
      <aside className="fixed inset-y-0 start-0 z-40 hidden w-64 flex-col border-e border-sidebar-border bg-sidebar text-sidebar-foreground md:flex">
        <div className="border-b border-sidebar-border p-4">{brand}</div>
        <div className="flex-1 overflow-y-auto p-3">{navList}</div>
        <p className="border-t border-sidebar-border p-4 text-xs text-muted-foreground">
          Phase 1 foundation. Features light up section by section — statuses shown are real, not
          placeholders.
        </p>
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
            onClick={() => setDir((current) => (current === 'ltr' ? 'rtl' : 'ltr'))}
            aria-label="Toggle text direction between left-to-right and right-to-left"
          >
            {dir === 'ltr' ? 'Switch to RTL' : 'Switch to LTR'}
          </Button>
        </header>

        {/* Collapsible navigation (mobile) */}
        {mobileNavOpen && (
          <div className="border-b border-sidebar-border bg-sidebar p-3 md:hidden">{navList}</div>
        )}

        <main className="flex-1 px-4 py-6 sm:px-6 sm:py-8">
          {activeSection === 'overview' ? (
            <Overview onNavigate={navigate} />
          ) : (
            <SectionPage section={getSection(activeSection)} />
          )}
        </main>

        <footer className="border-t px-4 py-4 text-xs text-muted-foreground sm:px-6">
          AgentFlow AI · Phase 1 foundation shell
        </footer>
      </div>
    </div>
  );
}
