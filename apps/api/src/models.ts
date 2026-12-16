import mongoose, { Schema, Types } from 'mongoose';
import {
  AGENT_STATUSES, DOCUMENT_STATUSES, MEMORY_SOURCES, MESSAGE_ROLES, MESSAGE_STATUSES, PROVIDER_NAMES, ROLES,
  type AgentStatus, type DocumentStatus, type MemorySource, type MessageRole, type MessageStatus, type MessageSource, type ProviderName, type Role, type ToolCallRecord,
} from '@agentflow/shared';

export interface UserDoc {
  _id: Types.ObjectId; name: string; email: string; passwordHash: string;
  createdAt: Date; updatedAt: Date;
}
export interface OrganizationDoc {
  _id: Types.ObjectId; name: string; slug: string; createdBy: Types.ObjectId;
  createdAt: Date; updatedAt: Date;
}
export interface MembershipDoc {
  _id: Types.ObjectId; organizationId: Types.ObjectId; userId: Types.ObjectId; role: Role;
  createdAt: Date; updatedAt: Date;
}
export interface RefreshTokenDoc {
  _id: Types.ObjectId; userId: Types.ObjectId; organizationId?: Types.ObjectId;
  tokenHash: string; familyId: string; expiresAt: Date;
  revokedAt?: Date; replacedByTokenHash?: string; createdAt: Date; updatedAt: Date;
}

const userSchema = new Schema<UserDoc>({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  email: { type: String, required: true, trim: true, lowercase: true, unique: true, index: true },
  passwordHash: { type: String, required: true, select: false },
}, { timestamps: true });

const organizationSchema = new Schema<OrganizationDoc>({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  slug: { type: String, required: true, trim: true, lowercase: true, unique: true, index: true },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
}, { timestamps: true });

const membershipSchema = new Schema<MembershipDoc>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  role: { type: String, enum: ROLES, required: true, default: 'member' },
}, { timestamps: true });
// One membership per user per organization; tenant-scoped lookups by org first.
membershipSchema.index({ organizationId: 1, userId: 1 }, { unique: true });
membershipSchema.index({ userId: 1, organizationId: 1 });
membershipSchema.index({ organizationId: 1, role: 1 });

const refreshTokenSchema = new Schema<RefreshTokenDoc>({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization' },
  tokenHash: { type: String, required: true, unique: true, index: true },
  familyId: { type: String, required: true, index: true },
  expiresAt: { type: Date, required: true },
  revokedAt: { type: Date },
  replacedByTokenHash: { type: String },
}, { timestamps: true });
// TTL: Mongo removes expired refresh-token records automatically.
refreshTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const UserModel = (mongoose.models.User as mongoose.Model<UserDoc>) || mongoose.model<UserDoc>('User', userSchema);
export const OrganizationModel = (mongoose.models.Organization as mongoose.Model<OrganizationDoc>) || mongoose.model<OrganizationDoc>('Organization', organizationSchema);
export const MembershipModel = (mongoose.models.Membership as mongoose.Model<MembershipDoc>) || mongoose.model<MembershipDoc>('Membership', membershipSchema);
export const RefreshTokenModel = (mongoose.models.RefreshToken as mongoose.Model<RefreshTokenDoc>) || mongoose.model<RefreshTokenDoc>('RefreshToken', refreshTokenSchema);

/* ------------------------------------------------------------- Phase 2 */
export interface AgentDoc {
  _id: Types.ObjectId; organizationId: Types.ObjectId; ownerId: Types.ObjectId;
  name: string; description: string; instructions: string;
  provider: ProviderName; model: string; temperature: number; maxOutputTokens: number;
  status: AgentStatus; metadata: Record<string, unknown>;
  memoryEnabled: boolean; knowledgeBaseIds: Types.ObjectId[]; toolNames: string[];
  createdAt: Date; updatedAt: Date;
}
export interface ConversationDoc {
  _id: Types.ObjectId; organizationId: Types.ObjectId; agentId: Types.ObjectId; ownerId: Types.ObjectId;
  title: string; createdAt: Date; updatedAt: Date;
}
export interface MessageDoc {
  _id: Types.ObjectId; organizationId: Types.ObjectId; agentId: Types.ObjectId;
  conversationId: Types.ObjectId; role: MessageRole; content: string; status: MessageStatus;
  provider?: ProviderName; model?: string;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  sources?: MessageSource[]; contextWarnings?: string[]; toolCalls?: ToolCallRecord[];
  createdAt: Date; updatedAt: Date;
}

