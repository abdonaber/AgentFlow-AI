/**
 * API contract types for the AgentFlow console.
 *
 * These mirror the server contract exactly (auth shapes verified against
 * apps/api/src/routes/auth.ts, auth/service.ts and routes/organizations.ts;
 * agents/conversations/providers per the Phase 2 contract). The web app does
 * not import server packages — this file is the client-side source of truth.
 */

export type Role = 'owner' | 'admin' | 'member';

export interface UserSummary {
  id: string;
  name: string;
  email: string;
  createdAt: string;
}

export interface OrganizationSummary {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
}

/** POST /api/v1/auth/register and /login response `data`. */
export interface AuthResult {
  user: UserSummary;
  organization: OrganizationSummary;
  role: Role;
  tokens: AuthTokens;
}

/** One entry of GET /api/v1/me `organizations` / GET /api/v1/organizations. */
export interface OrganizationMembership {
  organization: OrganizationSummary;
  role: Role;
}

export interface MeResult {
  user: UserSummary;
  organizations: OrganizationMembership[];
}

/** What the browser persists between visits (localStorage). */
export interface Session {
  accessToken: string;
  refreshToken: string;
  user: UserSummary;
  organization: OrganizationSummary;
  role: Role;
  organizations: OrganizationMembership[];
}

export interface Pagination {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface Paginated<T> {
  items: T[];
  pagination: Pagination;
}

/* ------------------------------------------------------------------ agents */

export type ProviderName = 'anthropic' | 'openai' | 'google';
export type AgentStatus = 'active' | 'disabled';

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

export interface AgentInput {
  name: string;
  description: string;
  instructions: string;
  provider: ProviderName;
  model: string;
  temperature: number;
  maxOutputTokens: number;
  status: AgentStatus;
  memoryEnabled: boolean;
  knowledgeBaseIds: string[];
  toolNames: string[];
}

/** Safe built-in tools pre-selected for a newly created agent (Phase 4). */
export const DEFAULT_AGENT_TOOL_NAMES: string[] = [
  'calculator',
  'date_time',
  'knowledge_search',
  'memory_search',
];

export interface AgentListParams {
  search?: string;
  status?: AgentStatus;
  provider?: ProviderName;
  page?: number;
  limit?: number;
}

export interface ProviderInfo {
  name: ProviderName;
  configured: boolean;
  models: string[];
  defaultModel: string;
}

/* ------------------------------------------------------------ conversations */

export interface Conversation {
  id: string;
  organizationId: string;
  agentId: string;
  ownerId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export type MessageRole = 'user' | 'assistant';
export type MessageStatus = 'complete' | 'incomplete' | 'failed';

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
  usage?: Record<string, unknown> | null;
  sources?: MessageSource[];
  contextWarnings?: string[];
  toolCalls?: ToolCallRecord[];
  createdAt: string;
}

export interface ConversationDetail {
  conversation: Conversation;
  messages: Message[];
  /** Sensitive tool call still awaiting the user's decision, restored
   *  after reload / conversation switch (Phase 4). */
  pendingApproval?: ToolApprovalInfo;
}

export interface StreamDone {
  userMessage: Message;
  assistantMessage: Message;
  /** Present when the reply paused on a sensitive tool call (Phase 4). */
  approval?: ToolApprovalInfo;
}

/* ------------------------------------------------------ tool calling (Phase 4) */

export interface ToolInfo {
  name: string;
  title: string;
  description: string;
  category: string;
  /** JSON Schema describing the tool's inputs. */
  parameters: Record<string, unknown>;
  outputDescription: string;
  /** Whether an organization admin has enabled this tool for the org. */
  orgEnabled: boolean;
  /** Whether the server has the configuration (keys etc.) this tool needs. */
  configured: boolean;
  configurationHint?: string;
  /** Sensitive tools require explicit user approval before each call. */
  sensitive: boolean;
  defaultEnabledForAgent: boolean;
  minRole: Role;
}

export type ToolCallStatus = 'completed' | 'failed' | 'awaiting_approval' | 'denied';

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

/** A sensitive tool call paused until the user approves or rejects it. */
export interface ToolApprovalInfo {
  id: string;
  conversationId: string;
  messageId: string;
  toolName: string;
  args: Record<string, unknown>;
  expiresAt: string;
}

/* ------------------------------------------------------ memory + RAG (Phase 3) */
export interface MemoryEntry {
  id: string;
  organizationId: string;
  agentId: string;
  userId: string;
  content: string;
  source: 'manual' | 'extracted';
  createdAt: string;
  updatedAt: string;
}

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

export type DocumentStatus = 'pending' | 'processing' | 'completed' | 'failed';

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

/* ------------------------------------------------- workflows (Phase 5) */
export type WorkflowStepType =
  | 'start' | 'agent' | 'llm' | 'tool' | 'condition'
  | 'knowledge_search' | 'memory' | 'human_approval' | 'end';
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
  conditionOperator?: string;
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
export interface WorkflowEdge { id: string; from: string; to: string; label?: string }
export interface WorkflowDefinition { steps: WorkflowStep[]; edges: WorkflowEdge[] }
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
export type WorkflowExecutionStatus =
  | 'queued' | 'running' | 'waiting_approval' | 'completed' | 'failed' | 'cancelled';
export interface WorkflowStepRun {
  stepId: string;
  type: WorkflowStepType;
  name: string;
  status: string;
  input?: unknown;
  output?: unknown;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
}
export interface WorkflowPendingApproval {
  id: string;
  stepId: string;
  kind: string;
  message: string;
  toolName?: string;
  args?: Record<string, unknown>;
  requestedAt: string;
  expiresAt: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled';
  decision?: 'approve' | 'reject';
  decidedBy?: string;
  decidedAt?: string;
  /** Pre-PR2 approval, no interrupt binding: shown for visibility but
   *  never resumable — deciding fails the execution; re-run instead. */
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
  pendingApprovals: WorkflowPendingApproval[];
  pendingApproval?: WorkflowPendingApproval;
  rerunOf?: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
}
export interface WorkflowValidationIssue {
  code: string;
  message: string;
  stepId?: string;
  edgeId?: string;
}

/* ------------------------------------------------- triggers (Phase 6) */
export type TriggerType = 'manual' | 'schedule' | 'webhook' | 'event';
export type TriggerJobStatus =
  | 'queued' | 'running' | 'succeeded' | 'failed' | 'dead_letter' | 'skipped' | 'cancelled';
export interface WorkflowTrigger {
  id: string;
  organizationId: string;
  workflowId: string;
  ownerId: string;
  name: string;
  type: TriggerType;
  enabled: boolean;
  input: string;
  concurrencyPolicy: 'allow' | 'skip_if_running';
  maxAttempts: number;
  cronExpression?: string;
  timeZone?: string;
  nextRunAt?: string;
  lastRunAt?: string;
  lastStatus?: TriggerJobStatus;
  lastError?: string;
  eventType?: string;
  sourceWorkflowId?: string;
  webhookPath?: string;
  createdAt: string;
  updatedAt: string;
}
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
  source: TriggerType;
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
  status: 'pending' | 'processed' | 'no_matching_triggers' | 'failed';
  matchedTriggerIds: string[];
  jobIds: string[];
  error?: string;
  createdAt: string;
}
