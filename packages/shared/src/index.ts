import { z } from 'zod';

/* ------------------------------------------------------------------ roles */
export const ROLES = ['owner', 'admin', 'member'] as const;
export type Role = (typeof ROLES)[number];
export const roleSchema = z.enum(ROLES);

/** Higher number = more privilege. Used for RBAC "at least this role" checks. */
export const ROLE_RANK: Record<Role, number> = { member: 1, admin: 2, owner: 3 };
export function hasRoleAtLeast(role: Role, minimum: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

/* ------------------------------------------------------------- API errors */
export const API_ERROR_CODES = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  UNAUTHORIZED: 'UNAUTHORIZED',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  TOKEN_REUSED: 'TOKEN_REUSED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_MEMBER: 'NOT_MEMBER',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  EMAIL_TAKEN: 'EMAIL_TAKEN',
  SLUG_TAKEN: 'SLUG_TAKEN',
  RATE_LIMITED: 'RATE_LIMITED',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  AGENT_DISABLED: 'AGENT_DISABLED',
  PROVIDER_NOT_CONFIGURED: 'PROVIDER_NOT_CONFIGURED',
  PROVIDER_RATE_LIMITED: 'PROVIDER_RATE_LIMITED',
  PROVIDER_AUTH_FAILED: 'PROVIDER_AUTH_FAILED',
  PROVIDER_TIMEOUT: 'PROVIDER_TIMEOUT',
  PROVIDER_UNAVAILABLE: 'PROVIDER_UNAVAILABLE',
  PROVIDER_INVALID_REQUEST: 'PROVIDER_INVALID_REQUEST',
  UNSUPPORTED_MODEL: 'UNSUPPORTED_MODEL',
  EMBEDDING_NOT_CONFIGURED: 'EMBEDDING_NOT_CONFIGURED',
  TOOL_NOT_CONFIGURED: 'TOOL_NOT_CONFIGURED',
  TOOL_APPROVAL_REQUIRED: 'TOOL_APPROVAL_REQUIRED',
  UNSUPPORTED_FILE_TYPE: 'UNSUPPORTED_FILE_TYPE',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
} as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[keyof typeof API_ERROR_CODES];

export interface ApiErrorBody {
  error: { code: ApiErrorCode | string; message: string; requestId?: string; details?: unknown };
}
export interface ApiSuccessBody<T> { data: T }

/* -------------------------------------------------------------- pagination */
export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type PaginationQuery = z.infer<typeof paginationQuerySchema>;
export interface Pagination { page: number; limit: number; total: number; totalPages: number }
export interface Paginated<T> { items: T[]; pagination: Pagination }
export function paginate<T>(items: T[], page: number, limit: number, total: number): Paginated<T> {
  return { items, pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } };
}

/* ----------------------------------------------------------------- schemas */
export const emailSchema = z.string().trim().toLowerCase().email().max(254);
export const passwordSchema = z.string().min(12, 'Password must be at least 12 characters').max(128);
export const nameSchema = z.string().trim().min(1).max(120);
export const slugSchema = z.string().trim().toLowerCase()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase letters, digits and single hyphens')
  .min(2).max(64);

export const registerSchema = z.object({
  name: nameSchema,
  email: emailSchema,
  password: passwordSchema,
  organizationName: nameSchema,
});
export type RegisterInput = z.infer<typeof registerSchema>;

export const loginSchema = z.object({ email: emailSchema, password: z.string().min(1).max(128) });
export type LoginInput = z.infer<typeof loginSchema>;

export const refreshSchema = z.object({ refreshToken: z.string().min(10) });
export type RefreshInput = z.infer<typeof refreshSchema>;

export const createOrganizationSchema = z.object({
  name: nameSchema,
  slug: slugSchema.optional(),
});
export type CreateOrganizationInput = z.infer<typeof createOrganizationSchema>;

/* ------------------------------------------------------------ summary types */
export interface UserSummary { id: string; name: string; email: string; createdAt: string }
export interface OrganizationSummary { id: string; name: string; slug: string; createdAt: string }
export interface MembershipSummary {
  id: string; organizationId: string; userId: string; role: Role; createdAt: string;
}
export interface MemberSummary extends MembershipSummary { user: UserSummary }
export interface AuthTokens { accessToken: string; refreshToken: string; tokenType: 'Bearer'; expiresIn: number }