const agentSchema = new Schema<AgentDoc>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  description: { type: String, default: '', maxlength: 2000 },
  instructions: { type: String, default: '', maxlength: 8000 },
  provider: { type: String, enum: PROVIDER_NAMES, required: true },
  model: { type: String, required: true, maxlength: 128 },
  temperature: { type: Number, required: true, min: 0, max: 2, default: 0.7 },
  maxOutputTokens: { type: Number, required: true, min: 1, max: 8192, default: 1024 },
  status: { type: String, enum: AGENT_STATUSES, required: true, default: 'active' },
  metadata: { type: Schema.Types.Mixed, default: {} },
  memoryEnabled: { type: Boolean, default: true },
  knowledgeBaseIds: { type: [Schema.Types.ObjectId], ref: 'KnowledgeBase', default: [] },
  toolNames: { type: [String], default: ['calculator', 'date_time', 'knowledge_search', 'memory_search'] },
}, { timestamps: true });
// Tenant-first compound indexes: every agent query is organization-scoped.
agentSchema.index({ organizationId: 1, createdAt: -1 });
agentSchema.index({ organizationId: 1, status: 1, createdAt: -1 });
agentSchema.index({ organizationId: 1, provider: 1, createdAt: -1 });
agentSchema.index({ organizationId: 1, ownerId: 1 });

const conversationSchema = new Schema<ConversationDoc>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  agentId: { type: Schema.Types.ObjectId, ref: 'Agent', required: true },
  ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  title: { type: String, required: true, trim: true, maxlength: 200 },
}, { timestamps: true });
conversationSchema.index({ organizationId: 1, agentId: 1, ownerId: 1, updatedAt: -1 });
conversationSchema.index({ organizationId: 1, ownerId: 1, updatedAt: -1 });

const messageSchema = new Schema<MessageDoc>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  agentId: { type: Schema.Types.ObjectId, ref: 'Agent', required: true },
  conversationId: { type: Schema.Types.ObjectId, ref: 'Conversation', required: true },
  role: { type: String, enum: MESSAGE_ROLES, required: true },
  content: { type: String, default: '' },
  status: { type: String, enum: MESSAGE_STATUSES, required: true, default: 'complete' },
  provider: { type: String, enum: PROVIDER_NAMES },
  model: { type: String, maxlength: 128 },
  usage: {
    type: new Schema({
      inputTokens: Number, outputTokens: Number, totalTokens: Number,
    }, { _id: false }),
    default: undefined,
  },
  sources: { type: [Schema.Types.Mixed], default: undefined },
  contextWarnings: { type: [String], default: undefined },
  toolCalls: { type: [Schema.Types.Mixed], default: undefined },
}, { timestamps: true });
messageSchema.index({ organizationId: 1, conversationId: 1, createdAt: 1 });
messageSchema.index({ organizationId: 1, agentId: 1 });

export const AgentModel = (mongoose.models.Agent as mongoose.Model<AgentDoc>) || mongoose.model<AgentDoc>('Agent', agentSchema);
export const ConversationModel = (mongoose.models.Conversation as mongoose.Model<ConversationDoc>) || mongoose.model<ConversationDoc>('Conversation', conversationSchema);
export const MessageModel = (mongoose.models.Message as mongoose.Model<MessageDoc>) || mongoose.model<MessageDoc>('Message', messageSchema);

/* ------------------------------------------- memory + RAG (Phase 3) */
export interface MemoryDoc {
  _id: Types.ObjectId; organizationId: Types.ObjectId; agentId: Types.ObjectId;
  userId: Types.ObjectId; content: string; source: MemorySource;
  embedding?: number[]; embeddingModel?: string;
  createdAt: Date; updatedAt: Date;
}
export interface KnowledgeBaseDoc {
  _id: Types.ObjectId; organizationId: Types.ObjectId; ownerId: Types.ObjectId;
  name: string; description: string; createdAt: Date; updatedAt: Date;
}
export interface KnowledgeDocumentDoc {
  _id: Types.ObjectId; organizationId: Types.ObjectId; knowledgeBaseId: Types.ObjectId;
  ownerId: Types.ObjectId; filename: string; mimeType: string; sizeBytes: number;
  status: DocumentStatus; error?: string; chunkCount: number;
  /** Extracted text kept for reprocessing (bounded at ingestion). Never
   *  returned by the API. */
  extractedText?: string;
  createdAt: Date; updatedAt: Date;
}
export interface DocumentChunkDoc {
  _id: Types.ObjectId; organizationId: Types.ObjectId; knowledgeBaseId: Types.ObjectId;
  documentId: Types.ObjectId; filename: string; chunkIndex: number;
  content: string; embedding: number[]; embeddingModel: string;
  createdAt: Date; updatedAt: Date;
}

