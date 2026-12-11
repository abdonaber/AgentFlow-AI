import { isSupportedModel, isValidTemperature, SUPPORTED_MODELS, TEMPERATURE_RANGE } from '@agentflow/ai';
import {
  API_ERROR_CODES, DEFAULT_CONVERSATION_TITLE, hasRoleAtLeast, paginate,
  type Agent, type Conversation, type CreateAgentInput, type ListAgentsQuery, type Message,
  type ToolApprovalInfo,
  type Paginated, type Role, type UpdateAgentInput,
} from '@agentflow/shared';
import { ApiError } from '../errors.js';
import type {
  AgentRecord, AgentRepository, ConversationRecord, ConversationRepository,
  MessageRecord, MessageRepository, ToolApprovalRepository,
} from '../repositories.js';
import { redactForLog } from '../tools/registry.js';

/** Most recent messages returned by GET /conversations/:id. */
export const MAX_CONVERSATION_MESSAGES = 500;

export function toAgentSummary(a: AgentRecord): Agent {
  return {
    id: a.id, organizationId: a.organizationId, ownerId: a.ownerId, name: a.name,
    description: a.description, instructions: a.instructions, provider: a.provider,
    model: a.model, temperature: a.temperature, maxOutputTokens: a.maxOutputTokens,
    status: a.status, metadata: a.metadata,
    memoryEnabled: a.memoryEnabled ?? true, knowledgeBaseIds: a.knowledgeBaseIds ?? [],
    toolNames: a.toolNames ?? ['calculator', 'date_time', 'knowledge_search', 'memory_search'],
    createdAt: a.createdAt.toISOString(), updatedAt: a.updatedAt.toISOString(),
  };
}
export function toConversationSummary(c: ConversationRecord): Conversation {
  return {
    id: c.id, organizationId: c.organizationId, agentId: c.agentId, ownerId: c.ownerId,
    title: c.title, createdAt: c.createdAt.toISOString(), updatedAt: c.updatedAt.toISOString(),
  };
}
export function toMessageSummary(m: MessageRecord): Message {
  return {
    id: m.id, conversationId: m.conversationId, role: m.role, content: m.content,
    status: m.status,
    ...(m.provider ? { provider: m.provider } : {}),
    ...(m.model ? { model: m.model } : {}),
    ...(m.usage ? { usage: m.usage } : {}),
    ...(m.sources?.length ? { sources: m.sources } : {}),
    ...(m.contextWarnings?.length ? { contextWarnings: m.contextWarnings } : {}),
    ...(m.toolCalls?.length ? { toolCalls: m.toolCalls } : {}),
    createdAt: m.createdAt.toISOString(),
  };
}

function assertValidTemperature(provider: AgentRecord['provider'], temperature: number): void {
  if (!isValidTemperature(provider, temperature)) {
    const range = TEMPERATURE_RANGE[provider];
    throw new ApiError(422, API_ERROR_CODES.VALIDATION_ERROR,
      `Temperature ${temperature} is out of range for provider "${provider}" (${range.min}..${range.max})`);
  }
}

function assertSupportedModel(provider: AgentRecord['provider'], model: string): void {
  if (!isSupportedModel(provider, model)) {
    throw new ApiError(422, API_ERROR_CODES.UNSUPPORTED_MODEL,
      `Model "${model}" is not supported for provider "${provider}". Supported: ${SUPPORTED_MODELS[provider].join(', ')}`);
  }
}

/**
 * Agent CRUD. Authorization model (documented): any organization member may
 * list/view/run agents and create their own; only the agent's owner or an
 * organization admin/owner may update or delete it. Agents of another
 * organization are indistinguishable from missing ones (404, no existence
 * leak) because every repository query is tenant-scoped.
 */
export class AgentService {
  constructor(
    private readonly agents: AgentRepository,
    private readonly conversations: ConversationRepository,
    private readonly messages: MessageRepository,
    /** Phase 3 hooks (optional): validate KB links, cascade memory delete. */
    private readonly hooks?: {
      assertKnowledgeBasesExist?: (organizationId: string, ids: string[]) => Promise<void>;
      deleteMemoriesByAgent?: (organizationId: string, agentId: string) => Promise<number>;
      /** Phase 4: validate + dedupe tool names against the registry. */
      assertToolNamesValid?: (toolNames: string[]) => string[];
      deleteApprovalsByAgent?: (organizationId: string, agentId: string) => Promise<number>;
    },
  ) {}

  async create(organizationId: string, ownerId: string, input: CreateAgentInput): Promise<Agent> {
    assertSupportedModel(input.provider, input.model);
    assertValidTemperature(input.provider, input.temperature);
    if (input.knowledgeBaseIds.length > 0) {
      await this.hooks?.assertKnowledgeBasesExist?.(organizationId, input.knowledgeBaseIds);
    }
    const toolNames = this.hooks?.assertToolNamesValid
      ? this.hooks.assertToolNamesValid(input.toolNames)
      : input.toolNames;
    const record = await this.agents.create({ organizationId, ownerId, ...input, toolNames });
    return toAgentSummary(record);
  }

