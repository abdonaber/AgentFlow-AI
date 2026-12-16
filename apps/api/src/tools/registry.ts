import { hasRoleAtLeast, type Role, type ToolInfo, type ToolName } from '@agentflow/shared';
import { z } from 'zod';
import type { KnowledgeService, MemoryService } from '../knowledge/service.js';
import { hitsToSources } from '../knowledge/service.js';
import type {
  AgentRecord, AgentRepository, KnowledgeBaseRepository, MemoryRepository,
} from '../repositories.js';
import { CalculatorError, evaluateExpression } from './calculator.js';
import { SafeHttpError, safeHttpRequest } from './http.js';
import {
  classifyHttpEgress, classifyWebSearchEgress, redactText, redactUrl, redactValue,
  type EgressContext, type EgressDecision,
} from './egress.js';

/**
 * Central tools registry (Phase 4). Every tool is a real implementation
 * with Zod-validated inputs, a JSON-Schema description for the model,
 * permission metadata and a hard execution timeout. The runtime only ever
 * offers a model the tools that are (a) enabled for the organization,
 * (b) attached to the agent, (c) configured on the server, and
 * (d) permitted for the caller's role — and re-checks all of that at
 * execution time, because model output is untrusted input.
 */
export class ToolError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'ToolError';
  }
}

export interface ToolExecutionContext {
  organizationId: string;
  userId: string;
  role: Role;
  agent: AgentRecord;
  signal?: AbortSignal;
  egress?: EgressContext;
}

export interface ToolDependencies {
  memory?: MemoryService;
  knowledge?: KnowledgeService;
  agents: AgentRepository;
  knowledgeBases?: KnowledgeBaseRepository;
  memories?: MemoryRepository;
  /** Web search provider keys (server env only, never exposed). */
  search: {
    provider?: 'tavily' | 'brave';
    tavilyApiKey?: string;
    braveApiKey?: string;
  };
  httpAllowedHosts: string[];
  /** Per-tool execution deadline. */
  timeoutMs: number;
  /** TEST ONLY: injectable fetch for web search. */
  fetchFn?: typeof fetch;
  /** TEST ONLY: injectable DNS/transport for the HTTP tool. */
  httpResolve?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  httpTransport?: Parameters<typeof safeHttpRequest>[1]['transport'];
}

interface ToolDefinition {
  name: ToolName;
  title: string;
  description: string;
  category: string;
  parameters: Record<string, unknown>;
  outputDescription: string;
  inputSchema: z.ZodType<Record<string, unknown>>;
  minRole: Role;
  /** True when a call may have external effects (approval may be required). */
  sensitive: (args: Record<string, unknown>) => boolean;
  /** Whether the server has what this tool needs (keys/services). */
  configured: (deps: ToolDependencies) => boolean;
  configurationHint?: string;
  execute: (
    args: Record<string, unknown>, ctx: ToolExecutionContext, deps: ToolDependencies,
  ) => Promise<unknown>;
}

/* ------------------------------------------------------------ arg schemas */
const strict = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();

const webSearchSchema = strict({
  query: z.string().trim().min(1).max(500),
  maxResults: z.number().int().min(1).max(10).default(5),
});
const httpRequestSchema = strict({
  url: z.string().trim().min(1).max(2048),
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'),
  // Only benign headers may be set by the model: no Authorization/Cookie,
  // so a prompt-injected agent cannot exfiltrate or forge credentials.
  headers: z.object({
    accept: z.string().max(200).optional(),
    'content-type': z.string().max(200).optional(),
  }).strict().optional(),
  body: z.string().max(8000).optional(),
});
const calculatorSchema = strict({
  expression: z.string().trim().min(1).max(500),
});
const dateTimeSchema = strict({
  operation: z.enum(['now', 'add', 'diff', 'format']),
  timezone: z.string().trim().min(1).max(64).optional(),
  iso: z.string().trim().min(1).max(64).optional(),
  otherIso: z.string().trim().min(1).max(64).optional(),
  amount: z.number().int().min(-100000).max(100000).optional(),
  unit: z.enum(['seconds', 'minutes', 'hours', 'days', 'weeks']).optional(),
});
const mongodbQuerySchema = strict({
  collection: z.enum(['agents', 'knowledge_bases', 'memories']),
  filter: z.object({
    status: z.enum(['active', 'disabled']).optional(),
    provider: z.enum(['anthropic', 'openai', 'google']).optional(),
    nameContains: z.string().trim().min(1).max(120).optional(),
  }).strict().optional(),
  limit: z.number().int().min(1).max(20).default(10),
});
const knowledgeSearchSchema = strict({
  query: z.string().trim().min(1).max(1000),
  topK: z.number().int().min(1).max(10).default(5),
});
const memorySearchSchema = strict({
  query: z.string().trim().min(1).max(1000),
  limit: z.number().int().min(1).max(10).default(5),
});