const memorySchema = new Schema<MemoryDoc>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  agentId: { type: Schema.Types.ObjectId, ref: 'Agent', required: true },
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  content: { type: String, required: true, maxlength: 1000 },
  source: { type: String, enum: MEMORY_SOURCES, required: true, default: 'manual' },
  embedding: { type: [Number], default: undefined },
  embeddingModel: { type: String, maxlength: 128 },
}, { timestamps: true });
memorySchema.index({ organizationId: 1, agentId: 1, userId: 1, createdAt: -1 });

const knowledgeBaseSchema = new Schema<KnowledgeBaseDoc>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  description: { type: String, default: '', maxlength: 2000 },
}, { timestamps: true });
knowledgeBaseSchema.index({ organizationId: 1, createdAt: -1 });

const knowledgeDocumentSchema = new Schema<KnowledgeDocumentDoc>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  knowledgeBaseId: { type: Schema.Types.ObjectId, ref: 'KnowledgeBase', required: true },
  ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  filename: { type: String, required: true, maxlength: 255 },
  mimeType: { type: String, required: true, maxlength: 128 },
  sizeBytes: { type: Number, required: true, min: 0 },
  status: { type: String, enum: DOCUMENT_STATUSES, required: true, default: 'pending' },
  error: { type: String, maxlength: 500 },
  chunkCount: { type: Number, required: true, default: 0, min: 0 },
  extractedText: { type: String, select: false },
}, { timestamps: true });
knowledgeDocumentSchema.index({ organizationId: 1, knowledgeBaseId: 1, createdAt: -1 });

const documentChunkSchema = new Schema<DocumentChunkDoc>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  knowledgeBaseId: { type: Schema.Types.ObjectId, ref: 'KnowledgeBase', required: true },
  documentId: { type: Schema.Types.ObjectId, ref: 'KnowledgeDocument', required: true },
  filename: { type: String, required: true, maxlength: 255 },
  chunkIndex: { type: Number, required: true, min: 0 },
  content: { type: String, required: true },
  embedding: { type: [Number], required: true },
  embeddingModel: { type: String, required: true, maxlength: 128 },
}, { timestamps: true });
documentChunkSchema.index({ organizationId: 1, knowledgeBaseId: 1 });
documentChunkSchema.index({ organizationId: 1, documentId: 1, chunkIndex: 1 });

export const MemoryModel = (mongoose.models.Memory as mongoose.Model<MemoryDoc>) || mongoose.model<MemoryDoc>('Memory', memorySchema);
export const KnowledgeBaseModel = (mongoose.models.KnowledgeBase as mongoose.Model<KnowledgeBaseDoc>) || mongoose.model<KnowledgeBaseDoc>('KnowledgeBase', knowledgeBaseSchema);
export const KnowledgeDocumentModel = (mongoose.models.KnowledgeDocument as mongoose.Model<KnowledgeDocumentDoc>) || mongoose.model<KnowledgeDocumentDoc>('KnowledgeDocument', knowledgeDocumentSchema);
export const DocumentChunkModel = (mongoose.models.DocumentChunk as mongoose.Model<DocumentChunkDoc>) || mongoose.model<DocumentChunkDoc>('DocumentChunk', documentChunkSchema);

/* ------------------------------------------------------- tools (Phase 4) */
export interface ToolSettingDoc {
  _id: Types.ObjectId; organizationId: Types.ObjectId; toolName: string;
  enabled: boolean; updatedBy: Types.ObjectId;
  createdAt: Date; updatedAt: Date;
}
export interface ToolApprovalDoc {
  _id: Types.ObjectId; organizationId: Types.ObjectId; conversationId: Types.ObjectId;
  messageId: Types.ObjectId; agentId: Types.ObjectId; userId: Types.ObjectId;
  toolCallId: string; toolName: string;
  args: Record<string, unknown>;
  /** Serialized model context at the pause point, for honest resumption. */
  contextMessages: unknown[];
  /** Tool-call records accumulated before the pause. */
  priorToolCalls: ToolCallRecord[];
  /** Sibling calls from the same model round after the sensitive one,
   *  resolved on resume so no tool call is left unanswered. */
  pendingToolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  expiresAt: Date;
  egressEnvelopeHash?: string;
  taintSources?: Array<{ id: string; kind: string; content: string }>;
  createdAt: Date; updatedAt: Date;
}