/* ------------------------------------------------------ tools (Phase 4) */
/** Built-in tool names (registry in apps/api). Agent toolNames and
 *  organization tool settings may only reference these. */
export const TOOL_NAMES = [
  'web_search', 'http_request', 'calculator', 'date_time',
  'mongodb_query', 'knowledge_search', 'memory_search',
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];
export const toolNameSchema = z.enum(TOOL_NAMES);
/** Safe, read-only tools a new agent gets by default. External-effect tools
 *  (web_search, http_request, mongodb_query) are opt-in per agent and can
 *  also be disabled organization-wide by an admin. */
export const DEFAULT_AGENT_TOOLS: readonly ToolName[] = [
  'calculator', 'date_time', 'knowledge_search', 'memory_search',
];

/* ------------------------------------------------- agents (Phase 2) */
export const PROVIDER_NAMES = ['anthropic', 'openai', 'google'] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];
export const providerNameSchema = z.enum(PROVIDER_NAMES);

export const AGENT_STATUSES = ['active', 'disabled'] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];
export const agentStatusSchema = z.enum(AGENT_STATUSES);

export const MESSAGE_ROLES = ['user', 'assistant'] as const;
export type MessageRole = (typeof MESSAGE_ROLES)[number];
export const MESSAGE_STATUSES = ['complete', 'incomplete', 'failed'] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

/** Title given to a conversation created without one; the runtime replaces
 *  it with a snippet of the first user message. */
export const DEFAULT_CONVERSATION_TITLE = 'New conversation';

/** Bounded free-form metadata: plain object, <= 32 keys, <= 4 KiB as JSON. */
export const agentMetadataSchema = z.record(z.string().max(64), z.unknown())
  .refine((m) => Object.keys(m).length <= 32, 'metadata may have at most 32 keys')
  .refine((m) => {
    try { return JSON.stringify(m).length <= 4096; } catch { return false; }
  }, 'metadata must be JSON-serializable and at most 4096 bytes');

const agentFields = {
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000),
  instructions: z.string().max(8000),
  provider: providerNameSchema,
  model: z.string().trim().min(1).max(128),
  temperature: z.number().min(0).max(2),
  maxOutputTokens: z.number().int().min(1).max(8192),
  status: agentStatusSchema,
  metadata: agentMetadataSchema,
  memoryEnabled: z.boolean(),
  knowledgeBaseIds: z.array(z.string().trim().min(1).max(64)).max(20),
  toolNames: z.array(z.string().trim().min(1).max(64)).max(20),
};

export const createAgentSchema = z.object({
  name: agentFields.name,
  description: agentFields.description.default(''),
  instructions: agentFields.instructions.default(''),
  provider: agentFields.provider,
  model: agentFields.model,
  temperature: agentFields.temperature.default(0.7),
  maxOutputTokens: agentFields.maxOutputTokens.default(1024),
  status: agentFields.status.default('active'),
  metadata: agentFields.metadata.default({}),
  memoryEnabled: agentFields.memoryEnabled.default(true),
  knowledgeBaseIds: agentFields.knowledgeBaseIds.default([]),
  toolNames: agentFields.toolNames.default([...DEFAULT_AGENT_TOOLS]),
});
export type CreateAgentInput = z.infer<typeof createAgentSchema>;

export const updateAgentSchema = z.object({
  name: agentFields.name.optional(),
  description: agentFields.description.optional(),
  instructions: agentFields.instructions.optional(),
  provider: agentFields.provider.optional(),
  model: agentFields.model.optional(),
  temperature: agentFields.temperature.optional(),
  maxOutputTokens: agentFields.maxOutputTokens.optional(),
  status: agentFields.status.optional(),
  metadata: agentFields.metadata.optional(),
  memoryEnabled: agentFields.memoryEnabled.optional(),
  knowledgeBaseIds: agentFields.knowledgeBaseIds.optional(),
  toolNames: agentFields.toolNames.optional(),
}).refine((v) => Object.values(v).some((x) => x !== undefined), 'At least one field must be provided');
export type UpdateAgentInput = z.infer<typeof updateAgentSchema>;

export const listAgentsQuerySchema = paginationQuerySchema.extend({
  search: z.string().trim().min(1).max(120).optional(),
  status: agentStatusSchema.optional(),
  provider: providerNameSchema.optional(),
});
export type ListAgentsQuery = z.infer<typeof listAgentsQuerySchema>;

export const createConversationSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
});
export type CreateConversationInput = z.infer<typeof createConversationSchema>;

