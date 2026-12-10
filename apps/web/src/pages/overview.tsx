import { useEffect, useState } from 'react';
import { ArrowRight, Bot, PlugZap, Sparkles } from 'lucide-react';
import { ApiStatus } from '../components/api-status';
import { Badge } from '../components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { listAgents, listProviders } from '../lib/api';
import { useAuth } from '../lib/auth';
import { errorMessage } from '../lib/format';
import { SECTIONS, type SectionId } from '../sections';

interface OverviewProps {
  onNavigate: (section: SectionId) => void;
}

interface RealStatus {
  agentsTotal: number | null;
  agentsActive: number | null;
  providersConfigured: number | null;
  providersTotal: number | null;
  error: string | null;
}

/**
 * Overview with real workspace state: signed-in user/organization, live API
 * health, actual agent counts and provider configuration — fetched from the
 * API, never sample data. Sections that are not built yet say so.
 */
export function Overview({ onNavigate }: OverviewProps) {
  const { session } = useAuth();
  const [status, setStatus] = useState<RealStatus>({
    agentsTotal: null,
    agentsActive: null,
    providersConfigured: null,
    providersTotal: null,
    error: null,
  });
  const [loading, setLoading] = useState(true);
  const organizationId = session?.organization.id;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    Promise.allSettled([
      listAgents({ page: 1, limit: 1 }),
      listAgents({ status: 'active', page: 1, limit: 1 }),
      listProviders(),
    ]).then(([all, active, providers]) => {
      if (cancelled) return;
      const failures = [all, active, providers].filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      setStatus({
        agentsTotal: all.status === 'fulfilled' ? all.value.pagination.total : null,
        agentsActive: active.status === 'fulfilled' ? active.value.pagination.total : null,
        providersConfigured:
          providers.status === 'fulfilled'
            ? providers.value.filter((p) => p.configured).length
            : null,
        providersTotal: providers.status === 'fulfilled' ? providers.value.length : null,
        error:
          failures.length > 0
            ? errorMessage(failures[0].reason, 'Some workspace status could not be loaded.')
            : null,
      });
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [organizationId]);

  const stat = (value: number | null) => (loading ? '…' : value === null ? '—' : String(value));

  return (
    <div className="mx-auto w-full max-w-6xl space-y-8">
      <header className="space-y-3">
        <Badge variant="secondary">
          <Sparkles aria-hidden />
          Agents &amp; conversations are live
        </Badge>
        <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">
          Build agents. Connect tools.{' '}
          <span className="bg-gradient-to-r from-primary to-fuchsia-400 bg-clip-text text-transparent">
            Automate workflows.
          </span>
        </h1>
        <p className="max-w-2xl text-base text-muted-foreground">
          {session
            ? `Signed in as ${session.user.name} (${session.role}) in ${session.organization.name}. Create agents, chat with them in real time, and keep every conversation scoped to your organization.`
            : 'AgentFlow AI is a multi-tenant platform for creating and managing AI agents connected to LLMs and external tools.'}
        </p>
      </header>

      <div className="grid gap-4 sm:grid-cols-2">
        <button
          type="button"
          onClick={() => onNavigate('agents')}
          className="group rounded-lg text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Card className="h-full transition-colors group-hover:border-primary/50 group-hover:bg-accent/40">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Bot className="size-4 text-primary" aria-hidden />
                Your agents
              </CardTitle>
              <CardDescription>Real counts from your organization.</CardDescription>
            </CardHeader>
            <CardContent>
              <p className="text-3xl font-bold tracking-tight">{stat(status.agentsTotal)}</p>
              <p className="mt-1 text-sm text-muted-foreground">
                {status.agentsActive === null
                  ? 'Active count unavailable'
                  : `${status.agentsActive} active`}
                {' · '}
                <span className="font-medium text-primary">Manage agents</span>
              </p>
            </CardContent>
          </Card>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('settings')}
          className="group rounded-lg text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Card className="h-full transition-colors group-hover:border-primary/50 group-hover:bg-accent/40">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <PlugZap className="size-4 text-primary" aria-hidden />
                LLM providers
              </CardTitle>
              <CardDescription>Configured server-side; keys never reach the browser.</CardDescription>
            </CardHeader>
            <CardContent>
              <p className="text-3xl font-bold tracking-tight">
                {loading || status.providersConfigured === null
                  ? stat(status.providersConfigured)
                  : `${status.providersConfigured} / ${status.providersTotal ?? '—'}`}
              </p>
              <p className="mt-1 text-sm text-muted-foreground">
                {status.providersConfigured === 0
                  ? 'No provider configured yet — agents cannot reply until one is.'
                  : 'Providers ready to power your agents.'}{' '}
                <span className="font-medium text-primary">View settings</span>
              </p>
            </CardContent>
          </Card>
        </button>
      </div>

      {status.error && (
        <p role="alert" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning">
          Some status could not be loaded: {status.error}
        </p>
      )}

      <ApiStatus />

      <section aria-label="Platform sections" className="space-y-4">
        <h2 className="text-lg font-semibold tracking-tight">Platform sections</h2>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {SECTIONS.filter((section) => section.id !== 'overview').map((section) => {
            const Icon = section.icon;
            return (
              <button
                key={section.id}
                type="button"
                onClick={() => onNavigate(section.id)}
                className="group rounded-lg text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Card className="h-full transition-colors group-hover:border-primary/50 group-hover:bg-accent/40">
                  <CardHeader>
                    <div className="flex items-start justify-between gap-2">
                      <span className="flex size-10 items-center justify-center rounded-md bg-primary/15 text-primary">
                        <Icon className="size-5" aria-hidden />
                      </span>
                      <Badge variant={section.status === 'Available' ? 'success' : 'outline'}>
                        {section.status}
                      </Badge>
                    </div>
                    <CardTitle className="pt-2">{section.label}</CardTitle>
                    <CardDescription>{section.tagline}</CardDescription>
                  </CardHeader>
                  <CardContent>
                    <span className="inline-flex items-center gap-1 text-sm font-medium text-primary">
                      View section
                      <ArrowRight
                        className="size-4 transition-transform group-hover:translate-x-0.5 rtl:-scale-x-100 rtl:group-hover:-translate-x-0.5"
                        aria-hidden
                      />
                    </span>
                  </CardContent>
                </Card>
              </button>
            );
          })}
        </div>
      </section>

      <p className="text-sm text-muted-foreground">
        Counts and statuses above come from the live API. Workflows, Knowledge, Tools and Memory
        are not built yet and show no invented data.
      </p>
    </div>
  );
}