const toolSettingSchema = new Schema<ToolSettingDoc>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  toolName: { type: String, required: true, maxlength: 64 },
  enabled: { type: Boolean, required: true, default: true },
  updatedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });
toolSettingSchema.index({ organizationId: 1, toolName: 1 }, { unique: true });

const toolApprovalSchema = new Schema<ToolApprovalDoc>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  conversationId: { type: Schema.Types.ObjectId, ref: 'Conversation', required: true },
  messageId: { type: Schema.Types.ObjectId, ref: 'Message', required: true },
  agentId: { type: Schema.Types.ObjectId, ref: 'Agent', required: true },
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  toolCallId: { type: String, required: true, maxlength: 128 },
  toolName: { type: String, required: true, maxlength: 64 },
  args: { type: Schema.Types.Mixed, default: {} },
  contextMessages: { type: [Schema.Types.Mixed], default: [] },
  priorToolCalls: { type: Schema.Types.Mixed, default: [] },
  pendingToolCalls: { type: Schema.Types.Mixed, default: [] },
  status: { type: String, enum: ['pending', 'approved', 'rejected', 'expired'], required: true, default: 'pending' },
  expiresAt: { type: Date, required: true },
  egressEnvelopeHash: { type: String, maxlength: 128 },
  taintSources: { type: Schema.Types.Mixed, default: undefined },
}, { timestamps: true });
toolApprovalSchema.index({ organizationId: 1, conversationId: 1, status: 1 });
toolApprovalSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const ToolSettingModel = (mongoose.models.ToolSetting as mongoose.Model<ToolSettingDoc>) || mongoose.model<ToolSettingDoc>('ToolSetting', toolSettingSchema);
export const ToolApprovalModel = (mongoose.models.ToolApproval as mongoose.Model<ToolApprovalDoc>) || mongoose.model<ToolApprovalDoc>('ToolApproval', toolApprovalSchema);

/* ------------------------------------------------- workflows (Phase 5) */
import type {
  WorkflowDefinition, WorkflowExecutionStatus, WorkflowPendingApproval, WorkflowStepRun,
} from '@agentflow/shared';

export interface WorkflowDoc {
  _id: Types.ObjectId; organizationId: Types.ObjectId; ownerId: Types.ObjectId;
  name: string; description: string; definition: WorkflowDefinition;
  /** Internal skip_if_running reservation (never API-exposed): held only
   *  while a trigger job checks for active executions and starts its
   *  run, so concurrent jobs cannot all observe zero active runs. */
  runReservationToken?: string;
  runReservationLeaseUntil?: Date;
  createdAt: Date; updatedAt: Date;
}
export interface WorkflowExecutionDoc {
  _id: Types.ObjectId; organizationId: Types.ObjectId; workflowId: Types.ObjectId;
  ownerId: Types.ObjectId; workflowName: string;
  /** Definition snapshot at run time: editing the workflow afterwards
   *  never changes what a paused execution resumes. */
  definition: WorkflowDefinition;
  status: WorkflowExecutionStatus;
  input: string; output?: unknown; error?: string;
  stepRuns: WorkflowStepRun[];
  pendingApproval?: WorkflowPendingApproval;
  /** Internal approval records incl. LangGraph interrupt/checkpoint ids (never API-exposed raw). */
  approvals?: Array<WorkflowPendingApproval & { interruptId: string; checkpointId?: string }>;
  /** Legacy single agent-approval resume data (pre-PR2 fix; read only
   *  when unambiguous, never written). Never API-exposed. */
  agentApproval?: { conversationId: string; approvalId: string };
  /** Per-step agent tool-approval bindings: each interrupt raised by an
   *  agent step binds to that step's own conversation/approval, so a
   *  parallel sibling can neither consume nor overwrite it. */
  agentApprovals?: Array<{ stepId: string; conversationId: string; approvalId: string }>;
  cancelRequested: boolean;
  /** Drive lease (never API-exposed): the process currently driving a
   *  queued/running execution renews it; an expired lease means that
   *  process died (e.g. after claiming an approval, before/during the
   *  LangGraph resume) and recovery fails the execution closed instead
   *  of leaving it running forever or resuming it twice. */
  runOwnerId?: string;
  runLeaseUntil?: Date;
  idempotencyKey?: string;
  rerunOf?: Types.ObjectId;
  startedAt?: Date; finishedAt?: Date;
  createdAt: Date; updatedAt: Date;
}
export interface WorkflowCheckpointDoc {
  _id: Types.ObjectId;
  threadId: string; checkpointNs: string; checkpointId: string;
  parentCheckpointId?: string;
  checkpointType: string; checkpointData: string;
  metadataType: string; metadataData: string;
  checkpointCreatedAt: string;
  createdAt: Date; updatedAt: Date;
}
export interface WorkflowCheckpointWriteDoc {
  _id: Types.ObjectId;
  threadId: string; checkpointNs: string; checkpointId: string;
  taskId: string; idx: number; channel: string;
  valueType: string; valueData: string;
  createdAt: Date; updatedAt: Date;
}

