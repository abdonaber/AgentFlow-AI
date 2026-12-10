import { CheckCircle2 } from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import type { Section } from '../sections';

/**
 * Designed empty state for a section that is not built yet. Explains what
 * will live here without inventing data, counts or fake records.
 */
export function SectionPage({ section }: { section: Section }) {
  const Icon = section.icon;
  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
      <header className="space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <span className="flex size-11 items-center justify-center rounded-lg bg-primary/15 text-primary">
            <Icon className="size-6" aria-hidden />
          </span>
          <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">{section.label}</h1>
          <Badge variant="warning">{section.status}</Badge>
        </div>
        <p className="text-base text-muted-foreground">{section.description}</p>
      </header>

      <Card>
        <CardHeader>
          <CardTitle>What will be here</CardTitle>
          <CardDescription>
            Planned for the next phase. Until then this section intentionally shows no data —
            there is nothing configured to display.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <ul className="space-y-2.5">
            {section.upcoming.map((item) => (
              <li key={item} className="flex items-start gap-2.5 text-sm">
                <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
                <span>{item}</span>
              </li>
            ))}
          </ul>
          <Button type="button" disabled>
            Not available yet
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