export const listConversationsQuerySchema = paginationQuerySchema;
export type ListConversationsQuery = z.infer<typeof listConversationsQuerySchema>;

export const sendMessageSchema = z.object({
  content: z.string().trim().min(1).max(8000),
});
export type SendMessageInput = z.infer<typeof sendMessageSchema>;

/* ------------------------------------------------------- agent API types */
export interface Agent {
  id: string;
  organizationId: string;
  ownerId: string;
  name: string;
  description: string;
  instructions: string;
  provider: ProviderName;
  model: string;
  temperature: number;
  maxOutputTokens: number;
  status: AgentStatus;
  metadata: Record<string, unknown>;
  memoryEnabled: boolean;
  knowledgeBaseIds: string[];
  toolNames: string[];
  createdAt: string;
  updatedAt: string;
}
export interface Conversation {
  id: string;
  organizationId: string;
  agentId: string;
  ownerId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}
export interface MessageUsage { inputTokens?: number; outputTokens?: number; totalTokens?: number }
export interface MessageSource {
  documentId: string;
  knowledgeBaseId: string;
  filename: string;
  chunkIndex: number;
  score: number;
  snippet: string;
}
export interface Message {
  id: string;
  conversationId: string;
  role: MessageRole;
  content: string;
  status: MessageStatus;
  provider?: ProviderName;
  model?: string;
  usage?: MessageUsage;
  sources?: MessageSource[];
  contextWarnings?: string[];
  toolCalls?: ToolCallRecord[];
  createdAt: string;
}
export interface ProviderInfo {
  name: ProviderName;
  configured: boolean;
  models: string[];
  defaultModel: string;
}

/* ------------------------------------------------------------ SSE events */
/** Wire format: `event: token\ndata: {"delta":"..."}\n\n` etc. Heartbeats
 *  are SSE comments (`: heartbeat`) and carry no event. */
export interface StreamTokenEvent { delta: string }
export interface StreamDoneEvent { userMessage: Message; assistantMessage: Message; approval?: ToolApprovalInfo }
export interface StreamToolCallEvent { toolCall: ToolCallRecord }
export interface StreamApprovalEvent { approval: ToolApprovalInfo; userMessage: Message; assistantMessage: Message }
export interface StreamErrorEvent { code: string; message: string; assistantMessage?: Message }
export type AgentStreamEvent =
  | { event: 'token'; data: StreamTokenEvent }
  | { event: 'tool_call'; data: StreamToolCallEvent }
  | { event: 'approval_required'; data: StreamApprovalEvent }
  | { event: 'done'; data: StreamDoneEvent }
  | { event: 'error'; data: StreamErrorEvent };

/* ------------------------------------------- memory + RAG (Phase 3) */
export const MEMORY_SOURCES = ['manual', 'extracted'] as const;
export type MemorySource = (typeof MEMORY_SOURCES)[number];
export interface MemoryEntry {
  id: string;
  organizationId: string;
  agentId: string;
  userId: string;
  content: string;
  source: MemorySource;
  createdAt: string;
  updatedAt: string;
}
export const createMemorySchema = z.object({
  content: z.string().trim().min(1).max(1000),
});
export type CreateMemoryInput = z.infer<typeof createMemorySchema>;

export const DOCUMENT_STATUSES = ['pending', 'processing', 'completed', 'failed'] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];
export interface KnowledgeBase {
  id: string;
  organizationId: string;
  ownerId: string;
  name: string;
  description: string;
  documentCount: number;
  createdAt: string;
  updatedAt: string;
}
export const createKnowledgeBaseSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000).default(''),
});
export type CreateKnowledgeBaseInput = z.infer<typeof createKnowledgeBaseSchema>;
export const updateKnowledgeBaseSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(2000).optional(),
}).refine((v) => Object.values(v).some((x) => x !== undefined), 'At least one field must be provided');
export type UpdateKnowledgeBaseInput = z.infer<typeof updateKnowledgeBaseSchema>;

export interface KnowledgeDocument {
  id: string;
  organizationId: string;
  knowledgeBaseId: string;
  ownerId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  status: DocumentStatus;
  error?: string;
  chunkCount: number;
  createdAt: string;
  updatedAt: string;
}

/* ------------------------------------------------------ tools (Phase 4) */
/** Built-in tool names (registry in apps/api). Agent toolNames and
 *  organization tool settings may only reference these. */