  async list(organizationId: string, query: ListAgentsQuery): Promise<Paginated<Agent>> {
    const { items, total } = await this.agents.list(organizationId, query, query.page, query.limit);
    return paginate(items.map(toAgentSummary), query.page, query.limit, total);
  }

  async getRecord(organizationId: string, id: string): Promise<AgentRecord> {
    const record = await this.agents.findById(organizationId, id);
    if (!record) throw ApiError.notFound('Agent not found');
    return record;
  }
  async get(organizationId: string, id: string): Promise<Agent> {
    return toAgentSummary(await this.getRecord(organizationId, id));
  }

  private assertCanModify(record: AgentRecord, userId: string, role: Role): void {
    if (record.ownerId !== userId && !hasRoleAtLeast(role, 'admin')) {
      throw ApiError.forbidden('Only the agent owner or an organization admin can modify this agent');
    }
  }

  async update(organizationId: string, id: string, userId: string, role: Role, input: UpdateAgentInput): Promise<Agent> {
    const existing = await this.getRecord(organizationId, id);
    this.assertCanModify(existing, userId, role);
    const provider = input.provider ?? existing.provider;
    const model = input.model ?? existing.model;
    assertSupportedModel(provider, model);
    assertValidTemperature(provider, input.temperature ?? existing.temperature);
    if (input.knowledgeBaseIds && input.knowledgeBaseIds.length > 0) {
      await this.hooks?.assertKnowledgeBasesExist?.(organizationId, input.knowledgeBaseIds);
    }
    const patch = input.toolNames && this.hooks?.assertToolNamesValid
      ? { ...input, toolNames: this.hooks.assertToolNamesValid(input.toolNames) }
      : input;
    const updated = await this.agents.update(organizationId, id, patch);
    if (!updated) throw ApiError.notFound('Agent not found');
    return toAgentSummary(updated);
  }

  /** Deletes the agent plus all its conversations and messages (cascade). */
  async delete(organizationId: string, id: string, userId: string, role: Role): Promise<void> {
    const existing = await this.getRecord(organizationId, id);
    this.assertCanModify(existing, userId, role);
    await this.messages.deleteByAgent(organizationId, id);
    await this.conversations.deleteByAgent(organizationId, id);
    await this.hooks?.deleteMemoriesByAgent?.(organizationId, id);
    await this.hooks?.deleteApprovalsByAgent?.(organizationId, id);
    await this.agents.delete(organizationId, id);
  }
}

/**
 * Conversations are private to their owner within the tenant — even
 * organization admins cannot read another member's conversation (404).
 */
export class ConversationService {
  constructor(
    private readonly agents: AgentRepository,
    private readonly conversations: ConversationRepository,
    private readonly messages: MessageRepository,
    /** Phase 4: restore a pending tool approval when a thread reloads. */
    private readonly approvals?: ToolApprovalRepository,
  ) {}

  async create(organizationId: string, agentId: string, ownerId: string, title?: string): Promise<Conversation> {
    const agent = await this.agents.findById(organizationId, agentId);
    if (!agent) throw ApiError.notFound('Agent not found');
    const record = await this.conversations.create({
      organizationId, agentId, ownerId, title: title ?? DEFAULT_CONVERSATION_TITLE,
    });
    return toConversationSummary(record);
  }

  async listForAgent(
    organizationId: string, agentId: string, ownerId: string, page: number, limit: number,
  ): Promise<Paginated<Conversation>> {
    const agent = await this.agents.findById(organizationId, agentId);
    if (!agent) throw ApiError.notFound('Agent not found');
    const { items, total } = await this.conversations.listForAgent(organizationId, agentId, ownerId, page, limit);
    return paginate(items.map(toConversationSummary), page, limit, total);
  }

  async getOwnedRecord(organizationId: string, id: string, ownerId: string): Promise<ConversationRecord> {
    const record = await this.conversations.findOwned(organizationId, id, ownerId);
    if (!record) throw ApiError.notFound('Conversation not found');
    return record;
  }

  async getWithMessages(organizationId: string, id: string, ownerId: string) {
    const conversation = await this.getOwnedRecord(organizationId, id, ownerId);
    const messages = await this.messages.listByConversation(organizationId, id, MAX_CONVERSATION_MESSAGES);
    const pending = this.approvals
      ? await this.approvals.findPendingForConversation(organizationId, id, ownerId)
      : null;
    const pendingApproval: ToolApprovalInfo | undefined = pending ? {
      id: pending.id, conversationId: pending.conversationId,
      messageId: pending.messageId, toolName: pending.toolName,
      args: redactForLog(pending.args) as Record<string, unknown>,
      expiresAt: pending.expiresAt.toISOString(),
    } : undefined;
    return {
      conversation: toConversationSummary(conversation),
      messages: messages.map(toMessageSummary),
      ...(pendingApproval ? { pendingApproval } : {}),
    };
  }

  async delete(organizationId: string, id: string, ownerId: string): Promise<void> {
    await this.getOwnedRecord(organizationId, id, ownerId);
    await this.messages.deleteByConversation(organizationId, id);
    await this.conversations.delete(organizationId, id);
  }
}
