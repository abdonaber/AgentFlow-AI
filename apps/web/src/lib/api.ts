import type {
  Agent,
  AgentInput,
  AgentListParams,
  AuthResult,
  Conversation,
  ConversationDetail,
  KnowledgeBase,
  KnowledgeDocument,
  MemoryEntry,
  MeResult,
  Message,
  OrganizationMembership,
  Paginated,
  ProviderInfo,
  Session,
  StreamDone,
  ToolCallRecord,
  ToolInfo,
  TriggerEventRecord,
  TriggerJob,
  WebhookSecretOnce,
  Workflow,
  WorkflowDefinition,
  WorkflowExecution,
  WorkflowTrigger,
  WorkflowValidationIssue,
} from './types';

/**
 * Organized API client for the AgentFlow console.
 *
 * - Session (access/refresh tokens, user, active organization) persists in
 *   localStorage so a page reload keeps the user signed in.
 * - Every tenant request carries `Authorization: Bearer …` and
 *   `X-Organization-Id: …`.
 * - A 401 triggers exactly one refresh-token rotation and one retry of the
 *   original request; concurrent 401s share a single in-flight refresh. If
 *   the refresh itself fails, the session is cleared and subscribers (the
 *   auth context) are notified so the UI returns to the sign-in screen.
 * - Server errors use the envelope `{ error: { code, message, details? } }`
 *   and surface as {@link ApiError} with a human-readable message.
 * - Message streaming uses fetch + ReadableStream (EventSource cannot send
 *   authorization headers) and parses Server-Sent Events incrementally.
 */

const SESSION_KEY = 'agentflow.session.v1';
const API_BASE = '/api/v1';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  /** Present on streaming errors when the server persisted a partial reply. */
  assistantMessage?: Message;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/* ------------------------------------------------------------------ session */

let session: Session | null = loadSession();
const listeners = new Set<(next: Session | null) => void>();

function loadSession(): Session | null {
  try {
    const raw = window.localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Session>;
    if (
      typeof parsed.accessToken !== 'string' ||
      typeof parsed.refreshToken !== 'string' ||
      !parsed.user ||
      !parsed.organization
    ) {
      return null;
    }
    return {
      accessToken: parsed.accessToken,
      refreshToken: parsed.refreshToken,
      user: parsed.user,
      organization: parsed.organization,
      role: parsed.role ?? 'member',
      organizations:
        parsed.organizations && parsed.organizations.length > 0
          ? parsed.organizations
          : [{ organization: parsed.organization, role: parsed.role ?? 'member' }],
    };
  } catch {
    return null;
  }
}

export function getSession(): Session | null {
  return session;
}

export function setSession(next: Session | null): void {
  session = next;
  try {
    if (next) window.localStorage.setItem(SESSION_KEY, JSON.stringify(next));
    else window.localStorage.removeItem(SESSION_KEY);
  } catch {
    // Storage may be unavailable (private mode quotas); the in-memory
    // session still works for this page load.
  }
  for (const listener of listeners) listener(next);
}