export interface ToolInfo {
  name: ToolName;
  title: string;
  description: string;
  category: string;
  /** JSON Schema of the tool inputs (what the model sees). */
  parameters: Record<string, unknown>;
  outputDescription: string;
  /** Organization-level switch (admin-controlled). */
  orgEnabled: boolean;
  /** False when a required service/key is not configured on the server. */
  configured: boolean;
  configurationHint?: string;
  /** Calls may have external effects and can require user approval. */
  sensitive: boolean;
  defaultEnabledForAgent: boolean;
  minRole: Role;
}
export const updateToolSettingSchema = z.object({ enabled: z.boolean() });
export type UpdateToolSettingInput = z.infer<typeof updateToolSettingSchema>;

export const TOOL_CALL_STATUSES = [
  'completed', 'failed', 'awaiting_approval', 'denied',
] as const;
export type ToolCallStatus = (typeof TOOL_CALL_STATUSES)[number];
/** One executed (or pending/denied) tool call, persisted on the assistant
 *  message. Args are size-bounded and secret-redacted before storage. */
export interface ToolCallRecord {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: ToolCallStatus;
  resultSummary?: string;
  error?: string;
  durationMs?: number;
  startedAt: string;
  approvalId?: string;
}
export interface ToolApprovalInfo {
  id: string;
  conversationId: string;
  messageId: string;
  toolName: string;
  args: Record<string, unknown>;
  expiresAt: string;
}
export const toolApprovalDecisionSchema = z.object({
  decision: z.enum(['approve', 'reject']),
});
export type ToolApprovalDecisionInput = z.infer<typeof toolApprovalDecisionSchema>;

/* ------------------------------------------------- workflows (Phase 5) */
export const WORKFLOW_STEP_TYPES = [
  'start', 'agent', 'llm', 'tool', 'condition',
  'knowledge_search', 'memory', 'human_approval', 'end',
] as const;
export type WorkflowStepType = (typeof WORKFLOW_STEP_TYPES)[number];

export const CONDITION_OPERATORS = [
  'equals', 'not_equals', 'contains', 'greater_than', 'greater_or_equal',
  'less_than', 'less_or_equal', 'truthy', 'falsy',
] as const;
export type ConditionOperator = (typeof CONDITION_OPERATORS)[number];

/** Per-step settings. Which fields apply depends on the step type;
 *  validateWorkflowDefinition enforces the required ones. Templates in
 *  prompt/query/content/left/toolArgs may reference {{input}} and
 *  {{steps.<stepId>.output}}. Secrets must never be stored here. */
export interface WorkflowStepConfig {
  agentId?: string;
  provider?: ProviderName;
  model?: string;
  temperature?: number;
  maxOutputTokens?: number;
  prompt?: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  knowledgeBaseIds?: string[];
  query?: string;
  topK?: number;
  memoryAction?: 'read' | 'write';
  memoryContent?: string;
  conditionLeft?: string;
  conditionOperator?: ConditionOperator;
  conditionRight?: string;
  approvalMessage?: string;
  timeoutMs?: number;
}
export interface WorkflowStep {
  id: string;
  type: WorkflowStepType;
  name: string;
  config: WorkflowStepConfig;
}
export interface WorkflowEdge {
  id: string;
  from: string;
  to: string;
  /** Required on edges out of a condition step: 'true' | 'false'. */
  label?: string;
}
export interface WorkflowDefinition {
  steps: WorkflowStep[];
  edges: WorkflowEdge[];
}

export const MAX_WORKFLOW_STEPS = 50;
export const MAX_WORKFLOW_EDGES = 100;

const workflowStepConfigSchema = z.object({
  agentId: z.string().trim().min(1).max(64).optional(),
  provider: providerNameSchema.optional(),
  model: z.string().trim().min(1).max(128).optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().min(1).max(8192).optional(),
  prompt: z.string().max(8000).optional(),
  toolName: z.string().trim().min(1).max(64).optional(),
  toolArgs: z.record(z.string().max(64), z.unknown()).optional()
    .refine((v) => v === undefined || JSON.stringify(v).length <= 8000,
      'toolArgs must be at most 8000 bytes as JSON'),
  knowledgeBaseIds: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  query: z.string().max(4000).optional(),
  topK: z.number().int().min(1).max(10).optional(),
  memoryAction: z.enum(['read', 'write']).optional(),
  memoryContent: z.string().max(1000).optional(),
  conditionLeft: z.string().max(4000).optional(),
  conditionOperator: z.enum(CONDITION_OPERATORS).optional(),
  conditionRight: z.string().max(4000).optional(),
  approvalMessage: z.string().max(1000).optional(),
  timeoutMs: z.number().int().min(1000).max(600000).optional(),
}).strict();