/** Reject Mongo-operator-shaped keys anywhere in raw model args. */
function assertNoOperators(value: unknown, path = 'args'): void {
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoOperators(v, `${path}[${i}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (key.startsWith('$') || key.includes('.') || key === '__proto__' || key === 'constructor') {
        throw new ToolError('invalid_arguments', `Argument key "${key}" at ${path} is not allowed.`);
      }
      assertNoOperators(v, `${path}.${key}`);
    }
  }
}

/* ------------------------------------------------------------- executions */
async function readBoundedBody(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ToolError('search_failed', 'The web search provider response exceeded the size limit.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function executeWebSearch(
  args: Record<string, unknown>, ctx: ToolExecutionContext, deps: ToolDependencies,
): Promise<unknown> {
  const { query, maxResults } = args as { query: string; maxResults: number };
  const fetchFn = deps.fetchFn ?? fetch;
  const provider = deps.search.provider
    ?? (deps.search.tavilyApiKey ? 'tavily' : deps.search.braveApiKey ? 'brave' : undefined);
  if (!provider || (provider === 'tavily' && !deps.search.tavilyApiKey)
    || (provider === 'brave' && !deps.search.braveApiKey)) {
    throw new ToolError('tool_not_configured',
      'Web search is not configured on this server. Set TAVILY_API_KEY or BRAVE_SEARCH_API_KEY.');
  }
  const timeout = AbortSignal.timeout(deps.timeoutMs);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = provider === 'tavily'
      ? await fetchFn('https://api.tavily.com/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          api_key: deps.search.tavilyApiKey, query, max_results: maxResults,
          search_depth: 'basic', include_answer: false,
        }),
        signal, redirect: 'manual',
      })
      : await fetchFn(
        `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${maxResults}`,
        {
          headers: { accept: 'application/json', 'x-subscription-token': deps.search.braveApiKey! },
          signal, redirect: 'manual',
        },
      );
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    throw new ToolError('search_failed', 'The web search provider could not be reached.');
  }
  if (response.status >= 300 && response.status < 400) {
    throw new ToolError('search_failed', 'The web search provider attempted a redirect, which is blocked.');
  }
  if (!response.ok) {
    // Status only — provider bodies can echo the key or query.
    throw new ToolError('search_failed', `The web search provider returned HTTP ${response.status}.`);
  }
  const rawBody = await readBoundedBody(response, 256 * 1024);
  const payload = (() => { try { return JSON.parse(rawBody); } catch { return null; } })() as Record<string, unknown> | null;
  const rawResults = provider === 'tavily'
    ? (payload?.results as Array<Record<string, unknown>> | undefined) ?? []
    : ((payload?.web as Record<string, unknown> | undefined)?.results as Array<Record<string, unknown>> | undefined) ?? [];
  const results = rawResults.slice(0, maxResults).map((r) => ({
    title: String(r.title ?? '').slice(0, 300),
    url: String(r.url ?? '').slice(0, 2048),
    snippet: String(r.content ?? r.description ?? '').slice(0, 1000),
  })).filter((r) => r.url.startsWith('http'));
  return { provider, query, results };
}

async function executeHttpRequest(
  args: Record<string, unknown>, ctx: ToolExecutionContext, deps: ToolDependencies,
): Promise<unknown> {
  const input = args as {
    url: string; method: string;
    headers?: Record<string, string>; body?: string;
  };
  // Baseline classification of the approved/auto request: a redirect hop
  // may not introduce a denial, a new escalation reason, or a new taint
  // source beyond this envelope (no approval exists mid-redirect).
  const baseline = classifyHttpEgress({
    url: input.url, method: input.method,
    headers: input.headers, body: input.body,
  }, { allowedHosts: deps.httpAllowedHosts, taint: ctx.egress?.taint });
  try {
    const result = await safeHttpRequest(input.url, {
      method: input.method,
      headers: input.headers ?? {},
      body: ['GET', 'HEAD'].includes(input.method) ? undefined : input.body,
      timeoutMs: deps.timeoutMs,
      signal: ctx.signal,
      allowedHosts: deps.httpAllowedHosts,
      egressEnvelopeHash: ctx.egress?.approvedEnvelopeHash,
      validateRedirectTarget: (target) => {
        const decision = classifyHttpEgress({
          url: target.url.toString(), method: target.method,
          headers: target.headers, body: target.body,
        }, { allowedHosts: deps.httpAllowedHosts, taint: ctx.egress?.taint });
        if (decision.kind === 'deny') return false;
        if (!decision.reasons.every((r) => baseline.reasons.includes(r))) return false;
        return decision.taintSourceIds.every((id) => baseline.taintSourceIds.includes(id));
      },
      resolve: deps.httpResolve,
      transport: deps.httpTransport,
    });
    return {
      status: result.status,
      finalUrl: redactUrl(result.finalUrl),
      contentType: result.contentType,
      redirects: result.redirects,
      truncated: result.truncated,
      body: redactText(result.body).slice(0, 8000),
      bodyTruncated: result.truncated || result.body.length > 8000,
    };
  } catch (err) {
    if (err instanceof SafeHttpError) throw new ToolError(err.code, err.message);
    throw err;
  }
}

function parseDate(value: string | undefined, field: string): Date {
  if (!value) throw new ToolError('invalid_arguments', `"${field}" is required for this operation.`);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ToolError('invalid_arguments', `"${field}" is not a valid ISO date/time.`);
  }
  return date;
}

function executeDateTime(args: Record<string, unknown>): unknown {
  const input = args as {
    operation: string; timezone?: string; iso?: string; otherIso?: string;
    amount?: number; unit?: string;
  };
  const timezone = input.timezone ?? 'UTC';
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone, dateStyle: 'full', timeStyle: 'long',
    });
  } catch {
    throw new ToolError('invalid_arguments', `"${timezone}" is not a valid IANA timezone.`);
  }
  const describe = (date: Date) => ({
    iso: date.toISOString(),
    timezone,
    formatted: formatter.format(date),
    unixSeconds: Math.floor(date.getTime() / 1000),
  });
  switch (input.operation) {
    case 'now':
      return describe(new Date());
    case 'format':
      return describe(parseDate(input.iso, 'iso'));
    case 'add': {
      const base = parseDate(input.iso, 'iso');
      if (input.amount === undefined || !input.unit) {
        throw new ToolError('invalid_arguments', '"amount" and "unit" are required for add.');
      }
      const unitMs = { seconds: 1e3, minutes: 6e4, hours: 36e5, days: 864e5, weeks: 6048e5 }[input.unit]!;
      return describe(new Date(base.getTime() + input.amount * unitMs));
    }
    case 'diff': {
      const from = parseDate(input.iso, 'iso');
      const to = parseDate(input.otherIso, 'otherIso');
      const diffMs = to.getTime() - from.getTime();
      return {
        from: from.toISOString(), to: to.toISOString(),
        diffMilliseconds: diffMs,
        diffSeconds: diffMs / 1000,
        diffMinutes: diffMs / 60000,
        diffHours: diffMs / 3600000,
        diffDays: diffMs / 86400000,
      };
    }
    default:
      throw new ToolError('invalid_arguments', `Unknown operation "${input.operation}".`);
  }
}

/**
 * Read-only, allow-listed data access. There is deliberately NO free-form
 * Mongo query: the model picks a logical collection and bounded filter
 * fields, and the server builds the tenant-scoped repository query itself.
 * `memories` is additionally scoped to the calling user + this agent.
 */
async function executeMongodbQuery(
  args: Record<string, unknown>, ctx: ToolExecutionContext, deps: ToolDependencies,
): Promise<unknown> {
  const input = args as {
    collection: string;
    filter?: { status?: 'active' | 'disabled'; provider?: 'anthropic' | 'openai' | 'google'; nameContains?: string };
    limit: number;
  };
  const org = ctx.organizationId;
  switch (input.collection) {
    case 'agents': {
      const { items, total } = await deps.agents.list(org, {
        status: input.filter?.status,
        provider: input.filter?.provider,
        search: input.filter?.nameContains,
      }, 1, input.limit);
      return {
        collection: 'agents', total,
        items: items.map((a) => ({
          id: a.id, name: a.name, description: a.description, provider: a.provider,
          model: a.model, status: a.status, memoryEnabled: a.memoryEnabled,
          toolNames: a.toolNames ?? [], createdAt: a.createdAt.toISOString(),
        })),
      };
    }
    case 'knowledge_bases': {
      if (!deps.knowledgeBases) {
        throw new ToolError('tool_not_configured', 'Knowledge bases are not available on this server.');
      }
      const { items, total } = await deps.knowledgeBases.list(org, 1, input.limit);
      const filtered = input.filter?.nameContains
        ? items.filter((k) => k.name.toLowerCase().includes(input.filter!.nameContains!.toLowerCase()))
        : items;
      return {
        collection: 'knowledge_bases', total,
        items: filtered.map((k) => ({
          id: k.id, name: k.name, description: k.description,
          createdAt: k.createdAt.toISOString(),
        })),
      };
    }
    case 'memories': {
      if (!deps.memories) {
        throw new ToolError('tool_not_configured', 'Memory is not available on this server.');
      }
      const rows = await deps.memories.listForAgentUser(org, ctx.agent.id, ctx.userId, input.limit);
      return {
        collection: 'memories', total: rows.length,
        items: rows.map((m) => ({
          id: m.id, content: m.content, source: m.source,
          createdAt: m.createdAt.toISOString(),
        })),
      };
    }
    default:
      throw new ToolError('invalid_arguments', `Collection "${input.collection}" is not allowed.`);
  }
}

async function executeKnowledgeSearch(
  args: Record<string, unknown>, ctx: ToolExecutionContext, deps: ToolDependencies,
): Promise<unknown> {
  if (!deps.knowledge) {
    throw new ToolError('tool_not_configured', 'Knowledge search is not available on this server.');
  }
  if (ctx.agent.knowledgeBaseIds.length === 0) {
    throw new ToolError('no_knowledge_base',
      'This agent has no knowledge base attached, so knowledge search cannot run.');
  }
  const { query, topK } = args as { query: string; topK: number };
  const outcome = await deps.knowledge.search(
    ctx.organizationId, ctx.agent.knowledgeBaseIds, query, topK);
  return {
    query,
    warnings: outcome.warnings,
    excerpts: outcome.items.map(({ chunk, score }) => ({
      filename: chunk.filename, chunkIndex: chunk.chunkIndex,
      score: Math.round(score * 1000) / 1000, content: chunk.content.slice(0, 2000),
    })),
    sources: hitsToSources(outcome.items),
    note: outcome.items.length === 0
      ? 'No relevant excerpts found. Do not invent facts from the knowledge base.'
      : undefined,
  };
}

async function executeMemorySearch(
  args: Record<string, unknown>, ctx: ToolExecutionContext, deps: ToolDependencies,
): Promise<unknown> {
  if (!deps.memory) {
    throw new ToolError('tool_not_configured', 'Memory search is not available on this server.');
  }
  if (!ctx.agent.memoryEnabled) {
    throw new ToolError('memory_disabled', 'Memory is disabled for this agent.');
  }
  const { query, limit } = args as { query: string; limit: number };
  const outcome = await deps.memory.recall(
    ctx.organizationId, ctx.agent.id, ctx.userId, query, limit);
  return {
    query,
    warnings: outcome.warnings,
    memories: outcome.items.map((m) => ({
      content: m.content, source: m.source, createdAt: m.createdAt.toISOString(),
    })),
  };
}

/* --------------------------------------------------------------- registry */
const DEFINITIONS: ToolDefinition[] = [
  {
    name: 'web_search',
    title: 'Web Search',
    description: 'Search the public web for current information. Returns titles, URLs and snippets from a real search provider.',
    category: 'External',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Search query' },
        maxResults: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
      },
      required: ['query'],
    },
    outputDescription: '{ provider, query, results: [{ title, url, snippet }] }',
    inputSchema: webSearchSchema as z.ZodType<Record<string, unknown>>,
    minRole: 'member',
    sensitive: () => false,
    configured: (deps) => Boolean(deps.search.tavilyApiKey || deps.search.braveApiKey),
    configurationHint: 'Set TAVILY_API_KEY or BRAVE_SEARCH_API_KEY on the server.',
    execute: executeWebSearch,
  },
  {
    name: 'http_request',
    title: 'HTTP Request',
    description: 'Call an external HTTP/HTTPS API. Private/internal addresses are always blocked. Only clean allowlisted HTTPS GET/HEAD runs automatically; other egress requires user approval.',
    category: 'External',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        url: { type: 'string', description: 'Absolute http(s) URL' },
        method: { type: 'string', enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'], default: 'GET' },
        headers: {
          type: 'object', additionalProperties: false,
          properties: {
            accept: { type: 'string' },
            'content-type': { type: 'string' },
          },
        },
        body: { type: 'string', description: 'Request body for non-GET methods (max 8000 chars)' },
      },
      required: ['url'],
    },
    outputDescription: '{ status, finalUrl, contentType, body, truncated }',
    inputSchema: httpRequestSchema as z.ZodType<Record<string, unknown>>,
    minRole: 'member',
    sensitive: (args) => !['GET', 'HEAD'].includes(String(args.method ?? 'GET').toUpperCase()),
    configured: () => true,
    execute: executeHttpRequest,
  },
  {
    name: 'calculator',
    title: 'Calculator',
    description: 'Evaluate an arithmetic expression safely (+ - * / % ^, parentheses, sqrt/abs/round/floor/ceil/log/ln/exp/sin/cos/tan/min/max, constants pi/e/tau).',
    category: 'Utility',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { expression: { type: 'string', description: 'e.g. "(12.5 * 8) + sqrt(144)"' } },
      required: ['expression'],
    },
    outputDescription: '{ expression, result }',
    inputSchema: calculatorSchema as z.ZodType<Record<string, unknown>>,
    minRole: 'member',
    sensitive: () => false,
    configured: () => true,
    execute: async (args) => {
      const expression = String(args.expression);
      try {
        return { expression, result: evaluateExpression(expression) };
      } catch (err) {
        if (err instanceof CalculatorError) throw new ToolError('invalid_expression', err.message);
        throw err;
      }
    },
  },
  {
    name: 'date_time',
    title: 'Date & Time',
    description: 'Get the current date/time, format a timestamp, add a duration, or diff two timestamps, in an IANA timezone.',
    category: 'Utility',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        operation: { type: 'string', enum: ['now', 'add', 'diff', 'format'] },
        timezone: { type: 'string', description: 'IANA timezone, e.g. Asia/Dubai (default UTC)' },
        iso: { type: 'string', description: 'ISO timestamp for format/add/diff' },
        otherIso: { type: 'string', description: 'Second ISO timestamp for diff' },
        amount: { type: 'integer', description: 'Amount to add (may be negative)' },
        unit: { type: 'string', enum: ['seconds', 'minutes', 'hours', 'days', 'weeks'] },
      },
      required: ['operation'],
    },
    outputDescription: '{ iso, timezone, formatted, unixSeconds } or a diff object',
    inputSchema: dateTimeSchema as z.ZodType<Record<string, unknown>>,
    minRole: 'member',
    sensitive: () => false,
    configured: () => true,
    execute: async (args) => executeDateTime(args),
  },
  {
    name: 'mongodb_query',
    title: 'Database Query (read-only)',
    description: 'Read allowed organization data: agents, knowledge_bases, or this agent\'s memories for the current user. Read-only, tenant-scoped, no free-form queries.',
    category: 'Data',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        collection: { type: 'string', enum: ['agents', 'knowledge_bases', 'memories'] },
        filter: {
          type: 'object', additionalProperties: false,
          properties: {
            status: { type: 'string', enum: ['active', 'disabled'] },
            provider: { type: 'string', enum: ['anthropic', 'openai', 'google'] },
            nameContains: { type: 'string' },
          },
        },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 10 },
      },
      required: ['collection'],
    },
    outputDescription: '{ collection, total, items: [...] }',
    inputSchema: mongodbQuerySchema as z.ZodType<Record<string, unknown>>,
    minRole: 'member',
    sensitive: () => false,
    configured: () => true,
    execute: executeMongodbQuery,
  },
  {
    name: 'knowledge_search',
    title: 'Knowledge Search',
    description: 'Semantic search over the knowledge bases attached to this agent. Returns excerpts with source filenames; cite them and never invent facts.',
    category: 'Knowledge',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        query: { type: 'string' },
        topK: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
      },
      required: ['query'],
    },
    outputDescription: '{ query, excerpts: [{ filename, chunkIndex, score, content }], sources }',
    inputSchema: knowledgeSearchSchema as z.ZodType<Record<string, unknown>>,
    minRole: 'member',
    sensitive: () => false,
    configured: (deps) => Boolean(deps.knowledge),
    configurationHint: 'Requires memory/RAG repositories (wired in production).',
    execute: executeKnowledgeSearch,
  },
  {
    name: 'memory_search',
    title: 'Memory Search',
    description: 'Recall long-term memories about the current user for this agent.',
    category: 'Knowledge',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
      },
      required: ['query'],
    },
    outputDescription: '{ query, memories: [{ content, source, createdAt }] }',
    inputSchema: memorySearchSchema as z.ZodType<Record<string, unknown>>,
    minRole: 'member',
    sensitive: () => false,
    configured: (deps) => Boolean(deps.memory),
    configurationHint: 'Requires memory/RAG repositories (wired in production).',
    execute: executeMemorySearch,
  },
];

const BY_NAME = new Map(DEFINITIONS.map((d) => [d.name, d]));
export const MAX_TOOL_RESULT_CHARS = 16000;
export const MAX_TOOL_ARGS_CHARS = 8000;

export interface PreparedToolCall {
  name: ToolName;
  args: Record<string, unknown>;
  sensitive: boolean;
  egress?: EgressDecision;
}

export class ToolsRegistry {
  constructor(private readonly deps: ToolDependencies) {}

  has(name: string): name is ToolName { return BY_NAME.has(name as ToolName); }
  names(): ToolName[] { return DEFINITIONS.map((d) => d.name); }

  isConfigured(name: ToolName): boolean {
    return BY_NAME.get(name)!.configured(this.deps);
  }

  /** Catalog entries for the Tools page (org switch applied by the caller). */
  catalog(): Array<Omit<ToolInfo, 'orgEnabled'>> {
    return DEFINITIONS.map((d) => ({
      name: d.name,
      title: d.title,
      description: d.description,
      category: d.category,
      parameters: d.parameters,
      outputDescription: d.outputDescription,
      configured: d.configured(this.deps),
      configurationHint: d.configured(this.deps) ? undefined : d.configurationHint,
      sensitive: d.name === 'http_request',
      defaultEnabledForAgent: ['calculator', 'date_time', 'knowledge_search', 'memory_search'].includes(d.name),
      minRole: d.minRole,
    }));
  }

  /** Model-facing specs for the given tool names (already policy-filtered). */
  specsFor(names: ToolName[]): Array<{ name: string; description: string; parameters: Record<string, unknown> }> {
    return names.flatMap((name) => {
      const d = BY_NAME.get(name);
      return d ? [{ name: d.name, description: d.description, parameters: d.parameters }] : [];
    });
  }

  /**
   * Validate a model-requested call before anything executes: known tool,
   * role permission, configured, operator-free args, Zod schema, size cap.
   * Throws ToolError with a safe message the model can react to.
   */
  prepare(name: string, rawArgs: unknown, ctx: ToolExecutionContext): PreparedToolCall {
    const definition = BY_NAME.get(name as ToolName);
    if (!definition) {
      throw new ToolError('unknown_tool', `Tool "${name}" does not exist or is not available to this agent.`);
    }
    if (!hasRoleAtLeast(ctx.role, definition.minRole)) {
      throw new ToolError('forbidden', `Tool "${name}" requires the ${definition.minRole} role.`);
    }
    if (!definition.configured(this.deps)) {
      throw new ToolError('tool_not_configured',
        definition.configurationHint ?? `Tool "${name}" is not configured on this server.`);
    }
    assertNoOperators(rawArgs ?? {});
    const serialized = JSON.stringify(rawArgs ?? {});
    if (serialized.length > MAX_TOOL_ARGS_CHARS) {
      throw new ToolError('invalid_arguments', `Tool arguments exceed ${MAX_TOOL_ARGS_CHARS} characters.`);
    }
    const parsed = definition.inputSchema.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((i) => `${i.path.join('.') || 'args'}: ${i.message}`).slice(0, 5).join('; ');
      throw new ToolError('invalid_arguments', `Invalid arguments for tool "${name}": ${issues}`);
    }
    const args = parsed.data as Record<string, unknown>;
    // Permanent egress checks + classification happen in prepare(), before
    // any approval is requested and long before transport.
    let egress: EgressDecision | undefined;
    if (definition.name === 'http_request') {
      egress = classifyHttpEgress({
        url: String(args.url), method: String(args.method ?? 'GET'),
        headers: args.headers as Record<string, string> | undefined,
        body: args.body as string | undefined,
      }, { allowedHosts: this.deps.httpAllowedHosts, taint: ctx.egress?.taint });
    } else if (definition.name === 'web_search') {
      egress = classifyWebSearchEgress(String(args.query), { taint: ctx.egress?.taint });
    }
    if (egress?.kind === 'deny') {
      throw new ToolError('egress_denied',
        `Outbound request denied by egress policy (${egress.reasons.join(', ')}). Approval cannot override this.`);
    }
    return {
      name: definition.name, args, egress,
      sensitive: egress ? egress.kind === 'require_approval' : definition.sensitive(args),
    };
  }

  /** Execute a prepared call with a hard deadline linked to the caller signal. */
  async execute(prepared: PreparedToolCall, ctx: ToolExecutionContext): Promise<unknown> {
    const definition = BY_NAME.get(prepared.name)!;
    if (prepared.egress) {
      // Re-run permanent checks + classification immediately before
      // transport; the envelope must still match, and escalated egress
      // needs an approval bound to exactly this envelope.
      const fresh = this.prepare(prepared.name, prepared.args, ctx);
      if (!fresh.egress || fresh.egress.envelopeHash !== prepared.egress.envelopeHash) {
        throw new ToolError('egress_denied', 'Egress envelope changed before execution; refusing to send.');
      }
      if (fresh.egress.kind === 'require_approval'
        && ctx.egress?.approvedEnvelopeHash !== fresh.egress.envelopeHash) {
        throw new ToolError('egress_approval_required',
          'This outbound request requires human approval before it can be sent.');
      }
    }
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    if (ctx.signal) {
      if (ctx.signal.aborted) controller.abort();
      else ctx.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), this.deps.timeoutMs);
    try {
      const result = await Promise.race([
        definition.execute(prepared.args, { ...ctx, signal: controller.signal }, this.deps),
        new Promise<never>((_resolve, reject) => {
          controller.signal.addEventListener('abort', () => {
            if (ctx.signal?.aborted) {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            } else {
              reject(new ToolError('tool_timeout',
                `Tool "${prepared.name}" exceeded its ${this.deps.timeoutMs}ms execution limit.`));
            }
          }, { once: true });
        }),
      ]);
      return boundResult(result);
    } catch (err) {
      if (err instanceof ToolError) throw err;
      if (err instanceof Error && err.name === 'AbortError' && ctx.signal?.aborted) throw err;
      // Unknown tool failure: safe generic message, no internals/secrets.
      throw new ToolError('tool_failed', `Tool "${prepared.name}" failed to execute.`);
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', onCallerAbort);
    }
  }
}

/** Cap the serialized result handed back to the model. */
export function boundResult(result: unknown): unknown {
  const serialized = JSON.stringify(result ?? null);
  if (serialized.length <= MAX_TOOL_RESULT_CHARS) return result;
  return {
    truncated: true,
    note: `Result exceeded ${MAX_TOOL_RESULT_CHARS} characters and was truncated.`,
    preview: serialized.slice(0, MAX_TOOL_RESULT_CHARS),
  };
}

/** Redact secret-shaped values before args/results are persisted or shown. */
export function redactForLog(value: unknown): unknown {
  return redactValue(value);
}
