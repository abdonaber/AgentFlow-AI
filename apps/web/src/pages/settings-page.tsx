import { useEffect, useState } from 'react';
import { Building2, Loader2, PlugZap, User } from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { listProviders } from '../lib/api';
import { useAuth } from '../lib/auth';
import { errorMessage, formatDate, providerLabel } from '../lib/format';
import type { ProviderInfo } from '../lib/types';

/**
 * Settings with real data: the signed-in user, their organizations/roles,
 * and each LLM provider's server-side configuration state. Provider API
 * keys live on the server only and are never shown or stored here.
 */
export function SettingsPage() {
  const { session, switchOrganization } = useAuth();
  const [providers, setProviders] = useState<ProviderInfo[] | null>(null);
  const [providersError, setProvidersError] = useState<string | null>(null);

  const loadProviders = () => {
    setProvidersError(null);
    listProviders()
      .then(setProviders)
      .catch((cause: unknown) => setProvidersError(errorMessage(cause, 'Could not load providers.')));
  };

  useEffect(loadProviders, [session?.organization.id]);

  if (!session) return null;

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
      <header className="space-y-1.5">
        <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">Settings</h1>
        <p className="text-sm text-muted-foreground">
          Your account, organization and LLM provider configuration.
        </p>
      </header>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <User className="size-4 text-primary" aria-hidden />
            Account
          </CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid gap-4 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-muted-foreground">Name</dt>
              <dd className="mt-0.5 font-medium">{session.user.name}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Email</dt>
              <dd className="mt-0.5 break-all font-medium">{session.user.email}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Member since</dt>
              <dd className="mt-0.5 font-medium">{formatDate(session.user.createdAt)}</dd>
            </div>
          </dl>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Building2 className="size-4 text-primary" aria-hidden />
            Organizations
          </CardTitle>
          <CardDescription>
            Agents and conversations are scoped to the active organization.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ul className="space-y-2">
            {session.organizations.map((entry) => {
              const isActive = entry.organization.id === session.organization.id;
              return (
                <li
                  key={entry.organization.id}
                  className="flex flex-wrap items-center gap-2 rounded-md border px-3.5 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{entry.organization.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {entry.organization.slug} · since {formatDate(entry.organization.createdAt)}
                    </p>
                  </div>
                  <Badge variant="outline">{entry.role}</Badge>
                  {isActive ? (
                    <Badge variant="success">Active</Badge>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => switchOrganization(entry.organization.id)}
                    >
                      Switch
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
          <p className="mt-3 text-xs text-muted-foreground">
            Member invitations and role management arrive in a later phase.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <PlugZap className="size-4 text-primary" aria-hidden />
            LLM providers
          </CardTitle>
          <CardDescription>
            API keys are configured on the server through environment variables — they are never
            stored in the browser.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {providers === null && !providersError && (
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" aria-hidden /> Loading providers…
            </p>
          )}
          {providersError && (
            <div className="space-y-2">
              <p role="alert" className="text-sm text-destructive">
                {providersError}
              </p>
              <Button type="button" variant="outline" size="sm" onClick={loadProviders}>
                Retry
              </Button>
            </div>
          )}
          {providers && (
            <ul className="space-y-2">
              {providers.map((provider) => (
                <li key={provider.name} className="rounded-md border px-3.5 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="flex-1 text-sm font-medium">{providerLabel(provider.name)}</p>
                    {provider.configured ? (
                      <Badge variant="success">Configured</Badge>
                    ) : (
                      <Badge variant="warning">Not configured</Badge>
                    )}
                  </div>
                  <p className="mt-1.5 text-xs text-muted-foreground">
                    {provider.models.length > 0
                      ? `Models: ${provider.models.join(', ')}`
                      : 'No models reported.'}
                    {provider.defaultModel ? ` · Default: ${provider.defaultModel}` : ''}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