export const workflowStepSchema = z.object({
  id: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, 'Step id must be letters, digits, _ or -'),
  type: z.enum(WORKFLOW_STEP_TYPES),
  name: z.string().trim().min(1).max(120),
  config: workflowStepConfigSchema.default({}),
}).strict();
export const workflowEdgeSchema = z.object({
  id: z.string().trim().min(1).max(64),
  from: z.string().trim().min(1).max(64),
  to: z.string().trim().min(1).max(64),
  label: z.string().trim().max(32).optional(),
}).strict();
export const workflowDefinitionSchema = z.object({
  steps: z.array(workflowStepSchema).min(2).max(MAX_WORKFLOW_STEPS),
  edges: z.array(workflowEdgeSchema).min(1).max(MAX_WORKFLOW_EDGES),
}).strict();

export const createWorkflowSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000).default(''),
  definition: workflowDefinitionSchema,
}).strict();
export type CreateWorkflowInput = z.infer<typeof createWorkflowSchema>;
export const updateWorkflowSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(2000).optional(),
  definition: workflowDefinitionSchema.optional(),
}).strict().refine((v) => Object.values(v).some((x) => x !== undefined),
  'At least one field must be provided');
export type UpdateWorkflowInput = z.infer<typeof updateWorkflowSchema>;
export const validateWorkflowSchema = z.object({ definition: workflowDefinitionSchema }).strict();
export const runWorkflowSchema = z.object({
  input: z.string().max(8000).default(''),
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
}).strict();
export type RunWorkflowInput = z.infer<typeof runWorkflowSchema>;
export const workflowApprovalDecisionSchema = z.object({
  /** Public approval id from pendingApprovals; a decision without it (a
   *  general resume) is rejected — one decision decides one interrupt. */
  approvalId: z.string().trim().min(1).max(128),
  decision: z.enum(['approve', 'reject']),
  note: z.string().trim().max(1000).optional(),
}).strict();
export type WorkflowApprovalDecisionInput = z.infer<typeof workflowApprovalDecisionSchema>;
export const rerunWorkflowSchema = z.object({
  /** Required when the workflow may perform sensitive/external actions. */
  confirmSensitive: z.boolean().default(false),
}).strict();

export interface Workflow {
  id: string;
  organizationId: string;
  ownerId: string;
  name: string;
  description: string;
  definition: WorkflowDefinition;
  createdAt: string;
  updatedAt: string;
}

export const WORKFLOW_EXECUTION_STATUSES = [
  'queued', 'running', 'waiting_approval', 'completed', 'failed', 'cancelled',
] as const;
export type WorkflowExecutionStatus = (typeof WORKFLOW_EXECUTION_STATUSES)[number];
export const WORKFLOW_STEP_STATUSES = [
  'pending', 'running', 'waiting_approval', 'completed', 'failed', 'skipped', 'cancelled',
] as const;
export type WorkflowStepStatus = (typeof WORKFLOW_STEP_STATUSES)[number];

export interface WorkflowStepRun {
  stepId: string;
  type: WorkflowStepType;
  name: string;
  status: WorkflowStepStatus;
  input?: unknown;
  output?: unknown;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
}
export interface WorkflowPendingApproval {
  /** Public, opaque approval id (never the internal LangGraph interrupt id). */
  id: string;
  stepId: string;
  kind: 'human_approval' | 'tool_approval' | 'agent_tool_approval';
  message: string;
  toolName?: string;
  args?: Record<string, unknown>;
  requestedAt: string;
  expiresAt: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled';
  decision?: 'approve' | 'reject';
  decidedBy?: string;
  decidedAt?: string;
  /** Pre-PR2 approval with no interrupt binding: surfaced so it is not
   *  invisible/stuck, but it can never resume the graph — a decision
   *  attempt fails the execution closed and the workflow must re-run. */
  legacy?: boolean;
}
export interface WorkflowExecution {
  id: string;
  organizationId: string;
  workflowId: string;
  workflowName: string;
  ownerId: string;
  status: WorkflowExecutionStatus;
  input: string;
  output?: unknown;
  error?: string;
  stepRuns: WorkflowStepRun[];
  /** Every approval of this execution, each decided independently. */
  pendingApprovals: WorkflowPendingApproval[];
  /** First still-pending approval (convenience/back-compat). */
  pendingApproval?: WorkflowPendingApproval;
  rerunOf?: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
}
export type WorkflowExecutionEvent =
  | { event: 'execution'; data: WorkflowExecution }
  | { event: 'error'; data: StreamErrorEvent };

