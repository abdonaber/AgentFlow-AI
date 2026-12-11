import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bot,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Pencil,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import { AgentForm } from '../components/agent-form';
import { ChatPanel } from '../components/chat-panel';
import { ConfirmDialog } from '../components/confirm-dialog';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Input, Label, Select } from '../components/ui/input';
import {
  createAgent,
  deleteAgent,
  getAgent,
  listAgents,
  listProviders,
  updateAgent,
} from '../lib/api';
import { errorMessage, formatDate, formatDateTime, providerLabel } from '../lib/format';
import type { Agent, AgentInput, AgentStatus, Pagination, ProviderName } from '../lib/types';

type View =
  | { kind: 'list' }
  | { kind: 'create' }
  | { kind: 'detail'; agentId: string }
  | { kind: 'edit'; agent: Agent };

const PAGE_SIZE = 12;

/**
 * Agents section: searchable/filterable/paginated list, create & edit forms,
 * a detail view, and the conversation panel. All data is real API data.
 */
export function AgentsPage() {
  const [view, setView] = useState<View>({ kind: 'list' });
  const [notice, setNotice] = useState<string | null>(null);

  if (view.kind === 'create') {
    return (
      <div className="mx-auto w-full max-w-3xl space-y-6">
        <BackButton label="Back to agents" onClick={() => setView({ kind: 'list' })} />
        <AgentForm
          onCancel={() => setView({ kind: 'list' })}
          onSubmit={async (input) => {
            const agent = await createAgent(input);
            setNotice(`Agent “${agent.name}” created.`);
            setView({ kind: 'detail', agentId: agent.id });
          }}
        />
      </div>
    );
  }

  if (view.kind === 'edit') {
    return (
      <div className="mx-auto w-full max-w-3xl space-y-6">
        <BackButton
          label={`Back to ${view.agent.name}`}
          onClick={() => setView({ kind: 'detail', agentId: view.agent.id })}
        />
        <AgentForm
          agent={view.agent}
          onCancel={() => setView({ kind: 'detail', agentId: view.agent.id })}
          onSubmit={async (input: AgentInput) => {
            const agent = await updateAgent(view.agent.id, input);
            setNotice(`Agent “${agent.name}” updated.`);
            setView({ kind: 'detail', agentId: agent.id });
          }}
        />
      </div>
    );
  }

  if (view.kind === 'detail') {
    return (
      <AgentDetail
        agentId={view.agentId}
        notice={notice}
        onDismissNotice={() => setNotice(null)}
        onBack={() => setView({ kind: 'list' })}
        onEdit={(agent) => setView({ kind: 'edit', agent })}
        onDeleted={(name) => {
          setNotice(`Agent “${name}” deleted.`);
          setView({ kind: 'list' });
        }}
      />
    );
  }

  return (
    <AgentList
      notice={notice}
      onDismissNotice={() => setNotice(null)}
      onCreate={() => setView({ kind: 'create' })}
      onOpen={(agentId) => setView({ kind: 'detail', agentId })}
    />
  );
}

function BackButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button type="button" variant="ghost" size="sm" onClick={onClick} className="-ms-2">
      <ArrowLeft className="rtl:-scale-x-100" aria-hidden />
      {label}
    </Button>
  );
}