const workflowSchema = new Schema<WorkflowDoc>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  description: { type: String, default: '', maxlength: 2000 },
  definition: { type: Schema.Types.Mixed, required: true },
  runReservationToken: { type: String },
  runReservationLeaseUntil: { type: Date },
  // minimize:false — Mongoose otherwise strips empty objects from the
  // Mixed definition (e.g. a start/end step's config: {}), and the
  // stored definition then crashes run validation on read-back.
}, { timestamps: true, minimize: false });
workflowSchema.index({ organizationId: 1, createdAt: -1 });

const workflowExecutionSchema = new Schema<WorkflowExecutionDoc>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  workflowId: { type: Schema.Types.ObjectId, ref: 'Workflow', required: true },
  ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  workflowName: { type: String, required: true, maxlength: 120 },
  definition: { type: Schema.Types.Mixed, required: true },
  status: {
    type: String,
    enum: ['queued', 'running', 'waiting_approval', 'completed', 'failed', 'cancelled'],
    required: true, default: 'queued',
  },
  input: { type: String, default: '', maxlength: 8000 },
  output: { type: Schema.Types.Mixed },
  error: { type: String, maxlength: 1000 },
  stepRuns: { type: Schema.Types.Mixed, default: [] },
  pendingApproval: { type: Schema.Types.Mixed },
  approvals: { type: Schema.Types.Mixed, default: [] },
  agentApproval: { type: Schema.Types.Mixed },
  agentApprovals: { type: Schema.Types.Mixed, default: [] },
  cancelRequested: { type: Boolean, default: false },
  runOwnerId: { type: String },
  runLeaseUntil: { type: Date },
  idempotencyKey: { type: String, maxlength: 128 },
  rerunOf: { type: Schema.Types.ObjectId, ref: 'WorkflowExecution' },
  startedAt: { type: Date },
  finishedAt: { type: Date },
  // See workflowSchema: keep empty config objects in the definition
  // snapshot (and empty approval args) exactly as written.
}, { timestamps: true, minimize: false });
workflowExecutionSchema.index({ organizationId: 1, workflowId: 1, createdAt: -1 });
workflowExecutionSchema.index({ organizationId: 1, ownerId: 1, createdAt: -1 });
// Idempotent run creation: one execution per (org, workflow, key).
workflowExecutionSchema.index(
  { organizationId: 1, workflowId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $exists: true } } },
);

const workflowCheckpointSchema = new Schema<WorkflowCheckpointDoc>({
  threadId: { type: String, required: true },
  checkpointNs: { type: String, default: '' },
  checkpointId: { type: String, required: true },
  parentCheckpointId: { type: String },
  checkpointType: { type: String, required: true },
  checkpointData: { type: String, required: true },
  metadataType: { type: String, required: true },
  metadataData: { type: String, required: true },
  checkpointCreatedAt: { type: String, required: true },
}, { timestamps: true });
// The unique index also serves latest-checkpoint lookup: checkpoint ids
// are time-ordered (uuid6), so sorting checkpointId descending within a
// thread/namespace (reverse index scan) yields the newest checkpoint.
workflowCheckpointSchema.index(
  { threadId: 1, checkpointNs: 1, checkpointId: 1 }, { unique: true });