export interface WorkflowValidationIssue {
  code: string;
  message: string;
  stepId?: string;
  edgeId?: string;
}

/**
 * Structural validation shared by the builder UI and the API (the API also
 * checks that referenced agents/tools/knowledge bases belong to the tenant).
 * Cycles are rejected: workflows are bounded DAGs, so a run always
 * terminates within the step limit.
 */
export function validateWorkflowDefinition(definition: WorkflowDefinition): WorkflowValidationIssue[] {
  const issues: WorkflowValidationIssue[] = [];
  const steps = definition.steps ?? [];
  const edges = definition.edges ?? [];
  const byId = new Map<string, WorkflowStep>();
  for (const step of steps) {
    if (byId.has(step.id)) {
      issues.push({ code: 'duplicate_step_id', message: `Duplicate step id "${step.id}".`, stepId: step.id });
    }
    byId.set(step.id, step);
  }
  const starts = steps.filter((s) => s.type === 'start');
  const ends = steps.filter((s) => s.type === 'end');
  if (starts.length !== 1) {
    issues.push({ code: 'start_count', message: `Workflow must have exactly one Start step (found ${starts.length}).` });
  }
  if (ends.length === 0) {
    issues.push({ code: 'end_count', message: 'Workflow must have at least one End step.' });
  }
  const outgoing = new Map<string, WorkflowEdge[]>();
  const incoming = new Map<string, WorkflowEdge[]>();
  const edgeIds = new Set<string>();
  for (const edge of edges) {
    if (edgeIds.has(edge.id)) {
      issues.push({ code: 'duplicate_edge_id', message: `Duplicate edge id "${edge.id}".`, edgeId: edge.id });
    }
    edgeIds.add(edge.id);
    if (!byId.has(edge.from) || !byId.has(edge.to)) {
      issues.push({ code: 'edge_unknown_step', message: `Edge "${edge.id}" references an unknown step.`, edgeId: edge.id });
      continue;
    }
    if (edge.from === edge.to) {
      issues.push({ code: 'edge_self', message: `Step "${edge.from}" cannot connect to itself.`, edgeId: edge.id, stepId: edge.from });
    }
    outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge]);
    incoming.set(edge.to, [...(incoming.get(edge.to) ?? []), edge]);
  }
  for (const step of steps) {
    const out = outgoing.get(step.id) ?? [];
    const inc = incoming.get(step.id) ?? [];
    if (step.type === 'start' && inc.length > 0) {
      issues.push({ code: 'start_incoming', message: 'Start step cannot have incoming connections.', stepId: step.id });
    }
    if (step.type === 'end' && out.length > 0) {
      issues.push({ code: 'end_outgoing', message: 'End step cannot have outgoing connections.', stepId: step.id });
    }
    if (step.type !== 'end' && out.length === 0) {
      issues.push({ code: 'step_dead_end', message: `Step "${step.name}" has no outgoing connection.`, stepId: step.id });
    }
    if (step.type === 'condition') {
      const labels = out.map((e) => e.label).sort();
      if (out.length !== 2 || labels[0] !== 'false' || labels[1] !== 'true') {
        issues.push({
          code: 'condition_edges',
          message: `Condition step "${step.name}" needs exactly two outgoing connections labelled "true" and "false".`,
          stepId: step.id,
        });
      }
    } else if (out.some((e) => e.label === 'true' || e.label === 'false')) {
      issues.push({
        code: 'edge_label',
        message: `Only condition steps may use true/false connection labels ("${step.name}").`,
        stepId: step.id,
      });
    }
    const c = step.config ?? {};
    const require = (ok: boolean, message: string) => {
      if (!ok) issues.push({ code: 'step_config', message, stepId: step.id });
    };
    if (step.type === 'agent') {
      require(Boolean(c.agentId), `Agent step "${step.name}" needs an agent.`);
      require(Boolean(c.prompt?.trim()), `Agent step "${step.name}" needs a prompt.`);
    }
    if (step.type === 'llm') {
      require(Boolean(c.provider), `LLM step "${step.name}" needs a provider.`);
      require(Boolean(c.model), `LLM step "${step.name}" needs a model.`);
      require(Boolean(c.prompt?.trim()), `LLM step "${step.name}" needs a prompt.`);
    }
    if (step.type === 'tool') {
      require(Boolean(c.toolName), `Tool step "${step.name}" needs a tool.`);
    }
    if (step.type === 'knowledge_search') {
      require(Boolean(c.knowledgeBaseIds?.length), `Knowledge Search step "${step.name}" needs a knowledge base.`);
      require(Boolean(c.query?.trim()), `Knowledge Search step "${step.name}" needs a query.`);
    }
    if (step.type === 'memory') {
      require(Boolean(c.agentId), `Memory step "${step.name}" needs an agent (memory is per agent + user).`);
      require(Boolean(c.memoryAction), `Memory step "${step.name}" needs a read or write action.`);
      if (c.memoryAction === 'read') require(Boolean(c.query?.trim()), `Memory read step "${step.name}" needs a query.`);
      if (c.memoryAction === 'write') require(Boolean(c.memoryContent?.trim()), `Memory write step "${step.name}" needs content.`);
    }
    if (step.type === 'condition') {
      require(Boolean(c.conditionOperator), `Condition step "${step.name}" needs an operator.`);
      if (c.conditionOperator && !['truthy', 'falsy'].includes(c.conditionOperator)) {
        require(c.conditionRight !== undefined && c.conditionRight !== '',
          `Condition step "${step.name}" needs a comparison value.`);
      }
    }
  }
  // Reachability from Start and ability to reach an End (also detects
  // disconnected steps the builder forgot to wire).
  const reach = (from: string, map: Map<string, WorkflowEdge[]>, key: 'from' | 'to') => {
    const seen = new Set<string>([from]);
    const queue = [from];
    while (queue.length) {
      const current = queue.shift()!;
      for (const edge of map.get(current) ?? []) {
        const next = edge[key === 'from' ? 'to' : 'from'];
        if (!seen.has(next)) { seen.add(next); queue.push(next); }
      }
    }
    return seen;
  };
  if (starts.length >= 1) {
    const reachable = reach(starts[0]!.id, outgoing, 'from');
    for (const step of steps) {
      if (!reachable.has(step.id)) {
        issues.push({ code: 'step_unreachable', message: `Step "${step.name}" is not connected from Start.`, stepId: step.id });
      }
    }
  }
  if (ends.length > 0) {
    const canReachEnd = new Set<string>();
    for (const end of ends) {
      for (const id of reach(end.id, incoming, 'to')) canReachEnd.add(id);
    }
    for (const step of steps) {
      if (!canReachEnd.has(step.id)) {
        issues.push({ code: 'step_no_end', message: `Step "${step.name}" cannot reach an End step.`, stepId: step.id });
      }
    }
  }
  // Cycle detection (iterative DFS): bounded DAGs only.
  const WHITE = 0; const GRAY = 1; const BLACK = 2;
  const color = new Map<string, number>(steps.map((s) => [s.id, WHITE]));
  const visit = (id: string): boolean => {
    color.set(id, GRAY);
    for (const edge of outgoing.get(id) ?? []) {
      const c = color.get(edge.to) ?? WHITE;
      if (c === GRAY) return true;
      if (c === WHITE && visit(edge.to)) return true;
    }
    color.set(id, BLACK);
    return false;
  };
  for (const step of steps) {
    if ((color.get(step.id) ?? WHITE) === WHITE && visit(step.id)) {
      issues.push({ code: 'cycle', message: 'Workflow contains a cycle; loops are not supported (bounded DAGs only).' });
      break;
    }
  }
  return issues;
}

