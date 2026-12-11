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