const workflowCheckpointWriteSchema = new Schema<WorkflowCheckpointWriteDoc>({
  threadId: { type: String, required: true },
  checkpointNs: { type: String, default: '' },
  checkpointId: { type: String, required: true },
  taskId: { type: String, required: true },
  idx: { type: Number, required: true },
  channel: { type: String, required: true },
  valueType: { type: String, required: true },
  valueData: { type: String, required: true },
}, { timestamps: true });
workflowCheckpointWriteSchema.index(
  { threadId: 1, checkpointNs: 1, checkpointId: 1, taskId: 1, idx: 1 }, { unique: true });

export const WorkflowModel = (mongoose.models.Workflow as mongoose.Model<WorkflowDoc>) || mongoose.model<WorkflowDoc>('Workflow', workflowSchema);
export const WorkflowExecutionModel = (mongoose.models.WorkflowExecution as mongoose.Model<WorkflowExecutionDoc>) || mongoose.model<WorkflowExecutionDoc>('WorkflowExecution', workflowExecutionSchema);
export const WorkflowCheckpointModel = (mongoose.models.WorkflowCheckpoint as mongoose.Model<WorkflowCheckpointDoc>) || mongoose.model<WorkflowCheckpointDoc>('WorkflowCheckpoint', workflowCheckpointSchema);
export const WorkflowCheckpointWriteModel = (mongoose.models.WorkflowCheckpointWrite as mongoose.Model<WorkflowCheckpointWriteDoc>) || mongoose.model<WorkflowCheckpointWriteDoc>('WorkflowCheckpointWrite', workflowCheckpointWriteSchema);

/* ------------------------------------------------- triggers (Phase 6) */
import type {
  TriggerConcurrencyPolicy, TriggerJobStatus, TriggerType,
} from '@agentflow/shared';

export interface WorkflowTriggerDoc {
  _id: Types.ObjectId; organizationId: Types.ObjectId; workflowId: Types.ObjectId;
  ownerId: Types.ObjectId; name: string; type: TriggerType; enabled: boolean;
  input: string; concurrencyPolicy: TriggerConcurrencyPolicy; maxAttempts: number;
  cronExpression?: string; timeZone?: string;
  nextRunAt?: Date; lastRunAt?: Date; lastStatus?: TriggerJobStatus; lastError?: string;
  eventType?: string; sourceWorkflowId?: Types.ObjectId;
  /** SHA-256 of the public webhook token (lookup key, not a secret). */
  webhookTokenHash?: string;
  /** AES-256-GCM ciphertext of the HMAC secret; never API-exposed. */
  webhookSecretCipher?: string;
  createdAt: Date; updatedAt: Date;
}
export interface TriggerJobDoc {
  _id: Types.ObjectId; organizationId: Types.ObjectId; triggerId: Types.ObjectId;
  workflowId: Types.ObjectId; ownerId: Types.ObjectId; actorId?: string;
  status: TriggerJobStatus; source: TriggerType;
  input: string; attempts: number; maxAttempts: number;
  runAt: Date; leaseUntil?: Date; executionId?: Types.ObjectId; eventId?: Types.ObjectId;
  idempotencyKey: string; lastError?: string;
  finishedAt?: Date; createdAt: Date; updatedAt: Date;
}
export interface TriggerEventDoc {
  _id: Types.ObjectId; organizationId: Types.ObjectId; type: string;
  payload: Record<string, unknown>; sourceWorkflowId?: Types.ObjectId; actorId?: string;
  status: 'pending' | 'processed' | 'no_matching_triggers' | 'failed';
  matchedTriggerIds: Types.ObjectId[]; jobIds: Types.ObjectId[];
  idempotencyKey?: string; error?: string;
  /** Internal fan-out claim (never API-exposed): a pending/failed event
   *  whose lease expired can be resumed by an idempotent retry. */
  fanoutToken?: string; fanoutLeaseUntil?: Date;
  createdAt: Date; updatedAt: Date;
}