/* ------------------------------------------------- triggers (Phase 6) */

export const TRIGGER_TYPES = ['manual', 'schedule', 'webhook', 'event'] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];
export const TRIGGER_CONCURRENCY_POLICIES = ['allow', 'skip_if_running'] as const;
export type TriggerConcurrencyPolicy = (typeof TRIGGER_CONCURRENCY_POLICIES)[number];
export const TRIGGER_JOB_STATUSES = [
  'queued', 'running', 'succeeded', 'failed', 'dead_letter', 'skipped', 'cancelled',
] as const;
export type TriggerJobStatus = (typeof TRIGGER_JOB_STATUSES)[number];

const eventTypeSchema = z.string().trim().min(1).max(120)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Event type may contain letters, digits, dot, dash and underscore');

export const createTriggerSchema = z.object({
  workflowId: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(120),
  type: z.enum(TRIGGER_TYPES),
  enabled: z.boolean().default(true),
  /** Default workflow input for schedule/manual/event firings. */
  input: z.string().max(8000).default(''),
  concurrencyPolicy: z.enum(TRIGGER_CONCURRENCY_POLICIES).default('skip_if_running'),
  maxAttempts: z.number().int().min(1).max(10).default(3),
  // schedule
  cronExpression: z.string().trim().min(9).max(120).optional(),
  timeZone: z.string().trim().min(1).max(64).optional(),
  // event
  eventType: eventTypeSchema.optional(),
  /** Only fire for events emitted by this workflow (workflow.* events). */
  sourceWorkflowId: z.string().trim().min(1).max(64).optional(),
}).strict().superRefine((v, ctx) => {
  if (v.type === 'schedule') {
    if (!v.cronExpression) ctx.addIssue({ code: 'custom', path: ['cronExpression'], message: 'Schedule triggers require a cron expression' });
    if (!v.timeZone) ctx.addIssue({ code: 'custom', path: ['timeZone'], message: 'Schedule triggers require an IANA time zone' });
  }
  if (v.type === 'event' && !v.eventType) {
    ctx.addIssue({ code: 'custom', path: ['eventType'], message: 'Event triggers require an event type' });
  }
});
export type CreateTriggerInput = z.infer<typeof createTriggerSchema>;

