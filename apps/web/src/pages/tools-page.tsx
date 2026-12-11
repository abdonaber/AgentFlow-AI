import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Loader2, ShieldAlert, Wrench } from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { listTools, setToolEnabled } from '../lib/api';
import { useAuth } from '../lib/auth';
import { errorMessage } from '../lib/format';
import { cn } from '../lib/utils';
import type { ToolInfo } from '../lib/types';

interface ParameterInfo {
  name: string;
  type: string;
  description?: string;
  required: boolean;
}

/** Read the input list out of a tool's JSON Schema, defensively. */
function parameterList(tool: ToolInfo): ParameterInfo[] {
  const properties = tool.parameters?.properties;
  if (!properties || typeof properties !== 'object') return [];
  const required = new Set(
    Array.isArray(tool.parameters.required)
      ? tool.parameters.required.filter((entry): entry is string => typeof entry === 'string')
      : [],
  );
  return Object.entries(properties as Record<string, unknown>).map(([name, schema]) => {
    const record =
      schema && typeof schema === 'object' ? (schema as Record<string, unknown>) : {};
    return {
      name,
      type: typeof record.type === 'string' ? record.type : 'any',
      description: typeof record.description === 'string' ? record.description : undefined,
      required: required.has(name),
    };
  });
}

/**
 * Built-in tools agents can call (Phase 4). Everyone can inspect them;
 * only organization owners/admins can enable or disable a tool for the
 * whole organization (the server enforces this with 403). Which tools an
 * individual agent may use is chosen per agent in the agent form, and
 * sensitive tools always ask the user before each call.
 */
export function ToolsPage() {
  const { session } = useAuth();
  const canManage = session?.role === 'owner' || session?.role === 'admin';

  const [tools, setTools] = useState<ToolInfo[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [busyName, setBusyName] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setTools(await listTools());
    } catch (cause) {
      setLoadError(errorMessage(cause, 'Could not load tools.'));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = async (tool: ToolInfo) => {
    setBusyName(tool.name);
    setToggleError(null);
    try {
      const updated = await setToolEnabled(tool.name, !tool.orgEnabled);
      setTools((current) =>
        current?.map((entry) => (entry.name === updated.name ? updated : entry)) ?? current,
      );
    } catch (cause) {
      setToggleError(
        errorMessage(cause, `Could not ${tool.orgEnabled ? 'disable' : 'enable'} ${tool.title}.`),
      );
    } finally {
      setBusyName(null);
    }
  };

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6">
      <header className="space-y-2">
        <h1 className="flex items-center gap-3 text-2xl font-bold tracking-tight sm:text-3xl">
          <Wrench className="size-7 text-primary" aria-hidden /> Tools
        </h1>
        <p className="text-base text-muted-foreground">
          Built-in tools your agents can call while replying. Enable or disable them for the whole
          organization here, choose which ones each agent may use in the agent form, and approve
          sensitive calls in chat before they run.
        </p>
      </header>

      {!canManage && (
        <p className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          Only organization owners and admins can enable or disable tools. You can still see what
          is available and how each tool is configured.
        </p>
      )}
      {toggleError && (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {toggleError}
        </p>
      )}

      {tools === null && !loadError && (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden /> Loading tools…
        </p>
      )}
      {loadError && (
        <div className="space-y-2">
          <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {loadError}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
            Retry
          </Button>
        </div>
      )}
      {tools !== null && tools.length === 0 && (
        <Card>
          <CardContent className="py-10 text-center">
            <Wrench className="mx-auto size-8 text-muted-foreground" aria-hidden />
            <p className="mt-3 text-sm font-medium">No tools available</p>
            <p className="mt-1 text-sm text-muted-foreground">
              The server reports no built-in tools for this organization yet.
            </p>
          </CardContent>
        </Card>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        {(tools ?? []).map((tool) => {
          const parameters = parameterList(tool);
          const busy = busyName === tool.name;
          return (
            <Card key={tool.name} className="flex flex-col">
              <CardHeader>
                <div className="flex flex-wrap items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <CardTitle className="flex flex-wrap items-center gap-2">
                      {tool.title}
                      <code className="rounded bg-muted px-1.5 py-0.5 text-xs font-normal text-muted-foreground">
                        {tool.name}
                      </code>
                    </CardTitle>
                    <CardDescription className="pt-1">{tool.description}</CardDescription>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-muted-foreground">
                      {tool.orgEnabled ? 'Enabled' : 'Disabled'}
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={tool.orgEnabled}
                      aria-label={`${tool.orgEnabled ? 'Disable' : 'Enable'} ${tool.title} for this organization`}
                      disabled={!canManage || busy}
                      onClick={() => void toggle(tool)}
                      className={cn(
                        'relative h-6 w-11 shrink-0 rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
                        tool.orgEnabled ? 'bg-primary' : 'bg-muted-foreground/40',
                      )}
                    >
                      <span
                        aria-hidden
                        className={cn(
                          'absolute top-0.5 flex size-5 items-center justify-center rounded-full bg-background shadow transition-all',
                          tool.orgEnabled ? 'end-0.5' : 'start-0.5',
                        )}
                      >
                        {busy && <Loader2 className="size-3 animate-spin" aria-hidden />}
                      </span>
                    </button>
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5 pt-2">
                  <Badge variant="secondary">{tool.category}</Badge>
                  {tool.sensitive && (
                    <Badge variant="warning">
                      <ShieldAlert aria-hidden /> Sensitive — approval required
                    </Badge>
                  )}
                  {tool.defaultEnabledForAgent && (
                    <Badge variant="outline">Default for new agents</Badge>
                  )}
                  {tool.configured ? (
                    <Badge variant="success">Configured on server</Badge>
                  ) : (
                    <Badge variant="warning">Not configured on server</Badge>
                  )}
                  <Badge variant="outline">Minimum role: {tool.minRole}</Badge>
                </div>
              </CardHeader>
              <CardContent className="space-y-3 text-sm">
                {!tool.configured && tool.configurationHint && (
                  <p className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-warning">
                    <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                    <span>{tool.configurationHint}</span>
                  </p>
                )}
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    Inputs
                  </p>
                  {parameters.length === 0 ? (
                    <p className="mt-1 text-muted-foreground">No inputs.</p>
                  ) : (
                    <ul className="mt-1 space-y-1">
                      {parameters.map((parameter) => (
                        <li key={parameter.name} className="break-words">
                          <code className="rounded bg-muted px-1 py-0.5 text-xs">{parameter.name}</code>{' '}
                          <span className="text-muted-foreground">
                            {parameter.type}
                            {parameter.required ? ' · required' : ' · optional'}
                            {parameter.description ? ` — ${parameter.description}` : ''}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    Output
                  </p>
                  <p className="mt-1 break-words text-muted-foreground">{tool.outputDescription}</p>
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