const workflowTriggerSchema = new Schema<WorkflowTriggerDoc>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  workflowId: { type: Schema.Types.ObjectId, ref: 'Workflow', required: true },
  ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  type: { type: String, enum: ['manual', 'schedule', 'webhook', 'event'], required: true },
  enabled: { type: Boolean, default: true },
  input: { type: String, default: '', maxlength: 8000 },
  concurrencyPolicy: { type: String, enum: ['allow', 'skip_if_running'], default: 'skip_if_running' },
  maxAttempts: { type: Number, default: 3, min: 1, max: 10 },
  cronExpression: { type: String, maxlength: 120 },
  timeZone: { type: String, maxlength: 64 },
  nextRunAt: { type: Date },
  lastRunAt: { type: Date },
  lastStatus: { type: String },
  lastError: { type: String, maxlength: 1000 },
  eventType: { type: String, maxlength: 120 },
  sourceWorkflowId: { type: Schema.Types.ObjectId, ref: 'Workflow' },
  webhookTokenHash: { type: String },
  webhookSecretCipher: { type: String },
}, { timestamps: true });
workflowTriggerSchema.index({ organizationId: 1, workflowId: 1, createdAt: -1 });
workflowTriggerSchema.index({ type: 1, enabled: 1, nextRunAt: 1 });
workflowTriggerSchema.index({ organizationId: 1, type: 1, eventType: 1, enabled: 1 });
workflowTriggerSchema.index(
  { webhookTokenHash: 1 },
  { unique: true, partialFilterExpression: { webhookTokenHash: { $exists: true } } },
);

const triggerJobSchema = new Schema<TriggerJobDoc>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  triggerId: { type: Schema.Types.ObjectId, ref: 'WorkflowTrigger', required: true },
  workflowId: { type: Schema.Types.ObjectId, ref: 'Workflow', required: true },
  ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  actorId: { type: String, maxlength: 64 },
  status: {
    type: String,
    enum: ['queued', 'running', 'succeeded', 'failed', 'dead_letter', 'skipped', 'cancelled'],
    required: true, default: 'queued',
  },
  source: { type: String, enum: ['manual', 'schedule', 'webhook', 'event'], required: true },
  input: { type: String, default: '', maxlength: 8000 },
  attempts: { type: Number, default: 0 },
  maxAttempts: { type: Number, default: 3 },
  runAt: { type: Date, required: true },
  leaseUntil: { type: Date },
  executionId: { type: Schema.Types.ObjectId, ref: 'WorkflowExecution' },
  eventId: { type: Schema.Types.ObjectId, ref: 'TriggerEvent' },
  idempotencyKey: { type: String, required: true, maxlength: 200 },
  lastError: { type: String, maxlength: 1000 },
  finishedAt: { type: Date },
}, { timestamps: true });
// Durable queue claim scan + one job per (org, idempotency key) ever.
triggerJobSchema.index({ status: 1, runAt: 1 });
triggerJobSchema.index({ organizationId: 1, triggerId: 1, createdAt: -1 });
triggerJobSchema.index({ organizationId: 1, idempotencyKey: 1 }, { unique: true });

const triggerEventSchema = new Schema<TriggerEventDoc>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  type: { type: String, required: true, maxlength: 120 },
  payload: { type: Schema.Types.Mixed, default: {} },
  sourceWorkflowId: { type: Schema.Types.ObjectId, ref: 'Workflow' },
  actorId: { type: String, maxlength: 64 },
  status: { type: String, enum: ['pending', 'processed', 'no_matching_triggers', 'failed'], required: true },
  matchedTriggerIds: { type: [Schema.Types.ObjectId], default: [] },
  jobIds: { type: [Schema.Types.ObjectId], default: [] },
  idempotencyKey: { type: String, maxlength: 200 },
  error: { type: String, maxlength: 1000 },
  fanoutToken: { type: String },
  fanoutLeaseUntil: { type: Date },
}, { timestamps: true });
triggerEventSchema.index({ organizationId: 1, createdAt: -1 });
triggerEventSchema.index(
  { organizationId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $exists: true } } },
);

export const WorkflowTriggerModel = (mongoose.models.WorkflowTrigger as mongoose.Model<WorkflowTriggerDoc>) || mongoose.model<WorkflowTriggerDoc>('WorkflowTrigger', workflowTriggerSchema);
export const TriggerJobModel = (mongoose.models.TriggerJob as mongoose.Model<TriggerJobDoc>) || mongoose.model<TriggerJobDoc>('TriggerJob', triggerJobSchema);
export const TriggerEventModel = (mongoose.models.TriggerEvent as mongoose.Model<TriggerEventDoc>) || mongoose.model<TriggerEventDoc>('TriggerEvent', triggerEventSchema);