export const updateTriggerSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  input: z.string().max(8000).optional(),
  concurrencyPolicy: z.enum(TRIGGER_CONCURRENCY_POLICIES).optional(),
  maxAttempts: z.number().int().min(1).max(10).optional(),
  cronExpression: z.string().trim().min(9).max(120).optional(),
  timeZone: z.string().trim().min(1).max(64).optional(),
  eventType: eventTypeSchema.optional(),
  sourceWorkflowId: z.string().trim().min(1).max(64).nullable().optional(),
}).strict().refine((v) => Object.values(v).some((x) => x !== undefined),
  'At least one field must be provided');
export type UpdateTriggerInput = z.infer<typeof updateTriggerSchema>;

export const fireTriggerSchema = z.object({
  input: z.string().max(8000).optional(),
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
}).strict();
export type FireTriggerInput = z.infer<typeof fireTriggerSchema>;

export const emitEventSchema = z.object({
  type: eventTypeSchema,
  payload: z.record(z.string(), z.unknown()).default({}),
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
}).strict();
export type EmitEventInput = z.infer<typeof emitEventSchema>;

/** Public trigger shape. Webhook secrets and token hashes NEVER appear. */
export interface WorkflowTrigger {
  id: string;
  organizationId: string;
  workflowId: string;
  ownerId: string;
  name: string;
  type: TriggerType;
  enabled: boolean;
  input: string;
  concurrencyPolicy: TriggerConcurrencyPolicy;
  maxAttempts: number;
  cronExpression?: string;
  timeZone?: string;
  nextRunAt?: string;
  lastRunAt?: string;
  lastStatus?: TriggerJobStatus;
  lastError?: string;
  eventType?: string;
  sourceWorkflowId?: string;
  /** Relative receive path for webhook triggers (token is not a secret;
   *  requests still need the HMAC signature). */
  webhookPath?: string;
  createdAt: string;
  updatedAt: string;
}
/** Returned once at webhook creation/rotation: the only time the secret shows. */
export interface WebhookSecretOnce {
  webhookPath: string;
  secret: string;
  signatureHeader: string;
  signatureScheme: string;
}
export interface TriggerJob {
  id: string;
  organizationId: string;
  triggerId: string;
  workflowId: string;
  status: TriggerJobStatus;
  source: TriggerType | 'event';
  input: string;
  attempts: number;
  maxAttempts: number;
  runAt: string;
  executionId?: string;
  eventId?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}
export interface TriggerEventRecord {
  id: string;
  organizationId: string;
  type: string;
  payload: Record<string, unknown>;
  sourceWorkflowId?: string;
  actorId?: string;
  status: 'pending' | 'processed' | 'no_matching_triggers' | 'failed';
  matchedTriggerIds: string[];
  jobIds: string[];
  error?: string;
  createdAt: string;
}