function Notice({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  return (
    <p
      role="status"
      className="flex items-center gap-2 rounded-md border border-success/40 bg-success/10 px-3 py-2 text-sm text-success"
    >
      <CheckCircle2 className="size-4 shrink-0" aria-hidden />
      <span className="flex-1">{message}</span>
      <button type="button" onClick={onDismiss} className="font-medium underline-offset-2 hover:underline">
        Dismiss
      </button>
    </p>
  );
}

/* --------------------------------------------------------------------- list */

function AgentList({
  notice,
  onDismissNotice,
  onCreate,
  onOpen,
}: {
  notice: string | null;
  onDismissNotice: () => void;
  onCreate: () => void;
  onOpen: (agentId: string) => void;
}) {
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<'' | AgentStatus>('');
  const [provider, setProvider] = useState<'' | ProviderName>('');
  const [page, setPage] = useState(1);

  const [agents, setAgents] = useState<Agent[]>([]);
  const [pagination, setPagination] = useState<Pagination | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);

  // Debounce the search box so typing does not fire a request per keystroke.
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearch(searchInput.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const load = useCallback(async () => {
    const requestId = ++requestRef.current;
    setState('loading');
    try {
      const result = await listAgents({
        search: search || undefined,
        status: status || undefined,
        provider: provider || undefined,
        page,
        limit: PAGE_SIZE,
      });
      if (requestRef.current !== requestId) return;
      setAgents(result.items);
      setPagination(result.pagination);
      setState('ready');
      setError(null);
    } catch (cause) {
      if (requestRef.current !== requestId) return;
      setState('error');
      setError(errorMessage(cause, 'Could not load agents.'));
    }
  }, [search, status, provider, page]);

  useEffect(() => {
    void load();
  }, [load]);

  const hasFilters = Boolean(search || status || provider);

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <header className="flex flex-wrap items-start gap-3">
        <div className="space-y-1.5">
          <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">Agents</h1>
          <p className="max-w-2xl text-sm text-muted-foreground">
            Create agents, tune their provider, model and instructions, and chat with them.
            Agents belong to your organization only.
          </p>
        </div>
        <Button type="button" className="ms-auto" onClick={onCreate}>
          <Plus aria-hidden />
          New agent
        </Button>
      </header>

      {notice && <Notice message={notice} onDismiss={onDismissNotice} />}

      <div className="grid gap-3 sm:grid-cols-[1fr_auto_auto]">
        <div className="relative">
          <Search
            className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Label htmlFor="agent-search" className="sr-only">
            Search agents
          </Label>
          <Input
            id="agent-search"
            type="search"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search agents by name or description…"
            className="ps-9"
          />
        </div>
        <div>
          <Label htmlFor="agent-status-filter" className="sr-only">
            Filter by status
          </Label>
          <Select
            id="agent-status-filter"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value as '' | AgentStatus);
              setPage(1);
            }}
          >
            <option value="">All statuses</option>
            <option value="active">Active</option>
            <option value="disabled">Disabled</option>
          </Select>
        </div>
        <div>
          <Label htmlFor="agent-provider-filter" className="sr-only">
            Filter by provider
          </Label>
          <Select
            id="agent-provider-filter"
            value={provider}
            onChange={(e) => {
              setProvider(e.target.value as '' | ProviderName);
              setPage(1);
            }}
          >
            <option value="">All providers</option>
            <option value="anthropic">{providerLabel('anthropic')}</option>
            <option value="openai">{providerLabel('openai')}</option>
            <option value="google">{providerLabel('google')}</option>
          </Select>
        </div>
      </div>

      {state === 'loading' && (
        <p role="status" className="flex items-center gap-2 py-10 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden /> Loading agents…
        </p>
      )}

      {state === 'error' && (
        <Card>
          <CardContent className="space-y-3 py-8 text-center">
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
            <Button type="button" variant="outline" onClick={() => void load()}>
              Retry
            </Button>
          </CardContent>
        </Card>
      )}

      {state === 'ready' && agents.length === 0 && (
        <Card>
          <CardContent className="py-10 text-center">
            <Bot className="mx-auto size-8 text-muted-foreground" aria-hidden />
            <p className="mt-3 font-medium">
              {hasFilters ? 'No agents match your filters' : 'No agents yet'}
            </p>
            <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">
              {hasFilters
                ? 'Try a different search or clear the status/provider filters.'
                : 'Create your first agent to start chatting with it.'}
            </p>
            {!hasFilters && (
              <Button type="button" className="mt-4" onClick={onCreate}>
                <Plus aria-hidden />
                Create your first agent
              </Button>
            )}
          </CardContent>
        </Card>
      )}

      {state === 'ready' && agents.length > 0 && (
        <>
          <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {agents.map((agent) => (
              <li key={agent.id}>
                <button
                  type="button"
                  onClick={() => onOpen(agent.id)}
                  className="group block h-full w-full rounded-lg text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Card className="h-full transition-colors group-hover:border-primary/50 group-hover:bg-accent/40">
                    <CardHeader>
                      <div className="flex items-start justify-between gap-2">
                        <span className="flex size-10 items-center justify-center rounded-md bg-primary/15 text-primary">
                          <Bot className="size-5" aria-hidden />
                        </span>
                        <Badge variant={agent.status === 'active' ? 'success' : 'warning'}>
                          {agent.status === 'active' ? 'Active' : 'Disabled'}
                        </Badge>
                      </div>
                      <CardTitle className="pt-2">{agent.name}</CardTitle>
                      <CardDescription className="line-clamp-2">
                        {agent.description || 'No description.'}
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-1 text-xs text-muted-foreground">
                      <p>
                        {providerLabel(agent.provider)} · {agent.model}
                      </p>
                      <p>Created {formatDate(agent.createdAt)}</p>
                    </CardContent>
                  </Card>
                </button>
              </li>
            ))}
          </ul>

          {pagination && pagination.totalPages > 1 && (
            <nav aria-label="Agents pagination" className="flex items-center justify-between gap-3">
              <p className="text-sm text-muted-foreground">
                Page {pagination.page} of {pagination.totalPages} · {pagination.total} agent
                {pagination.total === 1 ? '' : 's'}
              </p>
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={page <= 1}
                  onClick={() => setPage((current) => Math.max(1, current - 1))}
                >
                  <ChevronLeft className="rtl:-scale-x-100" aria-hidden />
                  Previous
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={page >= pagination.totalPages}
                  onClick={() => setPage((current) => current + 1)}
                >
                  Next
                  <ChevronRight className="rtl:-scale-x-100" aria-hidden />
                </Button>
              </div>
            </nav>
          )}
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------- detail */

function AgentDetail({
  agentId,
  notice,
  onDismissNotice,
  onBack,
  onEdit,
  onDeleted,
}: {
  agentId: string;
  notice: string | null;
  onDismissNotice: () => void;
  onBack: () => void;
  onEdit: (agent: Agent) => void;
  onDeleted: (name: string) => void;
}) {
  const [agent, setAgent] = useState<Agent | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [providerConfigured, setProviderConfigured] = useState<boolean | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setState('loading');
    try {
      const loaded = await getAgent(agentId);
      setAgent(loaded);
      setState('ready');
      setError(null);
      // Provider configuration is advisory for the chat panel; a failure to
      // load it must not block viewing the agent.
      listProviders()
        .then((providers) => {
          const info = providers.find((p) => p.name === loaded.provider);
          setProviderConfigured(info ? info.configured : null);
        })
        .catch(() => setProviderConfigured(null));
    } catch (cause) {
      setState('error');
      setError(errorMessage(cause, 'Could not load this agent.'));
    }
  }, [agentId]);

  useEffect(() => {
    void load();
  }, [load]);

  const confirmDelete = async () => {
    if (!agent) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteAgent(agent.id);
      onDeleted(agent.name);
    } catch (cause) {
      setDeleteError(errorMessage(cause, 'Could not delete the agent.'));
      setDeleting(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <BackButton label="Back to agents" onClick={onBack} />
      {notice && <Notice message={notice} onDismiss={onDismissNotice} />}

      {state === 'loading' && (
        <p role="status" className="flex items-center gap-2 py-10 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden /> Loading agent…
        </p>
      )}
      {state === 'error' && (
        <Card>
          <CardContent className="space-y-3 py-8 text-center">
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
            <Button type="button" variant="outline" onClick={() => void load()}>
              Retry
            </Button>
          </CardContent>
        </Card>
      )}

      {state === 'ready' && agent && (
        <>
          <header className="flex flex-wrap items-start gap-3">
            <span className="flex size-12 items-center justify-center rounded-lg bg-primary/15 text-primary">
              <Bot className="size-6" aria-hidden />
            </span>
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-2xl font-bold tracking-tight">{agent.name}</h1>
                <Badge variant={agent.status === 'active' ? 'success' : 'warning'}>
                  {agent.status === 'active' ? 'Active' : 'Disabled'}
                </Badge>
                {providerConfigured === true && <Badge variant="outline">Provider configured</Badge>}
                {providerConfigured === false && (
                  <Badge variant="warning">Provider not configured</Badge>
                )}
              </div>
              <p className="text-sm text-muted-foreground">
                {agent.description || 'No description.'}
              </p>
            </div>
            <div className="flex gap-2">
              <Button type="button" variant="outline" onClick={() => onEdit(agent)}>
                <Pencil aria-hidden />
                Edit
              </Button>
              <Button
                type="button"
                variant="destructive"
                onClick={() => {
                  setDeleteError(null);
                  setConfirmingDelete(true);
                }}
              >
                <Trash2 aria-hidden />
                Delete
              </Button>
            </div>
          </header>

          <Card>
            <CardHeader>
              <CardTitle>Configuration</CardTitle>
              <CardDescription>
                Created {formatDateTime(agent.createdAt)} · Updated {formatDateTime(agent.updatedAt)}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <dl className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <dt className="text-muted-foreground">Provider</dt>
                  <dd className="mt-0.5 font-medium">{providerLabel(agent.provider)}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Model</dt>
                  <dd className="mt-0.5 break-all font-medium">{agent.model}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Temperature</dt>
                  <dd className="mt-0.5 font-medium">{agent.temperature}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Max output tokens</dt>
                  <dd className="mt-0.5 font-medium">{agent.maxOutputTokens.toLocaleString()}</dd>
                </div>
              </dl>
              <div>
                <h3 className="text-sm font-medium">Instructions</h3>
                <p className="mt-1.5 whitespace-pre-wrap rounded-md bg-muted/60 px-3.5 py-3 text-sm leading-relaxed">
                  {agent.instructions}
                </p>
              </div>
              {agent.metadata && Object.keys(agent.metadata).length > 0 && (
                <div>
                  <h3 className="text-sm font-medium">Metadata</h3>
                  <pre className="mt-1.5 overflow-x-auto rounded-md bg-muted/60 px-3.5 py-3 text-xs">
                    {JSON.stringify(agent.metadata, null, 2)}
                  </pre>
                </div>
              )}
            </CardContent>
          </Card>

          <ChatPanel agent={agent} providerConfigured={providerConfigured} />

          {confirmingDelete && (
            <ConfirmDialog
              title={`Delete “${agent.name}”?`}
              description="The agent and all of its conversations will be permanently deleted. This cannot be undone."
              confirmLabel="Delete agent"
              busy={deleting}
              error={deleteError}
              onConfirm={() => void confirmDelete()}
              onCancel={() => setConfirmingDelete(false)}
            />
          )}
        </>
      )}
    </div>
  );
}