export function subscribeSession(listener: (next: Session | null) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function sessionFromAuth(result: AuthResult): Session {
  return {
    accessToken: result.tokens.accessToken,
    refreshToken: result.tokens.refreshToken,
    user: result.user,
    organization: result.organization,
    role: result.role,
    organizations: [{ organization: result.organization, role: result.role }],
  };
}

/* ------------------------------------------------------------------ helpers */

async function parseError(response: Response): Promise<ApiError> {
  let code = 'HTTP_ERROR';
  let message = `Request failed (${response.status})`;
  let details: unknown;
  try {
    const body: unknown = await response.json();
    if (body && typeof body === 'object' && 'error' in body) {
      const error = (body as { error: unknown }).error;
      if (error && typeof error === 'object') {
        const record = error as Record<string, unknown>;
        if (typeof record.code === 'string') code = record.code;
        if (typeof record.message === 'string' && record.message) message = record.message;
        details = record.details;
      }
    }
  } catch {
    // Non-JSON error body: keep the generic message above.
  }
  if (response.status === 401 && code === 'HTTP_ERROR') {
    message = 'Your session has expired. Please sign in again.';
  }
  return new ApiError(response.status, code, message, details);
}

function networkError(cause: unknown): ApiError {
  if (cause instanceof ApiError) return cause;
  return new ApiError(
    0,
    'NETWORK_ERROR',
    'Could not reach the AgentFlow API. Check that the server is running, then try again.',
  );
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  /** Raw bytes body (document upload) with explicit headers. */
  rawBody?: ArrayBuffer;
  extraHeaders?: Record<string, string>;
  /** Send Authorization + X-Organization-Id and allow the 401 refresh retry. */
  authenticated?: boolean;
  signal?: AbortSignal;
}

let refreshInFlight: Promise<boolean> | null = null;

/** Rotate the refresh token once; concurrent callers share the attempt. */
function refreshSession(): Promise<boolean> {
  if (refreshInFlight) return refreshInFlight;
  const current = session;
  if (!current) return Promise.resolve(false);
  refreshInFlight = (async () => {
    try {
      const response = await fetch(`${API_BASE}/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: current.refreshToken }),
      });
      if (!response.ok) throw await parseError(response);
      const body = (await response.json()) as {
        data: { tokens: { accessToken: string; refreshToken: string } };
      };
      // Only apply if the session was not replaced/cleared meanwhile.
      if (session && session.refreshToken === current.refreshToken) {
        setSession({
          ...session,
          accessToken: body.data.tokens.accessToken,
          refreshToken: body.data.tokens.refreshToken,
        });
      }
      return true;
    } catch {
      if (session && session.refreshToken === current.refreshToken) setSession(null);
      return false;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

function buildHeaders(authenticated: boolean, hasBody: boolean): Headers {
  const headers = new Headers();
  if (hasBody) headers.set('Content-Type', 'application/json');
  if (authenticated && session) {
    headers.set('Authorization', `Bearer ${session.accessToken}`);
    headers.set('X-Organization-Id', session.organization.id);
  }
  return headers;
}

async function rawFetch(path: string, options: RequestOptions): Promise<Response> {
  const authenticated = options.authenticated ?? true;
  const attempt = () => {
    const headers = buildHeaders(authenticated, options.body !== undefined);
    for (const [name, value] of Object.entries(options.extraHeaders ?? {})) headers.set(name, value);
    return fetch(`${API_BASE}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.rawBody ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined),
      signal: options.signal,
    });
  };
  let response: Response;
  try {
    response = await attempt();
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
    throw networkError(cause);
  }
  if (response.status === 401 && authenticated && session) {
    // One refresh + one retry, never a loop.
    const refreshed = await refreshSession();
    if (refreshed) {
      try {
        response = await attempt();
      } catch (cause) {
        if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
        throw networkError(cause);
      }
    }
  }
  return response;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const response = await rawFetch(path, options);
  if (!response.ok) throw await parseError(response);
  if (response.status === 204) return undefined as T;
  const body = (await response.json()) as { data: T };
  return body.data;
}

function queryString(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : '';
}

/* --------------------------------------------------------------------- auth */

export async function login(email: string, password: string): Promise<Session> {
  const result = await request<AuthResult>('/auth/login', {
    method: 'POST',
    body: { email, password },
    authenticated: false,
  });
  const next = sessionFromAuth(result);
  setSession(next);
  return next;
}

export async function register(input: {
  name: string;
  email: string;
  password: string;
  organizationName: string;
}): Promise<Session> {
  const result = await request<AuthResult>('/auth/register', {
    method: 'POST',
    body: input,
    authenticated: false,
  });
  const next = sessionFromAuth(result);
  setSession(next);
  return next;
}

export async function logout(): Promise<void> {
  const current = session;
  setSession(null);
  if (!current) return;
  try {
    await fetch(`${API_BASE}/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: current.refreshToken }),
    });
  } catch {
    // The local session is already cleared; server revocation is best-effort.
  }
}

export function fetchMe(): Promise<MeResult> {
  return request<MeResult>('/me');
}

export function fetchOrganizations(): Promise<OrganizationMembership[]> {
  return request<OrganizationMembership[]>('/organizations');
}

/** Merge a /me result into the stored session, keeping the active org if valid. */
export function applyMe(me: MeResult): Session | null {
  if (!session) return null;
  const active =
    me.organizations.find((entry) => entry.organization.id === session!.organization.id) ??
    me.organizations[0];
  if (!active) {
    setSession(null);
    return null;
  }
  const next: Session = {
    ...session,
    user: me.user,
    organization: active.organization,
    role: active.role,
    organizations: me.organizations,
  };
  setSession(next);
  return next;
}

export function switchOrganization(organizationId: string): void {
  if (!session) return;
  const entry = session.organizations.find((o) => o.organization.id === organizationId);
  if (!entry || entry.organization.id === session.organization.id) return;
  setSession({ ...session, organization: entry.organization, role: entry.role });
}

/* ------------------------------------------------------------------- agents */

export function listAgents(params: AgentListParams = {}): Promise<Paginated<Agent>> {
  return request<Paginated<Agent>>(
    `/agents${queryString({
      search: params.search,
      status: params.status,
      provider: params.provider,
      page: params.page,
      limit: params.limit,
    })}`,
  );
}

export function getAgent(id: string): Promise<Agent> {
  return request<Agent>(`/agents/${encodeURIComponent(id)}`);
}

export function createAgent(input: AgentInput): Promise<Agent> {
  return request<Agent>('/agents', { method: 'POST', body: input });
}

export function updateAgent(id: string, input: Partial<AgentInput>): Promise<Agent> {
  return request<Agent>(`/agents/${encodeURIComponent(id)}`, { method: 'PATCH', body: input });
}

export function deleteAgent(id: string): Promise<void> {
  return request<void>(`/agents/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function listProviders(): Promise<ProviderInfo[]> {
  const data = await request<{ providers: ProviderInfo[] }>('/providers');
  return data.providers;
}

/* ------------------------------------------------------------- conversations */

export function listConversations(
  agentId: string,
  page = 1,
  limit = 20,
): Promise<Paginated<Conversation>> {
  return request<Paginated<Conversation>>(
    `/agents/${encodeURIComponent(agentId)}/conversations${queryString({ page, limit })}`,
  );
}

export function createConversation(agentId: string, title?: string): Promise<Conversation> {
  return request<Conversation>(`/agents/${encodeURIComponent(agentId)}/conversations`, {
    method: 'POST',
    body: title ? { title } : {},
  });
}

export function getConversation(id: string): Promise<ConversationDetail> {
  return request<ConversationDetail>(`/conversations/${encodeURIComponent(id)}`);
}

export function deleteConversation(id: string): Promise<void> {
  return request<void>(`/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/* ---------------------------------------------------------------- streaming */

interface SseEvent {
  event: string;
  data: string;
}

/** Parse one SSE block (`event:` / `data:` lines) — comments are ignored. */
function parseSseBlock(block: string): SseEvent | null {
  let event = 'message';
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'data') dataLines.push(value);
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join('\n') };
}

export interface StreamHandlers {
  onToken: (delta: string) => void;
  /** Live tool-call records as the agent invokes tools (Phase 4). */
  onToolCall?: (toolCall: ToolCallRecord) => void;
  signal?: AbortSignal;
}

/**
 * POST a message and consume the SSE reply incrementally:
 * `token {delta}` and `tool_call {toolCall}` events stream in, then a
 * terminal `done {userMessage, assistantMessage}`, `approval_required
 * {approval, userMessage, assistantMessage}` (a sensitive tool call paused
 * for the user's decision — resolves like `done`, with `approval` set), or
 * `error {code, message, assistantMessage?}`. Aborting `signal` cancels the
 * fetch (Stop button / leaving the conversation) and rejects with an
 * AbortError.
 */
export async function streamMessage(
  conversationId: string,
  content: string,
  handlers: StreamHandlers,
): Promise<StreamDone> {
  const response = await rawFetch(
    `/conversations/${encodeURIComponent(conversationId)}/messages/stream`,
    { method: 'POST', body: { content }, signal: handlers.signal },
  );
  if (!response.ok) throw await parseError(response);
  if (!response.body) {
    throw new ApiError(0, 'STREAM_UNSUPPORTED', 'Streaming is not supported by this browser.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let done: StreamDone | null = null;
  let terminal = false;

  const handle = (block: string) => {
    const parsed = parseSseBlock(block);
    if (!parsed) return;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(parsed.data) as Record<string, unknown>;
    } catch {
      return; // Ignore malformed frames rather than killing the stream.
    }
    if (parsed.event === 'token') {
      if (typeof payload.delta === 'string') handlers.onToken(payload.delta);
    } else if (parsed.event === 'tool_call') {
      if (payload.toolCall && typeof payload.toolCall === 'object') {
        handlers.onToolCall?.(payload.toolCall as ToolCallRecord);
      }
    } else if (parsed.event === 'done' || parsed.event === 'approval_required') {
      // approval_required is terminal too: the reply is paused until the
      // user decides via decideToolApproval, so resolve — never error.
      done = payload as unknown as StreamDone;
      terminal = true;
    } else if (parsed.event === 'error') {
      const error = new ApiError(
        0,
        typeof payload.code === 'string' ? payload.code : 'STREAM_ERROR',
        typeof payload.message === 'string'
          ? payload.message
          : 'The agent could not finish this reply.',
      );
      if (payload.assistantMessage) {
        error.assistantMessage = payload.assistantMessage as Message;
      }
      throw error;
    }
  };

  try {
    for (;;) {
      const { value, done: finished } = await reader.read();
      if (finished) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.search(/\r?\n\r?\n/);
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary);
        const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)![0];
        buffer = buffer.slice(boundary + separator.length);
        handle(block);
        if (terminal) break;
        boundary = buffer.search(/\r?\n\r?\n/);
      }
      if (terminal) {
        // Terminal event received; don't wait for the server to close.
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    buffer += decoder.decode();
    if (!terminal && buffer.trim()) handle(buffer);
  } catch (cause) {
    // Make sure the underlying connection is torn down on error/abort.
    await reader.cancel().catch(() => undefined);
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
    throw networkError(cause);
  }

  if (!done) {
    throw new ApiError(
      0,
      'STREAM_INCOMPLETE',
      'The connection ended before the agent finished replying.',
    );
  }
  return done;
}

/* ------------------------------------------------------ memory + RAG (Phase 3) */

export async function listMemories(agentId: string): Promise<MemoryEntry[]> {
  const data = await request<{ items: MemoryEntry[] }>(
    `/agents/${encodeURIComponent(agentId)}/memories`);
  return data.items;
}

export function createMemory(agentId: string, content: string): Promise<MemoryEntry> {
  return request<MemoryEntry>(`/agents/${encodeURIComponent(agentId)}/memories`, {
    method: 'POST', body: { content },
  });
}

export function deleteMemory(agentId: string, memoryId: string): Promise<void> {
  return request<void>(
    `/agents/${encodeURIComponent(agentId)}/memories/${encodeURIComponent(memoryId)}`,
    { method: 'DELETE' });
}

export function listKnowledgeBases(page = 1, limit = 50): Promise<Paginated<KnowledgeBase>> {
  return request<Paginated<KnowledgeBase>>(`/knowledge-bases${queryString({ page, limit })}`);
}

export function createKnowledgeBase(input: { name: string; description: string }): Promise<KnowledgeBase> {
  return request<KnowledgeBase>('/knowledge-bases', { method: 'POST', body: input });
}

export function updateKnowledgeBase(
  id: string, input: { name?: string; description?: string },
): Promise<KnowledgeBase> {
  return request<KnowledgeBase>(`/knowledge-bases/${encodeURIComponent(id)}`, {
    method: 'PATCH', body: input,
  });
}

export function deleteKnowledgeBase(id: string): Promise<void> {
  return request<void>(`/knowledge-bases/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function listDocuments(
  knowledgeBaseId: string, page = 1, limit = 50,
): Promise<Paginated<KnowledgeDocument>> {
  return request<Paginated<KnowledgeDocument>>(
    `/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}/documents${queryString({ page, limit })}`);
}

/** Upload raw file bytes; the server validates type by magic bytes. */
export async function uploadDocument(
  knowledgeBaseId: string, file: File,
): Promise<KnowledgeDocument> {
  return request<KnowledgeDocument>(
    `/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}/documents`,
    {
      method: 'POST',
      rawBody: await file.arrayBuffer(),
      extraHeaders: {
        'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent(file.name),
      },
    });
}

export function reprocessDocument(
  knowledgeBaseId: string, documentId: string,
): Promise<KnowledgeDocument> {
  return request<KnowledgeDocument>(
    `/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}/documents/${encodeURIComponent(documentId)}/reprocess`,
    { method: 'POST', body: {} });
}

export function deleteDocument(knowledgeBaseId: string, documentId: string): Promise<void> {
  return request<void>(
    `/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}/documents/${encodeURIComponent(documentId)}`,
    { method: 'DELETE' });
}

/* ------------------------------------------------------ tool calling (Phase 4) */

export async function listTools(): Promise<ToolInfo[]> {
  const data = await request<{ items: ToolInfo[] }>('/tools');
  return data.items;
}

/** Enable/disable a tool for the whole organization (admins only; 403 else). */
export function setToolEnabled(name: string, enabled: boolean): Promise<ToolInfo> {
  return request<ToolInfo>(`/tools/${encodeURIComponent(name)}`, {
    method: 'PATCH',
    body: { enabled },
  });
}

/**
 * Approve or reject a paused sensitive tool call. Resolves with the updated
 * messages; `approval` is set again if another sensitive call needs a
 * decision right away.
 */
export function decideToolApproval(
  conversationId: string,
  approvalId: string,
  decision: 'approve' | 'reject',
): Promise<StreamDone> {
  return request<StreamDone>(
    `/conversations/${encodeURIComponent(conversationId)}/tool-approvals/${encodeURIComponent(approvalId)}`,
    { method: 'POST', body: { decision } },
  );
}

/* ------------------------------------------------- workflows (Phase 5) */

export function listWorkflows(page = 1, limit = 50): Promise<Paginated<Workflow>> {
  return request<Paginated<Workflow>>(`/workflows?page=${page}&limit=${limit}`);
}
export function createWorkflow(input: {
  name: string; description: string; definition: WorkflowDefinition;
}): Promise<Workflow> {
  return request<Workflow>('/workflows', { method: 'POST', body: input });
}
export function updateWorkflow(id: string, input: {
  name?: string; description?: string; definition?: WorkflowDefinition;
}): Promise<Workflow> {
  return request<Workflow>(`/workflows/${encodeURIComponent(id)}`, {
    method: 'PATCH', body: input,
  });
}
export function deleteWorkflow(id: string): Promise<void> {
  return request<void>(`/workflows/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
export function validateWorkflow(
  definition: WorkflowDefinition,
): Promise<{ valid: boolean; issues: WorkflowValidationIssue[] }> {
  return request('/workflows/validate', { method: 'POST', body: { definition } });
}
export function runWorkflow(id: string, input: string): Promise<WorkflowExecution> {
  return request<WorkflowExecution>(`/workflows/${encodeURIComponent(id)}/run`, {
    method: 'POST', body: { input },
  });
}
export function listWorkflowExecutions(
  workflowId: string, page = 1, limit = 20,
): Promise<Paginated<WorkflowExecution>> {
  return request(`/workflows/${encodeURIComponent(workflowId)}/executions?page=${page}&limit=${limit}`);
}
export function getWorkflowExecution(id: string): Promise<WorkflowExecution> {
  return request<WorkflowExecution>(`/workflow-executions/${encodeURIComponent(id)}`);
}
export function cancelWorkflowExecution(id: string): Promise<WorkflowExecution> {
  return request<WorkflowExecution>(`/workflow-executions/${encodeURIComponent(id)}/cancel`, {
    method: 'POST', body: {},
  });
}
export function decideWorkflowApproval(
  id: string, approvalId: string, decision: 'approve' | 'reject',
): Promise<WorkflowExecution> {
  return request<WorkflowExecution>(`/workflow-executions/${encodeURIComponent(id)}/approval`, {
    method: 'POST', body: { approvalId, decision },
  });
}
export function rerunWorkflowExecution(
  id: string, confirmSensitive: boolean,
): Promise<WorkflowExecution> {
  return request<WorkflowExecution>(`/workflow-executions/${encodeURIComponent(id)}/rerun`, {
    method: 'POST', body: { confirmSensitive },
  });
}

/**
 * Execution monitor over SSE (fetch + ReadableStream, like chat streaming):
 * the server emits a full execution snapshot on every change and closes
 * at a terminal state. Aborting `signal` stops watching (not the run).
 */
export async function streamWorkflowExecution(
  id: string,
  onExecution: (execution: WorkflowExecution) => void,
  signal?: AbortSignal,
): Promise<void> {
  const response = await rawFetch(
    `/workflow-executions/${encodeURIComponent(id)}/events`, { signal });
  if (!response.ok) throw await parseError(response);
  if (!response.body) {
    throw new ApiError(0, 'STREAM_UNSUPPORTED', 'Streaming is not supported by this browser.');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.search(/\r?\n\r?\n/);
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary);
        const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)![0];
        buffer = buffer.slice(boundary + separator.length);
        const parsed = parseSseBlock(block);
        if (parsed?.event === 'execution') {
          try { onExecution(JSON.parse(parsed.data) as WorkflowExecution); } catch { /* ignore */ }
        }
        boundary = buffer.search(/\r?\n\r?\n/);
      }
    }
  } catch (cause) {
    await reader.cancel().catch(() => undefined);
    if (cause instanceof DOMException && cause.name === 'AbortError') return;
    throw networkError(cause);
  }
}

/* ------------------------------------------------- triggers (Phase 6) */

export interface CreateTriggerInput {
  workflowId: string;
  name: string;
  type: WorkflowTrigger['type'];
  enabled?: boolean;
  input?: string;
  concurrencyPolicy?: WorkflowTrigger['concurrencyPolicy'];
  maxAttempts?: number;
  cronExpression?: string;
  timeZone?: string;
  eventType?: string;
  sourceWorkflowId?: string;
}
export function listTriggers(page = 1, limit = 50): Promise<Paginated<WorkflowTrigger>> {
  return request<Paginated<WorkflowTrigger>>(`/triggers?page=${page}&limit=${limit}`);
}
export function createTrigger(
  input: CreateTriggerInput,
): Promise<{ trigger: WorkflowTrigger; webhook?: WebhookSecretOnce }> {
  return request('/triggers', { method: 'POST', body: input });
}
export function updateTrigger(
  id: string, input: Partial<Omit<CreateTriggerInput, 'workflowId' | 'type'>>,
): Promise<WorkflowTrigger> {
  return request<WorkflowTrigger>(`/triggers/${encodeURIComponent(id)}`, {
    method: 'PATCH', body: input,
  });
}
export function deleteTrigger(id: string): Promise<void> {
  return request<void>(`/triggers/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
export function fireTrigger(id: string, input?: string): Promise<TriggerJob> {
  return request<TriggerJob>(`/triggers/${encodeURIComponent(id)}/fire`, {
    method: 'POST', body: { input },
  });
}
export function rotateWebhookSecret(id: string): Promise<WebhookSecretOnce> {
  return request<WebhookSecretOnce>(
    `/triggers/${encodeURIComponent(id)}/rotate-webhook-secret`,
    { method: 'POST', body: {} });
}
export function listTriggerJobs(
  triggerId: string, page = 1, limit = 20,
): Promise<Paginated<TriggerJob>> {
  return request(`/triggers/${encodeURIComponent(triggerId)}/jobs?page=${page}&limit=${limit}`);
}
export function retryTriggerJob(id: string): Promise<TriggerJob> {
  return request<TriggerJob>(`/trigger-jobs/${encodeURIComponent(id)}/retry`, {
    method: 'POST', body: {},
  });
}
export function cancelTriggerJob(id: string): Promise<TriggerJob> {
  return request<TriggerJob>(`/trigger-jobs/${encodeURIComponent(id)}/cancel`, {
    method: 'POST', body: {},
  });
}
export function listTriggerEvents(page = 1, limit = 20): Promise<Paginated<TriggerEventRecord>> {
  return request(`/events?page=${page}&limit=${limit}`);
}
