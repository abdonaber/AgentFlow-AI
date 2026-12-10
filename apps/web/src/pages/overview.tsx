import { ArrowRight, Sparkles } from 'lucide-react';
import { ApiStatus } from '../components/api-status';
import { Badge } from '../components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { SECTIONS, type SectionId } from '../sections';

interface OverviewProps {
  onNavigate: (section: SectionId) => void;
}

export function Overview({ onNavigate }: OverviewProps) {
  return (
    <div className="mx-auto w-full max-w-6xl space-y-8">
      <header className="space-y-3">
        <Badge variant="secondary">
          <Sparkles aria-hidden />
          Phase 1 · Foundation
        </Badge>
        <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">
          Build agents. Connect tools.{' '}
          <span className="bg-gradient-to-r from-primary to-fuchsia-400 bg-clip-text text-transparent">
            Automate workflows.
          </span>
        </h1>
        <p className="max-w-2xl text-base text-muted-foreground">
          AgentFlow AI is a multi-tenant platform for creating and managing AI agents connected to
          LLMs and external tools — with retrieval-augmented knowledge, memory and workflow
          automation. This console is the foundation shell: the sections below state honestly what
          is ready and what arrives in the next phase.
        </p>
      </header>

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
                      <Badge variant="outline">{section.status}</Badge>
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
        No agents, workflows or documents exist yet — nothing on this page is sample data. Counts
        and activity will appear here once the corresponding features ship and real data exists.
      </p>
    </div>
  );
}
