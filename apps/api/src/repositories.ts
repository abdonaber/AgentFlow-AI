import { Types } from 'mongoose';
import type { AgentStatus, DocumentStatus, MemorySource, MessageRole, MessageStatus, MessageSource, ProviderName, Role, ToolCallRecord } from '@agentflow/shared';
import {
  AgentModel, ConversationModel, DocumentChunkModel, KnowledgeBaseModel, KnowledgeDocumentModel,
  MembershipModel, MemoryModel, MessageModel, OrganizationModel, RefreshTokenModel, UserModel,
  ToolApprovalModel, ToolSettingModel,
  type AgentDoc, type ConversationDoc, type DocumentChunkDoc, type KnowledgeBaseDoc,
  type KnowledgeDocumentDoc, type MemoryDoc, type MessageDoc, type ToolApprovalDoc, type ToolSettingDoc,
} from './models.js';

/**
 * Repository interfaces (dependency-injected into services/routes so tests
 * can use in-memory implementations) plus Mongoose implementations.
 *
 * TENANT ISOLATION RULE: every organization-scoped query takes
 * `organizationId` explicitly and includes it in the Mongo filter. There is
 * deliberately no "list all members" style method.
 */
export interface UserRecord { id: string; name: string; email: string; passwordHash: string; createdAt: Date }
export interface OrganizationRecord { id: string; name: string; slug: string; createdBy: string; createdAt: Date }
export interface MembershipRecord { id: string; organizationId: string; userId: string; role: Role; createdAt: Date }
export interface MemberRecord extends MembershipRecord { user: { id: string; name: string; email: string; createdAt: Date } }
export interface RefreshTokenRecord {
  userId: string; organizationId?: string; tokenHash: string; familyId: string;
  expiresAt: Date; revokedAt?: Date; replacedByTokenHash?: string;
}

export interface UserRepository {
  findByEmail(email: string): Promise<UserRecord | null>;
  findById(id: string): Promise<UserRecord | null>;
  create(input: { name: string; email: string; passwordHash: string }): Promise<UserRecord>;
  deleteById(id: string): Promise<void>;
}
export interface OrganizationRepository {
  create(input: { name: string; slug: string; createdBy: string }): Promise<OrganizationRecord>;
  findById(id: string): Promise<OrganizationRecord | null>;
  findBySlug(slug: string): Promise<OrganizationRecord | null>;
  /** Only organizations the user is a member of (via memberships). */
  listForUser(userId: string): Promise<Array<{ organization: OrganizationRecord; role: Role }>>;
  updateName(organizationId: string, name: string): Promise<OrganizationRecord | null>;
  deleteById(id: string): Promise<void>;
}
export interface MembershipRepository {
  create(input: { organizationId: string; userId: string; role: Role }): Promise<MembershipRecord>;
  find(organizationId: string, userId: string): Promise<MembershipRecord | null>;
  listForUser(userId: string): Promise<MembershipRecord[]>;
  /** Tenant-scoped: organizationId is always part of the filter. */
  listMembers(organizationId: string, page: number, limit: number): Promise<{ items: MemberRecord[]; total: number }>;
}
export interface RefreshTokenStore {
  create(record: RefreshTokenRecord): Promise<void>;
  findByHash(tokenHash: string): Promise<RefreshTokenRecord | null>;
  /** Atomically mark rotated only if still active. False = already used/revoked. */
  markRotated(tokenHash: string, replacedByTokenHash: string): Promise<boolean>;
  revokeFamily(familyId: string): Promise<void>;
  revokeByHash(tokenHash: string): Promise<void>;
}

/** The exact Mongo filter for tenant-scoped member listing (unit-tested). */
export function memberListFilter(organizationId: string): { organizationId: string } {
  if (!organizationId) throw new Error('organizationId is required for tenant-scoped queries');
  return { organizationId };
}

/* ------------------------------------------------------- Mongoose impls */
const oid = (id: string) => new Types.ObjectId(id);
const isValidId = (id: string) => Types.ObjectId.isValid(id);

export class MongooseUserRepository implements UserRepository {
  async findByEmail(email: string) {
    const u = await UserModel.findOne({ email: email.toLowerCase() }).select('+passwordHash').lean();
    return u ? { id: String(u._id), name: u.name, email: u.email, passwordHash: u.passwordHash, createdAt: u.createdAt } : null;
  }
  async findById(id: string) {
    if (!isValidId(id)) return null;
    const u = await UserModel.findById(id).select('+passwordHash').lean();
    return u ? { id: String(u._id), name: u.name, email: u.email, passwordHash: u.passwordHash, createdAt: u.createdAt } : null;
  }
  async create(input: { name: string; email: string; passwordHash: string }) {
    const u = await UserModel.create(input);
    return { id: String(u._id), name: u.name, email: u.email, passwordHash: u.passwordHash, createdAt: u.createdAt };
  }
  async deleteById(id: string) { if (isValidId(id)) await UserModel.deleteOne({ _id: oid(id) }); }
}

const toOrg = (o: { _id: unknown; name: string; slug: string; createdBy: unknown; createdAt: Date }): OrganizationRecord =>
  ({ id: String(o._id), name: o.name, slug: o.slug, createdBy: String(o.createdBy), createdAt: o.createdAt });
const toMembership = (m: { _id: unknown; organizationId: unknown; userId: unknown; role: Role; createdAt: Date }): MembershipRecord =>
  ({ id: String(m._id), organizationId: String(m.organizationId), userId: String(m.userId), role: m.role, createdAt: m.createdAt });

export class MongooseOrganizationRepository implements OrganizationRepository {
  async create(input: { name: string; slug: string; createdBy: string }) {
    const o = await OrganizationModel.create({ name: input.name, slug: input.slug, createdBy: oid(input.createdBy) });
    return toOrg(o);
  }
  async findById(id: string) {
    if (!isValidId(id)) return null;
    const o = await OrganizationModel.findById(id).lean();
    return o ? toOrg(o) : null;
  }
  async findBySlug(slug: string) {
    const o = await OrganizationModel.findOne({ slug }).lean();
    return o ? toOrg(o) : null;
  }
  async listForUser(userId: string) {
    if (!isValidId(userId)) return [];
    const memberships = await MembershipModel.find({ userId: oid(userId) }).lean();
    if (memberships.length === 0) return [];
    const orgs = await OrganizationModel.find({ _id: { $in: memberships.map((m) => m.organizationId) } }).lean();
    const byId = new Map(orgs.map((o) => [String(o._id), o]));
    return memberships.flatMap((m) => {
      const org = byId.get(String(m.organizationId));
      return org ? [{ organization: toOrg(org), role: m.role }] : [];
    });
  }
  async updateName(organizationId: string, name: string) {
    if (!isValidId(organizationId)) return null;
    const o = await OrganizationModel.findOneAndUpdate({ _id: oid(organizationId) }, { name }, { new: true }).lean();
    return o ? toOrg(o) : null;
  }
  async deleteById(id: string) { if (isValidId(id)) await OrganizationModel.deleteOne({ _id: oid(id) }); }
}

export class MongooseMembershipRepository implements MembershipRepository {
  async create(input: { organizationId: string; userId: string; role: Role }) {
    const m = await MembershipModel.create({
      organizationId: oid(input.organizationId), userId: oid(input.userId), role: input.role,
    });
    return toMembership(m);
  }
  async find(organizationId: string, userId: string) {
    if (!isValidId(organizationId) || !isValidId(userId)) return null;
    const m = await MembershipModel.findOne({ organizationId: oid(organizationId), userId: oid(userId) }).lean();
    return m ? toMembership(m) : null;
  }
  async listForUser(userId: string) {
    if (!isValidId(userId)) return [];
    const ms = await MembershipModel.find({ userId: oid(userId) }).lean();
    return ms.map(toMembership);
  }
  async listMembers(organizationId: string, page: number, limit: number) {
    const filter = memberListFilter(organizationId);
    if (!isValidId(filter.organizationId)) return { items: [], total: 0 };
    const mongoFilter = { organizationId: oid(filter.organizationId) };
    const [total, ms] = await Promise.all([
      MembershipModel.countDocuments(mongoFilter),
      MembershipModel.find(mongoFilter).sort({ createdAt: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    ]);
    const users = await UserModel.find({ _id: { $in: ms.map((m) => m.userId) } }).lean();
    const byId = new Map(users.map((u) => [String(u._id), u]));
    const items = ms.flatMap((m) => {
      const u = byId.get(String(m.userId));
      return u ? [{ ...toMembership(m), user: { id: String(u._id), name: u.name, email: u.email, createdAt: u.createdAt } }] : [];
    });
    return { items, total };
  }
}

export class MongooseRefreshTokenStore implements RefreshTokenStore {
  async create(record: RefreshTokenRecord) {
    await RefreshTokenModel.create({
      userId: oid(record.userId),
      organizationId: record.organizationId && isValidId(record.organizationId) ? oid(record.organizationId) : undefined,
      tokenHash: record.tokenHash, familyId: record.familyId, expiresAt: record.expiresAt,
    });
  }
  async findByHash(tokenHash: string) {
    const r = await RefreshTokenModel.findOne({ tokenHash }).lean();
    return r ? {
      userId: String(r.userId), organizationId: r.organizationId ? String(r.organizationId) : undefined,
      tokenHash: r.tokenHash, familyId: r.familyId, expiresAt: r.expiresAt,
      revokedAt: r.revokedAt, replacedByTokenHash: r.replacedByTokenHash,
    } : null;
  }
  async markRotated(tokenHash: string, replacedByTokenHash: string) {
    const r = await RefreshTokenModel.findOneAndUpdate(
      { tokenHash, revokedAt: { $exists: false } },
      { revokedAt: new Date(), replacedByTokenHash },
      { new: true },
    );
    return Boolean(r);
  }
  async revokeFamily(familyId: string) {
    await RefreshTokenModel.updateMany({ familyId, revokedAt: { $exists: false } }, { revokedAt: new Date() });
  }
  async revokeByHash(tokenHash: string) {
    await RefreshTokenModel.updateOne({ tokenHash, revokedAt: { $exists: false } }, { revokedAt: new Date() });
  }
}

/* ------------------------------------------- agents/conversations/messages */
export interface AgentRecord {
  id: string; organizationId: string; ownerId: string; name: string; description: string;
  instructions: string; provider: ProviderName; model: string; temperature: number;
  maxOutputTokens: number; status: AgentStatus; metadata: Record<string, unknown>;
  memoryEnabled: boolean; knowledgeBaseIds: string[]; toolNames: string[];
  createdAt: Date; updatedAt: Date;
}
export interface ConversationRecord {
  id: string; organizationId: string; agentId: string; ownerId: string; title: string;
  createdAt: Date; updatedAt: Date;
}
export interface MessageRecord {
  id: string; organizationId: string; agentId: string; conversationId: string;
  role: MessageRole; content: string; status: MessageStatus;
  provider?: ProviderName; model?: string;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  sources?: MessageSource[]; contextWarnings?: string[]; toolCalls?: ToolCallRecord[];
  createdAt: Date; updatedAt: Date;
}

export interface AgentListFilter { search?: string; status?: AgentStatus; provider?: ProviderName }
export interface AgentRepository {
  create(input: Omit<AgentRecord, 'id' | 'createdAt' | 'updatedAt'>): Promise<AgentRecord>;
  /** Tenant-scoped: an agent of another organization reads as missing. */
  findById(organizationId: string, id: string): Promise<AgentRecord | null>;
  list(organizationId: string, filter: AgentListFilter, page: number, limit: number): Promise<{ items: AgentRecord[]; total: number }>;
  update(organizationId: string, id: string, patch: Partial<Omit<AgentRecord, 'id' | 'organizationId' | 'ownerId' | 'createdAt' | 'updatedAt'>>): Promise<AgentRecord | null>;
  delete(organizationId: string, id: string): Promise<boolean>;
}
export interface ConversationRepository {
  create(input: { organizationId: string; agentId: string; ownerId: string; title: string }): Promise<ConversationRecord>;
  /** Owner-scoped within the tenant: other users' conversations read as missing. */
  findOwned(organizationId: string, id: string, ownerId: string): Promise<ConversationRecord | null>;
  listForAgent(organizationId: string, agentId: string, ownerId: string, page: number, limit: number): Promise<{ items: ConversationRecord[]; total: number }>;
  setTitle(organizationId: string, id: string, title: string): Promise<void>;
  touch(organizationId: string, id: string): Promise<void>;
  delete(organizationId: string, id: string): Promise<boolean>;
  /** Cascade helper for agent deletion (all owners, tenant-scoped). */
  deleteByAgent(organizationId: string, agentId: string): Promise<number>;
}
export interface MessageRepository {
  create(input: Omit<MessageRecord, 'id' | 'createdAt' | 'updatedAt'>): Promise<MessageRecord>;
  update(organizationId: string, id: string, patch: Partial<Pick<MessageRecord, 'content' | 'status' | 'provider' | 'model' | 'usage' | 'sources' | 'contextWarnings' | 'toolCalls'>>): Promise<MessageRecord | null>;
  /** Chronological (oldest first), capped at the most recent `limit`. */
  listByConversation(organizationId: string, conversationId: string, limit: number): Promise<MessageRecord[]>;
  deleteByConversation(organizationId: string, conversationId: string): Promise<number>;
  deleteByAgent(organizationId: string, agentId: string): Promise<number>;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const toAgent = (a: AgentDoc): AgentRecord => ({
  id: String(a._id), organizationId: String(a.organizationId), ownerId: String(a.ownerId),
  name: a.name, description: a.description ?? '', instructions: a.instructions ?? '',
  provider: a.provider, model: a.model, temperature: a.temperature, maxOutputTokens: a.maxOutputTokens,
  status: a.status, metadata: (a.metadata ?? {}) as Record<string, unknown>,
  memoryEnabled: a.memoryEnabled ?? true,
  knowledgeBaseIds: (a.knowledgeBaseIds ?? []).map(String),
  toolNames: a.toolNames ?? ['calculator', 'date_time', 'knowledge_search', 'memory_search'],
  createdAt: a.createdAt, updatedAt: a.updatedAt,
});
const toConversation = (c: ConversationDoc): ConversationRecord => ({
  id: String(c._id), organizationId: String(c.organizationId), agentId: String(c.agentId),
  ownerId: String(c.ownerId), title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt,
});
const toMessage = (m: MessageDoc): MessageRecord => ({
  id: String(m._id), organizationId: String(m.organizationId), agentId: String(m.agentId),
  conversationId: String(m.conversationId), role: m.role, content: m.content, status: m.status,
  provider: m.provider, model: m.model,
  usage: m.usage ? { inputTokens: m.usage.inputTokens, outputTokens: m.usage.outputTokens, totalTokens: m.usage.totalTokens } : undefined,
  sources: m.sources, contextWarnings: m.contextWarnings, toolCalls: m.toolCalls,
  createdAt: m.createdAt, updatedAt: m.updatedAt,
});

export class MongooseAgentRepository implements AgentRepository {
  async create(input: Omit<AgentRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const a = await AgentModel.create({
      ...input, organizationId: oid(input.organizationId), ownerId: oid(input.ownerId),
      knowledgeBaseIds: (input.knowledgeBaseIds ?? []).filter(isValidId).map(oid),
    });
    return toAgent(a);
  }
  async findById(organizationId: string, id: string) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const a = await AgentModel.findOne({ _id: oid(id), organizationId: oid(organizationId) }).lean();
    return a ? toAgent(a as AgentDoc) : null;
  }
  async list(organizationId: string, filter: AgentListFilter, page: number, limit: number) {
    if (!isValidId(organizationId)) return { items: [], total: 0 };
    const mongoFilter: Record<string, unknown> = { organizationId: oid(organizationId) };
    if (filter.status) mongoFilter.status = filter.status;
    if (filter.provider) mongoFilter.provider = filter.provider;
    if (filter.search) {
      const rx = new RegExp(escapeRegExp(filter.search), 'i');
      mongoFilter.$or = [{ name: rx }, { description: rx }];
    }
    const [total, rows] = await Promise.all([
      AgentModel.countDocuments(mongoFilter),
      AgentModel.find(mongoFilter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    ]);
    return { items: rows.map((r) => toAgent(r as AgentDoc)), total };
  }
  async update(organizationId: string, id: string, patch: Partial<Omit<AgentRecord, 'id' | 'organizationId' | 'ownerId' | 'createdAt' | 'updatedAt'>>) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const mongoPatch: Record<string, unknown> = { ...patch };
    if (patch.knowledgeBaseIds) {
      mongoPatch.knowledgeBaseIds = patch.knowledgeBaseIds.filter(isValidId).map(oid);
    }
    const a = await AgentModel.findOneAndUpdate(
      { _id: oid(id), organizationId: oid(organizationId) }, mongoPatch, { new: true },
    ).lean();
    return a ? toAgent(a as AgentDoc) : null;
  }
  async delete(organizationId: string, id: string) {
    if (!isValidId(organizationId) || !isValidId(id)) return false;
    const r = await AgentModel.deleteOne({ _id: oid(id), organizationId: oid(organizationId) });
    return r.deletedCount > 0;
  }
}

export class MongooseConversationRepository implements ConversationRepository {
  async create(input: { organizationId: string; agentId: string; ownerId: string; title: string }) {
    const c = await ConversationModel.create({
      organizationId: oid(input.organizationId), agentId: oid(input.agentId),
      ownerId: oid(input.ownerId), title: input.title,
    });
    return toConversation(c);
  }
  async findOwned(organizationId: string, id: string, ownerId: string) {
    if (!isValidId(organizationId) || !isValidId(id) || !isValidId(ownerId)) return null;
    const c = await ConversationModel.findOne({
      _id: oid(id), organizationId: oid(organizationId), ownerId: oid(ownerId),
    }).lean();
    return c ? toConversation(c as ConversationDoc) : null;
  }
  async listForAgent(organizationId: string, agentId: string, ownerId: string, page: number, limit: number) {
    if (!isValidId(organizationId) || !isValidId(agentId) || !isValidId(ownerId)) return { items: [], total: 0 };
    const filter = { organizationId: oid(organizationId), agentId: oid(agentId), ownerId: oid(ownerId) };
    const [total, rows] = await Promise.all([
      ConversationModel.countDocuments(filter),
      ConversationModel.find(filter).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    ]);
    return { items: rows.map((r) => toConversation(r as ConversationDoc)), total };
  }
  async setTitle(organizationId: string, id: string, title: string) {
    if (!isValidId(organizationId) || !isValidId(id)) return;
    await ConversationModel.updateOne({ _id: oid(id), organizationId: oid(organizationId) }, { title });
  }
  async touch(organizationId: string, id: string) {
    if (!isValidId(organizationId) || !isValidId(id)) return;
    await ConversationModel.updateOne(
      { _id: oid(id), organizationId: oid(organizationId) }, { updatedAt: new Date() },
    );
  }
  async delete(organizationId: string, id: string) {
    if (!isValidId(organizationId) || !isValidId(id)) return false;
    const r = await ConversationModel.deleteOne({ _id: oid(id), organizationId: oid(organizationId) });
    return r.deletedCount > 0;
  }
  async deleteByAgent(organizationId: string, agentId: string) {
    if (!isValidId(organizationId) || !isValidId(agentId)) return 0;
    const r = await ConversationModel.deleteMany({ organizationId: oid(organizationId), agentId: oid(agentId) });
    return r.deletedCount;
  }
}

export class MongooseMessageRepository implements MessageRepository {
  async create(input: Omit<MessageRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const m = await MessageModel.create({
      ...input,
      organizationId: oid(input.organizationId), agentId: oid(input.agentId),
      conversationId: oid(input.conversationId),
    });
    return toMessage(m);
  }
  async update(organizationId: string, id: string, patch: Partial<Pick<MessageRecord, 'content' | 'status' | 'provider' | 'model' | 'usage' | 'sources' | 'contextWarnings' | 'toolCalls'>>) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const m = await MessageModel.findOneAndUpdate(
      { _id: oid(id), organizationId: oid(organizationId) }, patch, { new: true },
    ).lean();
    return m ? toMessage(m as MessageDoc) : null;
  }
  async listByConversation(organizationId: string, conversationId: string, limit: number) {
    if (!isValidId(organizationId) || !isValidId(conversationId)) return [];
    const rows = await MessageModel.find({
      organizationId: oid(organizationId), conversationId: oid(conversationId),
    }).sort({ createdAt: -1, _id: -1 }).limit(limit).lean();
    return rows.reverse().map((r) => toMessage(r as MessageDoc));
  }
  async deleteByConversation(organizationId: string, conversationId: string) {
    if (!isValidId(organizationId) || !isValidId(conversationId)) return 0;
    const r = await MessageModel.deleteMany({ organizationId: oid(organizationId), conversationId: oid(conversationId) });
    return r.deletedCount;
  }
  async deleteByAgent(organizationId: string, agentId: string) {
    if (!isValidId(organizationId) || !isValidId(agentId)) return 0;
    const r = await MessageModel.deleteMany({ organizationId: oid(organizationId), agentId: oid(agentId) });
    return r.deletedCount;
  }
}

/* ------------------------------------------- memory + RAG (Phase 3) */
export interface MemoryRecord {
  id: string; organizationId: string; agentId: string; userId: string;
  content: string; source: MemorySource;
  embedding?: number[]; embeddingModel?: string;
  createdAt: Date; updatedAt: Date;
}
export interface MemoryRepository {
  create(input: Omit<MemoryRecord, 'id' | 'createdAt' | 'updatedAt'>): Promise<MemoryRecord>;
  /** Strictly scoped to org + agent + user: nobody else's memory is visible. */
  listForAgentUser(organizationId: string, agentId: string, userId: string, limit: number): Promise<MemoryRecord[]>;
  countForAgentUser(organizationId: string, agentId: string, userId: string): Promise<number>;
  delete(organizationId: string, id: string, userId: string): Promise<boolean>;
  deleteByAgent(organizationId: string, agentId: string): Promise<number>;
}

export interface KnowledgeBaseRecord {
  id: string; organizationId: string; ownerId: string; name: string; description: string;
  createdAt: Date; updatedAt: Date;
}
export interface KnowledgeBaseRepository {
  create(input: Omit<KnowledgeBaseRecord, 'id' | 'createdAt' | 'updatedAt'>): Promise<KnowledgeBaseRecord>;
  findById(organizationId: string, id: string): Promise<KnowledgeBaseRecord | null>;
  list(organizationId: string, page: number, limit: number): Promise<{ items: KnowledgeBaseRecord[]; total: number }>;
  update(organizationId: string, id: string, patch: Partial<Pick<KnowledgeBaseRecord, 'name' | 'description'>>): Promise<KnowledgeBaseRecord | null>;
  delete(organizationId: string, id: string): Promise<boolean>;
}

export interface KnowledgeDocumentRecord {
  id: string; organizationId: string; knowledgeBaseId: string; ownerId: string;
  filename: string; mimeType: string; sizeBytes: number;
  status: DocumentStatus; error?: string; chunkCount: number;
  extractedText?: string;
  createdAt: Date; updatedAt: Date;
}
export interface KnowledgeDocumentRepository {
  create(input: Omit<KnowledgeDocumentRecord, 'id' | 'createdAt' | 'updatedAt'>): Promise<KnowledgeDocumentRecord>;
  findById(organizationId: string, knowledgeBaseId: string, id: string): Promise<KnowledgeDocumentRecord | null>;
  listForKnowledgeBase(organizationId: string, knowledgeBaseId: string, page: number, limit: number): Promise<{ items: KnowledgeDocumentRecord[]; total: number }>;
  countForKnowledgeBase(organizationId: string, knowledgeBaseId: string): Promise<number>;
  countsByKnowledgeBase(organizationId: string, knowledgeBaseIds: string[]): Promise<Map<string, number>>;
  update(organizationId: string, id: string, patch: Partial<Pick<KnowledgeDocumentRecord, 'status' | 'error' | 'chunkCount' | 'extractedText'>>): Promise<KnowledgeDocumentRecord | null>;
  delete(organizationId: string, knowledgeBaseId: string, id: string): Promise<boolean>;
  deleteByKnowledgeBase(organizationId: string, knowledgeBaseId: string): Promise<number>;
}

export interface DocumentChunkRecord {
  id: string; organizationId: string; knowledgeBaseId: string; documentId: string;
  filename: string; chunkIndex: number; content: string;
  embedding: number[]; embeddingModel: string;
  createdAt: Date; updatedAt: Date;
}
export interface ChunkSearchHit { chunk: DocumentChunkRecord; score: number }
export interface DocumentChunkRepository {
  replaceForDocument(organizationId: string, documentId: string, chunks: Array<Omit<DocumentChunkRecord, 'id' | 'createdAt' | 'updatedAt'>>): Promise<void>;
  deleteByDocument(organizationId: string, documentId: string): Promise<number>;
  deleteByKnowledgeBase(organizationId: string, knowledgeBaseId: string): Promise<number>;
  /** All chunks in scope (bounded) for the documented in-app cosine fallback. */
  listForSearch(organizationId: string, knowledgeBaseIds: string[], limit: number): Promise<DocumentChunkRecord[]>;
  /** MongoDB Atlas $vectorSearch. Throws when the index/cluster does not
   *  support it; callers fall back explicitly and warn, never silently. */
  searchAtlas(organizationId: string, knowledgeBaseIds: string[], queryVector: number[], topK: number, indexName: string): Promise<ChunkSearchHit[]>;
}

const toMemory = (m: MemoryDoc): MemoryRecord => ({
  id: String(m._id), organizationId: String(m.organizationId), agentId: String(m.agentId),
  userId: String(m.userId), content: m.content, source: m.source,
  embedding: m.embedding, embeddingModel: m.embeddingModel,
  createdAt: m.createdAt, updatedAt: m.updatedAt,
});
const toKnowledgeBase = (k: KnowledgeBaseDoc): KnowledgeBaseRecord => ({
  id: String(k._id), organizationId: String(k.organizationId), ownerId: String(k.ownerId),
  name: k.name, description: k.description ?? '', createdAt: k.createdAt, updatedAt: k.updatedAt,
});
const toKnowledgeDocument = (d: KnowledgeDocumentDoc): KnowledgeDocumentRecord => ({
  id: String(d._id), organizationId: String(d.organizationId),
  knowledgeBaseId: String(d.knowledgeBaseId), ownerId: String(d.ownerId),
  filename: d.filename, mimeType: d.mimeType, sizeBytes: d.sizeBytes,
  status: d.status, error: d.error, chunkCount: d.chunkCount,
  extractedText: d.extractedText, createdAt: d.createdAt, updatedAt: d.updatedAt,
});
const toChunk = (c: DocumentChunkDoc): DocumentChunkRecord => ({
  id: String(c._id), organizationId: String(c.organizationId),
  knowledgeBaseId: String(c.knowledgeBaseId), documentId: String(c.documentId),
  filename: c.filename, chunkIndex: c.chunkIndex, content: c.content,
  embedding: c.embedding, embeddingModel: c.embeddingModel,
  createdAt: c.createdAt, updatedAt: c.updatedAt,
});

export class MongooseMemoryRepository implements MemoryRepository {
  async create(input: Omit<MemoryRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const m = await MemoryModel.create({
      ...input, organizationId: oid(input.organizationId),
      agentId: oid(input.agentId), userId: oid(input.userId),
    });
    return toMemory(m);
  }
  async listForAgentUser(organizationId: string, agentId: string, userId: string, limit: number) {
    if (![organizationId, agentId, userId].every(isValidId)) return [];
    const rows = await MemoryModel.find({
      organizationId: oid(organizationId), agentId: oid(agentId), userId: oid(userId),
    }).sort({ createdAt: -1 }).limit(limit).lean();
    return rows.map((r) => toMemory(r as MemoryDoc));
  }
  async countForAgentUser(organizationId: string, agentId: string, userId: string) {
    if (![organizationId, agentId, userId].every(isValidId)) return 0;
    return MemoryModel.countDocuments({
      organizationId: oid(organizationId), agentId: oid(agentId), userId: oid(userId),
    });
  }
  async delete(organizationId: string, id: string, userId: string) {
    if (![organizationId, id, userId].every(isValidId)) return false;
    const r = await MemoryModel.deleteOne({
      _id: oid(id), organizationId: oid(organizationId), userId: oid(userId),
    });
    return r.deletedCount > 0;
  }
  async deleteByAgent(organizationId: string, agentId: string) {
    if (!isValidId(organizationId) || !isValidId(agentId)) return 0;
    const r = await MemoryModel.deleteMany({ organizationId: oid(organizationId), agentId: oid(agentId) });
    return r.deletedCount;
  }
}

export class MongooseKnowledgeBaseRepository implements KnowledgeBaseRepository {
  async create(input: Omit<KnowledgeBaseRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const k = await KnowledgeBaseModel.create({
      ...input, organizationId: oid(input.organizationId), ownerId: oid(input.ownerId),
    });
    return toKnowledgeBase(k);
  }
  async findById(organizationId: string, id: string) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const k = await KnowledgeBaseModel.findOne({ _id: oid(id), organizationId: oid(organizationId) }).lean();
    return k ? toKnowledgeBase(k as KnowledgeBaseDoc) : null;
  }
  async list(organizationId: string, page: number, limit: number) {
    if (!isValidId(organizationId)) return { items: [], total: 0 };
    const filter = { organizationId: oid(organizationId) };
    const [total, rows] = await Promise.all([
      KnowledgeBaseModel.countDocuments(filter),
      KnowledgeBaseModel.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    ]);
    return { items: rows.map((r) => toKnowledgeBase(r as KnowledgeBaseDoc)), total };
  }
  async update(organizationId: string, id: string, patch: Partial<Pick<KnowledgeBaseRecord, 'name' | 'description'>>) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const k = await KnowledgeBaseModel.findOneAndUpdate(
      { _id: oid(id), organizationId: oid(organizationId) }, patch, { new: true },
    ).lean();
    return k ? toKnowledgeBase(k as KnowledgeBaseDoc) : null;
  }
  async delete(organizationId: string, id: string) {
    if (!isValidId(organizationId) || !isValidId(id)) return false;
    const r = await KnowledgeBaseModel.deleteOne({ _id: oid(id), organizationId: oid(organizationId) });
    return r.deletedCount > 0;
  }
}

export class MongooseKnowledgeDocumentRepository implements KnowledgeDocumentRepository {
  async create(input: Omit<KnowledgeDocumentRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const d = await KnowledgeDocumentModel.create({
      ...input, organizationId: oid(input.organizationId),
      knowledgeBaseId: oid(input.knowledgeBaseId), ownerId: oid(input.ownerId),
    });
    return toKnowledgeDocument(d);
  }
  async findById(organizationId: string, knowledgeBaseId: string, id: string) {
    if (![organizationId, knowledgeBaseId, id].every(isValidId)) return null;
    const d = await KnowledgeDocumentModel.findOne({
      _id: oid(id), organizationId: oid(organizationId), knowledgeBaseId: oid(knowledgeBaseId),
    }).select('+extractedText').lean();
    return d ? toKnowledgeDocument(d as KnowledgeDocumentDoc) : null;
  }
  async listForKnowledgeBase(organizationId: string, knowledgeBaseId: string, page: number, limit: number) {
    if (!isValidId(organizationId) || !isValidId(knowledgeBaseId)) return { items: [], total: 0 };
    const filter = { organizationId: oid(organizationId), knowledgeBaseId: oid(knowledgeBaseId) };
    const [total, rows] = await Promise.all([
      KnowledgeDocumentModel.countDocuments(filter),
      KnowledgeDocumentModel.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    ]);
    return { items: rows.map((r) => toKnowledgeDocument(r as KnowledgeDocumentDoc)), total };
  }
  async countForKnowledgeBase(organizationId: string, knowledgeBaseId: string) {
    if (!isValidId(organizationId) || !isValidId(knowledgeBaseId)) return 0;
    return KnowledgeDocumentModel.countDocuments({
      organizationId: oid(organizationId), knowledgeBaseId: oid(knowledgeBaseId),
    });
  }
  async countsByKnowledgeBase(organizationId: string, knowledgeBaseIds: string[]) {
    const counts = new Map<string, number>();
    if (!isValidId(organizationId)) return counts;
    const ids = knowledgeBaseIds.filter(isValidId);
    if (ids.length === 0) return counts;
    const rows = await KnowledgeDocumentModel.aggregate<{ _id: unknown; count: number }>([
      { $match: { organizationId: oid(organizationId), knowledgeBaseId: { $in: ids.map(oid) } } },
      { $group: { _id: '$knowledgeBaseId', count: { $sum: 1 } } },
    ]);
    for (const row of rows) counts.set(String(row._id), row.count);
    return counts;
  }
  async update(organizationId: string, id: string, patch: Partial<Pick<KnowledgeDocumentRecord, 'status' | 'error' | 'chunkCount' | 'extractedText'>>) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const d = await KnowledgeDocumentModel.findOneAndUpdate(
      { _id: oid(id), organizationId: oid(organizationId) }, patch, { new: true },
    ).lean();
    return d ? toKnowledgeDocument(d as KnowledgeDocumentDoc) : null;
  }
  async delete(organizationId: string, knowledgeBaseId: string, id: string) {
    if (![organizationId, knowledgeBaseId, id].every(isValidId)) return false;
    const r = await KnowledgeDocumentModel.deleteOne({
      _id: oid(id), organizationId: oid(organizationId), knowledgeBaseId: oid(knowledgeBaseId),
    });
    return r.deletedCount > 0;
  }
  async deleteByKnowledgeBase(organizationId: string, knowledgeBaseId: string) {
    if (!isValidId(organizationId) || !isValidId(knowledgeBaseId)) return 0;
    const r = await KnowledgeDocumentModel.deleteMany({
      organizationId: oid(organizationId), knowledgeBaseId: oid(knowledgeBaseId),
    });
    return r.deletedCount;
  }
}

export class MongooseDocumentChunkRepository implements DocumentChunkRepository {
  async replaceForDocument(organizationId: string, documentId: string, chunks: Array<Omit<DocumentChunkRecord, 'id' | 'createdAt' | 'updatedAt'>>) {
    await this.deleteByDocument(organizationId, documentId);
    if (chunks.length === 0) return;
    await DocumentChunkModel.insertMany(chunks.map((c) => ({
      ...c, organizationId: oid(c.organizationId),
      knowledgeBaseId: oid(c.knowledgeBaseId), documentId: oid(c.documentId),
    })));
  }
  async deleteByDocument(organizationId: string, documentId: string) {
    if (!isValidId(organizationId) || !isValidId(documentId)) return 0;
    const r = await DocumentChunkModel.deleteMany({
      organizationId: oid(organizationId), documentId: oid(documentId),
    });
    return r.deletedCount;
  }
  async deleteByKnowledgeBase(organizationId: string, knowledgeBaseId: string) {
    if (!isValidId(organizationId) || !isValidId(knowledgeBaseId)) return 0;
    const r = await DocumentChunkModel.deleteMany({
      organizationId: oid(organizationId), knowledgeBaseId: oid(knowledgeBaseId),
    });
    return r.deletedCount;
  }
  async listForSearch(organizationId: string, knowledgeBaseIds: string[], limit: number) {
    if (!isValidId(organizationId)) return [];
    const ids = knowledgeBaseIds.filter(isValidId);
    if (ids.length === 0) return [];
    const rows = await DocumentChunkModel.find({
      organizationId: oid(organizationId), knowledgeBaseId: { $in: ids.map(oid) },
    }).limit(limit).lean();
    return rows.map((r) => toChunk(r as DocumentChunkDoc));
  }
  async searchAtlas(organizationId: string, knowledgeBaseIds: string[], queryVector: number[], topK: number, indexName: string) {
    if (!isValidId(organizationId)) return [];
    const ids = knowledgeBaseIds.filter(isValidId);
    if (ids.length === 0) return [];
    // Atlas Vector Search: the index must define `embedding` as a vector
    // field and organizationId/knowledgeBaseId as filter fields (README).
    const rows = await DocumentChunkModel.aggregate<DocumentChunkDoc & { score: number }>([
      {
        $vectorSearch: {
          index: indexName,
          path: 'embedding',
          queryVector,
          numCandidates: Math.max(topK * 20, 100),
          limit: topK,
          filter: {
            organizationId: oid(organizationId),
            knowledgeBaseId: { $in: ids.map(oid) },
          },
        },
      },
      { $addFields: { score: { $meta: 'vectorSearchScore' } } },
    ]);
    return rows.map((r) => ({ chunk: toChunk(r), score: r.score }));
  }
}

/* ------------------------------------------------------- tools (Phase 4) */
export interface ToolSettingRecord {
  id: string; organizationId: string; toolName: string; enabled: boolean;
  updatedBy: string; createdAt: Date; updatedAt: Date;
}
export interface ToolSettingRepository {
  listForOrganization(organizationId: string): Promise<ToolSettingRecord[]>;
  upsert(organizationId: string, toolName: string, enabled: boolean, updatedBy: string): Promise<ToolSettingRecord>;
}

export type ToolApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired';
export interface ToolApprovalRecord {
  id: string; organizationId: string; conversationId: string; messageId: string;
  agentId: string; userId: string; toolCallId: string; toolName: string;
  args: Record<string, unknown>;
  contextMessages: unknown[];
  priorToolCalls: ToolCallRecord[];
  /** Sibling calls after the sensitive one in the same model round. */
  pendingToolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>;
  status: ToolApprovalStatus; expiresAt: Date;
  egressEnvelopeHash?: string;
  taintSources?: Array<{ id: string; kind: string; content: string }>;
  createdAt: Date; updatedAt: Date;
}
export interface ToolApprovalRepository {
  create(input: Omit<ToolApprovalRecord, 'id' | 'createdAt' | 'updatedAt'>): Promise<ToolApprovalRecord>;
  /** Owner-scoped within the tenant: other users' approvals read as missing. */
  findOwned(organizationId: string, id: string, userId: string): Promise<ToolApprovalRecord | null>;
  /** Latest unexpired pending approval for a conversation (owner-scoped),
   *  so clients can restore the approval card after a reload. */
  findPendingForConversation(organizationId: string, conversationId: string, userId: string): Promise<ToolApprovalRecord | null>;
  /** Atomically claim a pending approval for a decision. False = already decided/expired. */
  claim(organizationId: string, id: string, userId: string, status: 'approved' | 'rejected'): Promise<ToolApprovalRecord | null>;
  deleteByConversation(organizationId: string, conversationId: string): Promise<number>;
  deleteByAgent(organizationId: string, agentId: string): Promise<number>;
}

const toToolSetting = (t: ToolSettingDoc): ToolSettingRecord => ({
  id: String(t._id), organizationId: String(t.organizationId), toolName: t.toolName,
  enabled: t.enabled, updatedBy: String(t.updatedBy),
  createdAt: t.createdAt, updatedAt: t.updatedAt,
});
const toToolApproval = (t: ToolApprovalDoc): ToolApprovalRecord => ({
  id: String(t._id), organizationId: String(t.organizationId),
  conversationId: String(t.conversationId), messageId: String(t.messageId),
  agentId: String(t.agentId), userId: String(t.userId),
  toolCallId: t.toolCallId, toolName: t.toolName,
  args: (t.args ?? {}) as Record<string, unknown>,
  contextMessages: t.contextMessages ?? [],
  priorToolCalls: t.priorToolCalls ?? [],
  pendingToolCalls: t.pendingToolCalls ?? [],
  status: t.status, expiresAt: t.expiresAt,
  egressEnvelopeHash: t.egressEnvelopeHash, taintSources: t.taintSources,
  createdAt: t.createdAt, updatedAt: t.updatedAt,
});

export class MongooseToolSettingRepository implements ToolSettingRepository {
  async listForOrganization(organizationId: string) {
    if (!isValidId(organizationId)) return [];
    const rows = await ToolSettingModel.find({ organizationId: oid(organizationId) }).lean();
    return rows.map((r) => toToolSetting(r as ToolSettingDoc));
  }
  async upsert(organizationId: string, toolName: string, enabled: boolean, updatedBy: string) {
    const row = await ToolSettingModel.findOneAndUpdate(
      { organizationId: oid(organizationId), toolName },
      { enabled, updatedBy: oid(updatedBy) },
      { new: true, upsert: true },
    ).lean();
    return toToolSetting(row as ToolSettingDoc);
  }
}

export class MongooseToolApprovalRepository implements ToolApprovalRepository {
  async create(input: Omit<ToolApprovalRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const row = await ToolApprovalModel.create({
      ...input,
      organizationId: oid(input.organizationId), conversationId: oid(input.conversationId),
      messageId: oid(input.messageId), agentId: oid(input.agentId), userId: oid(input.userId),
    });
    return toToolApproval(row);
  }
  async findOwned(organizationId: string, id: string, userId: string) {
    if (![organizationId, id, userId].every(isValidId)) return null;
    const row = await ToolApprovalModel.findOne({
      _id: oid(id), organizationId: oid(organizationId), userId: oid(userId),
    }).lean();
    return row ? toToolApproval(row as ToolApprovalDoc) : null;
  }
  async findPendingForConversation(organizationId: string, conversationId: string, userId: string) {
    if (![organizationId, conversationId, userId].every(isValidId)) return null;
    const row = await ToolApprovalModel.findOne({
      organizationId: oid(organizationId), conversationId: oid(conversationId),
      userId: oid(userId), status: 'pending', expiresAt: { $gt: new Date() },
    }).sort({ createdAt: -1 }).lean();
    return row ? toToolApproval(row as ToolApprovalDoc) : null;
  }
  async claim(organizationId: string, id: string, userId: string, status: 'approved' | 'rejected') {
    if (![organizationId, id, userId].every(isValidId)) return null;
    const row = await ToolApprovalModel.findOneAndUpdate(
      {
        _id: oid(id), organizationId: oid(organizationId), userId: oid(userId),
        status: 'pending', expiresAt: { $gt: new Date() },
      },
      { status },
      { new: true },
    ).lean();
    return row ? toToolApproval(row as ToolApprovalDoc) : null;
  }
  async deleteByConversation(organizationId: string, conversationId: string) {
    if (!isValidId(organizationId) || !isValidId(conversationId)) return 0;
    const r = await ToolApprovalModel.deleteMany({
      organizationId: oid(organizationId), conversationId: oid(conversationId),
    });
    return r.deletedCount;
  }
  async deleteByAgent(organizationId: string, agentId: string) {
    if (!isValidId(organizationId) || !isValidId(agentId)) return 0;
    const r = await ToolApprovalModel.deleteMany({
      organizationId: oid(organizationId), agentId: oid(agentId),
    });
    return r.deletedCount;
  }
}

/* ------------------------------------------------- workflows (Phase 5) */
import type {
  WorkflowDefinition, WorkflowExecutionStatus, WorkflowPendingApproval, WorkflowStepRun,
} from '@agentflow/shared';
import type { CheckpointStorage, StoredCheckpoint, StoredCheckpointWrite } from '@agentflow/ai';
import {
  WorkflowCheckpointModel, WorkflowCheckpointWriteModel, WorkflowExecutionModel, WorkflowModel,
  type WorkflowCheckpointDoc, type WorkflowCheckpointWriteDoc, type WorkflowDoc, type WorkflowExecutionDoc,
} from './models.js';

export interface WorkflowRecord {
  id: string; organizationId: string; ownerId: string;
  name: string; description: string; definition: WorkflowDefinition;
  createdAt: Date; updatedAt: Date;
}
export interface WorkflowRepository {
  create(input: Omit<WorkflowRecord, 'id' | 'createdAt' | 'updatedAt'>): Promise<WorkflowRecord>;
  findById(organizationId: string, id: string): Promise<WorkflowRecord | null>;
  list(organizationId: string, page: number, limit: number): Promise<{ items: WorkflowRecord[]; total: number }>;
  update(organizationId: string, id: string, patch: Partial<Pick<WorkflowRecord, 'name' | 'description' | 'definition'>>): Promise<WorkflowRecord | null>;
  delete(organizationId: string, id: string): Promise<boolean>;
  /** Atomically reserve the workflow for a skip_if_running dispatch:
   *  exactly one caller wins while its lease is live, across processes.
   *  'held' = another dispatch is checking/starting; 'missing' = the
   *  workflow does not exist (dispatch must fail/retry, not skip). */
  tryAcquireRunReservation(
    organizationId: string, id: string, token: string, now: Date, leaseUntil: Date,
  ): Promise<'acquired' | 'held' | 'missing'>;
  /** Release only if the token still owns the reservation. */
  releaseRunReservation(organizationId: string, id: string, token: string): Promise<boolean>;
}

/** Internal approval record: public fields plus the LangGraph interrupt
 *  identity and the checkpoint it was raised on. interruptId/checkpointId
 *  are never exposed to clients. */
export type WorkflowApprovalRecord = WorkflowPendingApproval & {
  interruptId: string;
  checkpointId?: string;
};
/** Resume binding for ONE agent-step interrupt (never API-exposed). */
export interface WorkflowAgentApprovalBinding {
  stepId: string; conversationId: string; approvalId: string;
}
export interface WorkflowExecutionRecord {
  id: string; organizationId: string; workflowId: string; ownerId: string;
  workflowName: string; definition: WorkflowDefinition;
  status: WorkflowExecutionStatus;
  input: string; output?: unknown; error?: string;
  stepRuns: WorkflowStepRun[];
  pendingApproval?: WorkflowPendingApproval;
  approvals?: WorkflowApprovalRecord[];
  /** Legacy single binding (read-only compat, see models.ts). */
  agentApproval?: { conversationId: string; approvalId: string };
  agentApprovals?: WorkflowAgentApprovalBinding[];
  cancelRequested: boolean;
  /** Drive lease owner/expiry (internal, never API-exposed). */
  runOwnerId?: string;
  runLeaseUntil?: Date;
  idempotencyKey?: string;
  rerunOf?: string;
  startedAt?: Date; finishedAt?: Date;
  createdAt: Date; updatedAt: Date;
}
export type WorkflowExecutionPatch = Partial<Pick<WorkflowExecutionRecord,
  'status' | 'output' | 'error' | 'stepRuns' | 'pendingApproval' | 'approvals' | 'agentApproval'
  | 'agentApprovals' | 'runOwnerId' | 'runLeaseUntil'
  | 'cancelRequested' | 'startedAt' | 'finishedAt'>>;
export interface WorkflowExecutionRepository {
  create(input: Omit<WorkflowExecutionRecord, 'id' | 'createdAt' | 'updatedAt'>): Promise<WorkflowExecutionRecord>;
  findById(organizationId: string, id: string): Promise<WorkflowExecutionRecord | null>;
  findByIdempotencyKey(organizationId: string, workflowId: string, key: string): Promise<WorkflowExecutionRecord | null>;
  /** Owner filter applies before pagination/count when ownerId is given. */
  listForWorkflow(organizationId: string, workflowId: string, page: number, limit: number, ownerId?: string): Promise<{ items: WorkflowExecutionRecord[]; total: number }>;
  update(organizationId: string, id: string, patch: WorkflowExecutionPatch): Promise<WorkflowExecutionRecord | null>;
  /** Atomically claim ONE pending approval for a decision (single-use):
   *  conditional on execution waiting, that approval still pending and
   *  unexpired; records decision/decidedBy/decidedAt in the same update
   *  and flips the execution to running so no second resume can race. */
  claimApproval(
    organizationId: string, id: string, approvalId: string,
    decision: 'approve' | 'reject', decidedBy: string, now: Date,
    leaseUntil?: Date,
  ): Promise<WorkflowExecutionRecord | null>;
  /** Atomically take/renew the drive lease for a queued/running
   *  execution. Fails when another live process holds an unexpired
   *  lease, so two processes never drive (resume) the same execution. */
  acquireRunLease(
    organizationId: string, id: string, ownerId: string, now: Date, leaseUntil: Date,
  ): Promise<WorkflowExecutionRecord | null>;
  /** Queued/running executions whose drive lease expired (owner died),
   *  plus legacy lease-less ones untouched since legacyBefore. */
  listOrphanedExecutions(
    now: Date, legacyBefore: Date, limit: number,
  ): Promise<WorkflowExecutionRecord[]>;
  /** Atomically fail an orphaned execution (same orphan criteria):
   *  pending approvals cancelled, decided approvals preserved as the
   *  decision record, resume bindings and lease dropped. Exactly one
   *  concurrent recovery wins; a live lease makes it a no-op. */
  failOrphanedExecution(
    organizationId: string, id: string, now: Date, legacyBefore: Date,
  ): Promise<WorkflowExecutionRecord | null>;
  /** Atomically fail an execution whose named approval has expired,
   *  cancelling every other still-pending approval in the SAME
   *  transition so no sibling stays decidable on a failed execution. */
  expireApproval(
    organizationId: string, id: string, approvalId: string, now: Date,
  ): Promise<WorkflowExecutionRecord | null>;
  /** Waiting executions (expiry sweeper), oldest first, bounded. */
  listWaitingApprovals(limit: number): Promise<WorkflowExecutionRecord[]>;
  /** Flag every non-terminal execution cancelRequested (no page limit, so
   *  runs owned by another API process stop at their next step check)
   *  and return the ids of ALL executions of the workflow. */
  requestCancellationForWorkflow(organizationId: string, workflowId: string): Promise<string[]>;
  deleteByWorkflow(organizationId: string, workflowId: string): Promise<number>;
  /** Non-terminal executions of a workflow (trigger concurrency policy). */
  countActiveForWorkflow(organizationId: string, workflowId: string): Promise<number>;
}

const toWorkflow = (w: WorkflowDoc): WorkflowRecord => ({
  id: String(w._id), organizationId: String(w.organizationId), ownerId: String(w.ownerId),
  name: w.name, description: w.description ?? '', definition: w.definition,
  createdAt: w.createdAt, updatedAt: w.updatedAt,
});
const toExecution = (e: WorkflowExecutionDoc): WorkflowExecutionRecord => ({
  id: String(e._id), organizationId: String(e.organizationId),
  workflowId: String(e.workflowId), ownerId: String(e.ownerId),
  workflowName: e.workflowName, definition: e.definition, status: e.status,
  input: e.input ?? '', output: e.output, error: e.error,
  stepRuns: e.stepRuns ?? [], pendingApproval: e.pendingApproval, approvals: e.approvals ?? [],
  agentApproval: e.agentApproval, agentApprovals: e.agentApprovals ?? [],
  cancelRequested: e.cancelRequested ?? false,
  runOwnerId: e.runOwnerId, runLeaseUntil: e.runLeaseUntil,
  idempotencyKey: e.idempotencyKey,
  rerunOf: e.rerunOf ? String(e.rerunOf) : undefined,
  startedAt: e.startedAt, finishedAt: e.finishedAt,
  createdAt: e.createdAt, updatedAt: e.updatedAt,
});

export class MongooseWorkflowRepository implements WorkflowRepository {
  async create(input: Omit<WorkflowRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const w = await WorkflowModel.create({
      ...input, organizationId: oid(input.organizationId), ownerId: oid(input.ownerId),
    });
    return toWorkflow(w);
  }
  async findById(organizationId: string, id: string) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const w = await WorkflowModel.findOne({ _id: oid(id), organizationId: oid(organizationId) }).lean();
    return w ? toWorkflow(w as WorkflowDoc) : null;
  }
  async list(organizationId: string, page: number, limit: number) {
    if (!isValidId(organizationId)) return { items: [], total: 0 };
    const filter = { organizationId: oid(organizationId) };
    const [total, rows] = await Promise.all([
      WorkflowModel.countDocuments(filter),
      WorkflowModel.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    ]);
    return { items: rows.map((r) => toWorkflow(r as WorkflowDoc)), total };
  }
  async update(organizationId: string, id: string, patch: Partial<Pick<WorkflowRecord, 'name' | 'description' | 'definition'>>) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const w = await WorkflowModel.findOneAndUpdate(
      { _id: oid(id), organizationId: oid(organizationId) }, patch, { new: true },
    ).lean();
    return w ? toWorkflow(w as WorkflowDoc) : null;
  }
  async delete(organizationId: string, id: string) {
    if (!isValidId(organizationId) || !isValidId(id)) return false;
    const r = await WorkflowModel.deleteOne({ _id: oid(id), organizationId: oid(organizationId) });
    return r.deletedCount > 0;
  }
  async tryAcquireRunReservation(
    organizationId: string, id: string, token: string, now: Date, leaseUntil: Date,
  ) {
    if (!isValidId(organizationId) || !isValidId(id)) return 'missing' as const;
    // One conditional update on the workflow document: the check and the
    // claim are the same atomic operation, so concurrent workers cannot
    // both win. An expired lease (holder died) is reclaimable.
    const w = await WorkflowModel.findOneAndUpdate(
      {
        _id: oid(id), organizationId: oid(organizationId),
        $or: [
          { runReservationLeaseUntil: { $exists: false } },
          { runReservationLeaseUntil: { $lte: now } },
          { runReservationToken: token },
        ],
      },
      { $set: { runReservationToken: token, runReservationLeaseUntil: leaseUntil } },
      { new: true, timestamps: false },
    ).lean();
    if (w) return 'acquired' as const;
    const exists = await WorkflowModel.exists({
      _id: oid(id), organizationId: oid(organizationId),
    });
    return exists ? 'held' as const : 'missing' as const;
  }
  async releaseRunReservation(organizationId: string, id: string, token: string) {
    if (!isValidId(organizationId) || !isValidId(id)) return false;
    const w = await WorkflowModel.findOneAndUpdate(
      { _id: oid(id), organizationId: oid(organizationId), runReservationToken: token },
      { $unset: { runReservationToken: '', runReservationLeaseUntil: '' } },
      { new: true, timestamps: false },
    ).lean();
    return w !== null;
  }
}

export class MongooseWorkflowExecutionRepository implements WorkflowExecutionRepository {
  async create(input: Omit<WorkflowExecutionRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const e = await WorkflowExecutionModel.create({
      ...input,
      organizationId: oid(input.organizationId), workflowId: oid(input.workflowId),
      ownerId: oid(input.ownerId),
      rerunOf: input.rerunOf && isValidId(input.rerunOf) ? oid(input.rerunOf) : undefined,
    });
    return toExecution(e);
  }
  async findById(organizationId: string, id: string) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const e = await WorkflowExecutionModel.findOne({
      _id: oid(id), organizationId: oid(organizationId),
    }).lean();
    return e ? toExecution(e as WorkflowExecutionDoc) : null;
  }
  async findByIdempotencyKey(organizationId: string, workflowId: string, key: string) {
    if (!isValidId(organizationId) || !isValidId(workflowId)) return null;
    const e = await WorkflowExecutionModel.findOne({
      organizationId: oid(organizationId), workflowId: oid(workflowId), idempotencyKey: key,
    }).lean();
    return e ? toExecution(e as WorkflowExecutionDoc) : null;
  }
  async listForWorkflow(organizationId: string, workflowId: string, page: number, limit: number, ownerId?: string) {
    if (!isValidId(organizationId) || !isValidId(workflowId)) return { items: [], total: 0 };
    if (ownerId !== undefined && !isValidId(ownerId)) return { items: [], total: 0 };
    const filter: Record<string, unknown> = {
      organizationId: oid(organizationId), workflowId: oid(workflowId),
    };
    if (ownerId !== undefined) filter.ownerId = oid(ownerId);
    const [total, rows] = await Promise.all([
      WorkflowExecutionModel.countDocuments(filter),
      WorkflowExecutionModel.find(filter).sort({ createdAt: -1 })
        .skip((page - 1) * limit).limit(limit).lean(),
    ]);
    return { items: rows.map((r) => toExecution(r as WorkflowExecutionDoc)), total };
  }
  async update(organizationId: string, id: string, patch: WorkflowExecutionPatch) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    // Mongoose drops undefined values from $set, so clearing an optional
    // field (pendingApproval/agentApproval) needs an explicit $unset —
    // otherwise a consumed approval id survives and breaks later steps.
    const $set: Record<string, unknown> = {};
    const $unset: Record<string, ''> = {};
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) $unset[key] = '';
      else $set[key] = value;
    }
    const update: Record<string, unknown> = {};
    if (Object.keys($set).length > 0) update.$set = $set;
    if (Object.keys($unset).length > 0) update.$unset = $unset;
    const e = await WorkflowExecutionModel.findOneAndUpdate(
      { _id: oid(id), organizationId: oid(organizationId) },
      update,
      { new: true },
    ).lean();
    return e ? toExecution(e as WorkflowExecutionDoc) : null;
  }
  async claimApproval(
    organizationId: string, id: string, approvalId: string,
    decision: 'approve' | 'reject', decidedBy: string, now: Date,
    leaseUntil?: Date,
  ) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const e = await WorkflowExecutionModel.findOneAndUpdate(
      {
        _id: oid(id), organizationId: oid(organizationId), status: 'waiting_approval',
        approvals: {
          $elemMatch: {
            id: approvalId, status: 'pending',
            expiresAt: { $gt: now.toISOString() },
          },
        },
      },
      {
        $set: {
          status: 'running',
          // Lease from the claim itself: a crash between claim and
          // resume is recoverable once this expires, never stuck.
          ...(leaseUntil ? { runLeaseUntil: leaseUntil } : {}),
          'approvals.$.status': decision === 'approve' ? 'approved' : 'rejected',
          'approvals.$.decision': decision,
          'approvals.$.decidedBy': decidedBy,
          'approvals.$.decidedAt': now.toISOString(),
        },
        $unset: { pendingApproval: '', runOwnerId: '' },
      },
      { new: true },
    ).lean();
    return e ? toExecution(e as WorkflowExecutionDoc) : null;
  }
  async acquireRunLease(
    organizationId: string, id: string, ownerId: string, now: Date, leaseUntil: Date,
  ) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const e = await WorkflowExecutionModel.findOneAndUpdate(
      {
        _id: oid(id), organizationId: oid(organizationId),
        status: { $in: ['queued', 'running'] },
        $or: [
          { runOwnerId: ownerId },
          { runOwnerId: { $exists: false } },
          { runLeaseUntil: { $lte: now } },
          { runLeaseUntil: { $exists: false } },
        ],
      },
      { $set: { runOwnerId: ownerId, runLeaseUntil: leaseUntil } },
      { new: true },
    ).lean();
    return e ? toExecution(e as WorkflowExecutionDoc) : null;
  }
  async listOrphanedExecutions(now: Date, legacyBefore: Date, limit: number) {
    const rows = await WorkflowExecutionModel.find({
      status: { $in: ['queued', 'running'] },
      $or: [
        { runLeaseUntil: { $lte: now } },
        { runLeaseUntil: { $exists: false }, updatedAt: { $lte: legacyBefore } },
      ],
    }).sort({ createdAt: 1 }).limit(limit).lean();
    return rows.map((r) => toExecution(r as WorkflowExecutionDoc));
  }
  async failOrphanedExecution(
    organizationId: string, id: string, now: Date, legacyBefore: Date,
  ) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const e = await WorkflowExecutionModel.findOneAndUpdate(
      {
        _id: oid(id), organizationId: oid(organizationId),
        status: { $in: ['queued', 'running'] },
        $or: [
          { runLeaseUntil: { $lte: now } },
          { runLeaseUntil: { $exists: false }, updatedAt: { $lte: legacyBefore } },
        ],
      },
      [
        {
          $set: {
            status: 'failed', finishedAt: now,
            error: 'Execution was interrupted by a server restart before it '
              + 'could finish; any recorded approval decision was preserved '
              + 'but the run was not resumed again, to avoid duplicate '
              + 'execution. Re-run the workflow.',
            approvals: {
              $map: {
                input: { $ifNull: ['$approvals', []] },
                as: 'a',
                in: {
                  $cond: [
                    { $eq: ['$$a.status', 'pending'] },
                    { $mergeObjects: ['$$a', { status: 'cancelled' }] },
                    '$$a',
                  ],
                },
              },
            },
            stepRuns: {
              $map: {
                input: { $ifNull: ['$stepRuns', []] },
                as: 'r',
                in: {
                  $cond: [
                    { $in: ['$$r.status', ['pending', 'running', 'waiting_approval']] },
                    { $mergeObjects: ['$$r', { status: 'failed' }] },
                    '$$r',
                  ],
                },
              },
            },
          },
        },
        { $unset: ['pendingApproval', 'agentApproval', 'agentApprovals', 'runOwnerId', 'runLeaseUntil'] },
      ] as never,
      // Mongoose 9 refuses array (pipeline) updates without this flag;
      // without it expire/orphan transitions throw before reaching
      // MongoDB and the sweeper silently leaves executions waiting.
      { new: true, updatePipeline: true },
    ).lean();
    return e ? toExecution(e as WorkflowExecutionDoc) : null;
  }
  async expireApproval(organizationId: string, id: string, approvalId: string, now: Date) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const e = await WorkflowExecutionModel.findOneAndUpdate(
      {
        _id: oid(id), organizationId: oid(organizationId), status: 'waiting_approval',
        approvals: {
          $elemMatch: {
            id: approvalId, status: 'pending',
            expiresAt: { $lte: now.toISOString() },
          },
        },
      },
      // Aggregation pipeline: one atomic transition marks the named
      // approval expired, cancels every other pending approval, fails
      // the execution and drops all resume bindings together.
      [
        {
          $set: {
            status: 'failed', finishedAt: now,
            error: 'Approval request expired before a decision was made.',
            approvals: {
              $map: {
                input: { $ifNull: ['$approvals', []] },
                as: 'a',
                in: {
                  $cond: [
                    {
                      $and: [
                        { $eq: ['$$a.id', approvalId] },
                        { $eq: ['$$a.status', 'pending'] },
                      ],
                    },
                    { $mergeObjects: ['$$a', { status: 'expired' }] },
                    {
                      $cond: [
                        { $eq: ['$$a.status', 'pending'] },
                        { $mergeObjects: ['$$a', { status: 'cancelled' }] },
                        '$$a',
                      ],
                    },
                  ],
                },
              },
            },
          },
        },
        { $unset: ['pendingApproval', 'agentApproval', 'agentApprovals', 'runOwnerId', 'runLeaseUntil'] },
      ] as never,
      // Mongoose 9 refuses array (pipeline) updates without this flag;
      // without it expire/orphan transitions throw before reaching
      // MongoDB and the sweeper silently leaves executions waiting.
      { new: true, updatePipeline: true },
    ).lean();
    return e ? toExecution(e as WorkflowExecutionDoc) : null;
  }
  async listWaitingApprovals(limit: number) {
    const rows = await WorkflowExecutionModel.find({ status: 'waiting_approval' })
      .sort({ createdAt: 1 }).limit(limit).lean();
    return rows.map((r) => toExecution(r as WorkflowExecutionDoc));
  }
  async requestCancellationForWorkflow(organizationId: string, workflowId: string) {
    if (!isValidId(organizationId) || !isValidId(workflowId)) return [];
    const filter = { organizationId: oid(organizationId), workflowId: oid(workflowId) };
    const rows = await WorkflowExecutionModel.find(filter).select('_id').lean();
    await WorkflowExecutionModel.updateMany(
      { ...filter, status: { $nin: ['completed', 'failed', 'cancelled'] } },
      { $set: { cancelRequested: true } },
    );
    return rows.map((r) => String(r._id));
  }
  async deleteByWorkflow(organizationId: string, workflowId: string) {
    if (!isValidId(organizationId) || !isValidId(workflowId)) return 0;
    const r = await WorkflowExecutionModel.deleteMany({
      organizationId: oid(organizationId), workflowId: oid(workflowId),
    });
    return r.deletedCount;
  }
  async countActiveForWorkflow(organizationId: string, workflowId: string) {
    if (!isValidId(organizationId) || !isValidId(workflowId)) return 0;
    return WorkflowExecutionModel.countDocuments({
      organizationId: oid(organizationId), workflowId: oid(workflowId),
      status: { $in: ['queued', 'running', 'waiting_approval'] },
    });
  }
}

/** Durable LangGraph checkpoint storage over MongoDB (thread = execution). */
export class MongooseCheckpointStorage implements CheckpointStorage {
  async get(threadId: string, checkpointNs: string, checkpointId?: string) {
    const filter: Record<string, unknown> = { threadId, checkpointNs };
    if (checkpointId) filter.checkpointId = checkpointId;
    // Checkpoint ids are time-ordered (uuid6) and are the ordering key:
    // checkpointCreatedAt has only millisecond granularity, so same-ms
    // checkpoints would tie and resume could reload a pre-interrupt
    // checkpoint and re-interrupt instead of completing.
    const row = await WorkflowCheckpointModel.findOne(filter)
      .sort({ checkpointId: -1 }).lean();
    return row ? this.toStored(row as WorkflowCheckpointDoc) : null;
  }
  async put(record: StoredCheckpoint) {
    await WorkflowCheckpointModel.updateOne(
      {
        threadId: record.threadId, checkpointNs: record.checkpointNs,
        checkpointId: record.checkpointId,
      },
      {
        $set: {
          parentCheckpointId: record.parentCheckpointId,
          checkpointType: record.checkpointType, checkpointData: record.checkpointData,
          metadataType: record.metadataType, metadataData: record.metadataData,
          checkpointCreatedAt: record.createdAt,
        },
      },
      { upsert: true },
    );
  }
  async list(threadId: string, checkpointNs: string, limit: number, beforeCheckpointId?: string) {
    const filter: Record<string, unknown> = { threadId, checkpointNs };
    if (beforeCheckpointId) {
      filter.checkpointId = { $lt: beforeCheckpointId };
    }
    const rows = await WorkflowCheckpointModel.find(filter)
      .sort({ checkpointId: -1 }).limit(limit).lean();
    return rows.map((r) => this.toStored(r as WorkflowCheckpointDoc));
  }
  async putWrites(writes: StoredCheckpointWrite[]) {
    for (const write of writes) {
      await WorkflowCheckpointWriteModel.updateOne(
        {
          threadId: write.threadId, checkpointNs: write.checkpointNs,
          checkpointId: write.checkpointId, taskId: write.taskId, idx: write.idx,
        },
        { $set: { channel: write.channel, valueType: write.valueType, valueData: write.valueData } },
        { upsert: true },
      );
    }
  }
  async getWrites(threadId: string, checkpointNs: string, checkpointId: string) {
    const rows = await WorkflowCheckpointWriteModel.find({
      threadId, checkpointNs, checkpointId,
    }).sort({ taskId: 1, idx: 1 }).lean();
    return rows.map((r) => this.toStoredWrite(r as WorkflowCheckpointWriteDoc));
  }
  async deleteThread(threadId: string) {
    await Promise.all([
      WorkflowCheckpointModel.deleteMany({ threadId }),
      WorkflowCheckpointWriteModel.deleteMany({ threadId }),
    ]);
  }
  private toStored(row: WorkflowCheckpointDoc): StoredCheckpoint {
    return {
      threadId: row.threadId, checkpointNs: row.checkpointNs,
      checkpointId: row.checkpointId, parentCheckpointId: row.parentCheckpointId,
      checkpointType: row.checkpointType, checkpointData: row.checkpointData,
      metadataType: row.metadataType, metadataData: row.metadataData,
      createdAt: row.checkpointCreatedAt,
    };
  }
  private toStoredWrite(row: WorkflowCheckpointWriteDoc): StoredCheckpointWrite {
    return {
      threadId: row.threadId, checkpointNs: row.checkpointNs,
      checkpointId: row.checkpointId, taskId: row.taskId, idx: row.idx,
      channel: row.channel, valueType: row.valueType, valueData: row.valueData,
    };
  }
}

/* ------------------------------------------------- triggers (Phase 6) */
import type {
  TriggerConcurrencyPolicy, TriggerJobStatus, TriggerType,
} from '@agentflow/shared';
import {
  TriggerEventModel, TriggerJobModel, WorkflowTriggerModel,
  type TriggerEventDoc, type TriggerJobDoc, type WorkflowTriggerDoc,
} from './models.js';

export interface WorkflowTriggerRecord {
  id: string; organizationId: string; workflowId: string; ownerId: string;
  name: string; type: TriggerType; enabled: boolean; input: string;
  concurrencyPolicy: TriggerConcurrencyPolicy; maxAttempts: number;
  cronExpression?: string; timeZone?: string;
  nextRunAt?: Date; lastRunAt?: Date; lastStatus?: TriggerJobStatus; lastError?: string;
  eventType?: string; sourceWorkflowId?: string;
  webhookTokenHash?: string; webhookSecretCipher?: string;
  createdAt: Date; updatedAt: Date;
}
export type WorkflowTriggerPatch = Partial<Omit<WorkflowTriggerRecord,
  'id' | 'organizationId' | 'workflowId' | 'ownerId' | 'type' | 'createdAt' | 'updatedAt'>>;
export interface WorkflowTriggerRepository {
  create(input: Omit<WorkflowTriggerRecord, 'id' | 'createdAt' | 'updatedAt'>): Promise<WorkflowTriggerRecord>;
  findById(organizationId: string, id: string): Promise<WorkflowTriggerRecord | null>;
  /** Webhook receive path: token hash is globally unique; the returned
   *  record still carries its organization for every downstream check. */
  findByWebhookTokenHash(tokenHash: string): Promise<WorkflowTriggerRecord | null>;
  list(organizationId: string, page: number, limit: number, workflowId?: string): Promise<{ items: WorkflowTriggerRecord[]; total: number }>;
  update(organizationId: string, id: string, patch: WorkflowTriggerPatch): Promise<WorkflowTriggerRecord | null>;
  delete(organizationId: string, id: string): Promise<boolean>;
  deleteByWorkflow(organizationId: string, workflowId: string): Promise<number>;
  /** Enabled schedule triggers whose nextRunAt is due (scheduler scan). */
  listDueSchedules(now: Date, limit: number): Promise<WorkflowTriggerRecord[]>;
  /** Atomically advance a due schedule: only the caller whose expected
   *  nextRunAt still matches wins, so concurrent instances/restarts
   *  cannot fire the same occurrence twice. */
  claimScheduleOccurrence(
    organizationId: string, id: string, expectedNextRunAt: Date, patch: WorkflowTriggerPatch,
  ): Promise<WorkflowTriggerRecord | null>;
  listEventTriggers(organizationId: string, eventType: string): Promise<WorkflowTriggerRecord[]>;
  /** CAS re-wrap of a webhook secret cipher: replaces it only if the
   *  stored cipher is still exactly `expectedCipher`, so a concurrent
   *  secret rotation is never overwritten by a lazy re-encryption of
   *  the old secret. False = someone else changed it first. */
  replaceWebhookSecretCipher(
    organizationId: string, id: string, expectedCipher: string, newCipher: string,
  ): Promise<boolean>;
  /** Operator key-rotation check input: every stored webhook cipher,
   *  for INTERNAL aggregation only (format/keyId counts and a decrypt
   *  attempt per cipher, so undecryptable/unknown rows block key
   *  removal). Cipher values must never reach operator output, logs or
   *  any HTTP response — only the aggregated status may. */
  listWebhookSecretCiphers(): Promise<string[]>;
}

export interface TriggerJobRecord {
  id: string; organizationId: string; triggerId: string; workflowId: string;
  ownerId: string; actorId?: string; status: TriggerJobStatus; source: TriggerType;
  input: string; attempts: number; maxAttempts: number;
  runAt: Date; leaseUntil?: Date; executionId?: string; eventId?: string;
  idempotencyKey: string; lastError?: string;
  finishedAt?: Date; createdAt: Date; updatedAt: Date;
}
export type TriggerJobPatch = Partial<Pick<TriggerJobRecord,
  'status' | 'attempts' | 'runAt' | 'leaseUntil' | 'executionId' | 'lastError' | 'finishedAt' | 'actorId'>>;
export interface TriggerJobRepository {
  /** Idempotent create: an existing (org, idempotencyKey) returns the
   *  existing job with created=false instead of duplicating. */
  createIdempotent(input: Omit<TriggerJobRecord, 'id' | 'createdAt' | 'updatedAt'>):
    Promise<{ job: TriggerJobRecord; created: boolean }>;
  findById(organizationId: string, id: string): Promise<TriggerJobRecord | null>;
  listForTrigger(organizationId: string, triggerId: string, page: number, limit: number):
    Promise<{ items: TriggerJobRecord[]; total: number }>;
  update(organizationId: string, id: string, patch: TriggerJobPatch): Promise<TriggerJobRecord | null>;
  /** Atomically cancel only if still queued; null when a worker claimed
   *  it first (the caller reports a conflict, never false success). */
  cancelIfQueued(organizationId: string, id: string, finishedAt: Date):
    Promise<TriggerJobRecord | null>;
  /** Atomically claim the oldest due queued job (or an expired-lease
   *  running job, i.e. its worker died) for this worker. */
  claimNextDue(now: Date, leaseUntil: Date): Promise<TriggerJobRecord | null>;
  deleteByTrigger(organizationId: string, triggerId: string): Promise<number>;
  /** Delete EVERY job of a workflow (no page limit). */
  deleteByWorkflow(organizationId: string, workflowId: string): Promise<number>;
}

export interface TriggerEventRecordInternal {
  id: string; organizationId: string; type: string;
  payload: Record<string, unknown>; sourceWorkflowId?: string; actorId?: string;
  status: 'pending' | 'processed' | 'no_matching_triggers' | 'failed';
  matchedTriggerIds: string[]; jobIds: string[];
  idempotencyKey?: string; error?: string;
  /** Internal fan-out claim; absent/expired on a pending/failed event
   *  means an idempotent retry may resume the fan-out. */
  fanoutToken?: string; fanoutLeaseUntil?: Date;
  createdAt: Date; updatedAt: Date;
}
export interface TriggerEventRepository {
  findByIdempotencyKey(organizationId: string, idempotencyKey: string):
    Promise<TriggerEventRecordInternal | null>;
  createIdempotent(input: Omit<TriggerEventRecordInternal, 'id' | 'createdAt' | 'updatedAt'>):
    Promise<{ event: TriggerEventRecordInternal; created: boolean }>;
  update(organizationId: string, id: string, patch: Partial<Pick<TriggerEventRecordInternal,
    'status' | 'matchedTriggerIds' | 'jobIds' | 'error'>>): Promise<TriggerEventRecordInternal | null>;
  /** Atomically claim fan-out of a pending/failed event whose previous
   *  claim is absent or expired; null = another worker holds it (or the
   *  event already finished). */
  claimFanout(
    organizationId: string, id: string, token: string, now: Date, leaseUntil: Date,
  ): Promise<TriggerEventRecordInternal | null>;
  /** Union fan-out progress into the record ($addToSet semantics) so a
   *  crash mid-fan-out never loses which triggers/jobs are done. */
  addFanoutProgress(
    organizationId: string, id: string, triggerIds: string[], jobIds: string[],
  ): Promise<TriggerEventRecordInternal | null>;
  /** Finish fan-out only if the token still owns the claim; clears the
   *  claim so a failed event can be resumed by the next retry. */
  finishFanout(
    organizationId: string, id: string, token: string,
    status: 'processed' | 'no_matching_triggers' | 'failed', error?: string,
  ): Promise<TriggerEventRecordInternal | null>;
  list(organizationId: string, page: number, limit: number):
    Promise<{ items: TriggerEventRecordInternal[]; total: number }>;
}

const toTrigger = (t: WorkflowTriggerDoc): WorkflowTriggerRecord => ({
  id: String(t._id), organizationId: String(t.organizationId),
  workflowId: String(t.workflowId), ownerId: String(t.ownerId),
  name: t.name, type: t.type, enabled: t.enabled, input: t.input ?? '',
  concurrencyPolicy: t.concurrencyPolicy, maxAttempts: t.maxAttempts,
  cronExpression: t.cronExpression, timeZone: t.timeZone,
  nextRunAt: t.nextRunAt, lastRunAt: t.lastRunAt, lastStatus: t.lastStatus,
  lastError: t.lastError, eventType: t.eventType,
  sourceWorkflowId: t.sourceWorkflowId ? String(t.sourceWorkflowId) : undefined,
  webhookTokenHash: t.webhookTokenHash, webhookSecretCipher: t.webhookSecretCipher,
  createdAt: t.createdAt, updatedAt: t.updatedAt,
});
const toJob = (j: TriggerJobDoc): TriggerJobRecord => ({
  id: String(j._id), organizationId: String(j.organizationId),
  triggerId: String(j.triggerId), workflowId: String(j.workflowId),
  ownerId: String(j.ownerId), actorId: j.actorId, status: j.status, source: j.source,
  input: j.input ?? '', attempts: j.attempts, maxAttempts: j.maxAttempts,
  runAt: j.runAt, leaseUntil: j.leaseUntil,
  executionId: j.executionId ? String(j.executionId) : undefined,
  eventId: j.eventId ? String(j.eventId) : undefined,
  idempotencyKey: j.idempotencyKey, lastError: j.lastError,
  finishedAt: j.finishedAt, createdAt: j.createdAt, updatedAt: j.updatedAt,
});
const toEvent = (e: TriggerEventDoc): TriggerEventRecordInternal => ({
  id: String(e._id), organizationId: String(e.organizationId), type: e.type,
  payload: e.payload ?? {},
  sourceWorkflowId: e.sourceWorkflowId ? String(e.sourceWorkflowId) : undefined, actorId: e.actorId,
  status: e.status,
  matchedTriggerIds: (e.matchedTriggerIds ?? []).map(String),
  jobIds: (e.jobIds ?? []).map(String),
  idempotencyKey: e.idempotencyKey, error: e.error,
  fanoutToken: e.fanoutToken, fanoutLeaseUntil: e.fanoutLeaseUntil,
  createdAt: e.createdAt, updatedAt: e.updatedAt,
});

/** $set/$unset split so clearing optional fields really clears them. */
function splitPatch(patch: Record<string, unknown>): Record<string, unknown> {
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, ''> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) $unset[key] = '';
    else $set[key] = value;
  }
  const update: Record<string, unknown> = {};
  if (Object.keys($set).length > 0) update.$set = $set;
  if (Object.keys($unset).length > 0) update.$unset = $unset;
  return update;
}
const isDuplicateKey = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000;

export class MongooseWorkflowTriggerRepository implements WorkflowTriggerRepository {
  async create(input: Omit<WorkflowTriggerRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const t = await WorkflowTriggerModel.create({
      ...input,
      organizationId: oid(input.organizationId), workflowId: oid(input.workflowId),
      ownerId: oid(input.ownerId),
      sourceWorkflowId: input.sourceWorkflowId && isValidId(input.sourceWorkflowId)
        ? oid(input.sourceWorkflowId) : undefined,
    });
    return toTrigger(t);
  }
  async findById(organizationId: string, id: string) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const t = await WorkflowTriggerModel.findOne({
      _id: oid(id), organizationId: oid(organizationId),
    }).lean();
    return t ? toTrigger(t as WorkflowTriggerDoc) : null;
  }
  async findByWebhookTokenHash(tokenHash: string) {
    const t = await WorkflowTriggerModel.findOne({ webhookTokenHash: tokenHash }).lean();
    return t ? toTrigger(t as WorkflowTriggerDoc) : null;
  }
  async list(organizationId: string, page: number, limit: number, workflowId?: string) {
    if (!isValidId(organizationId)) return { items: [], total: 0 };
    if (workflowId !== undefined && !isValidId(workflowId)) return { items: [], total: 0 };
    const filter: Record<string, unknown> = { organizationId: oid(organizationId) };
    if (workflowId !== undefined) filter.workflowId = oid(workflowId);
    const [total, rows] = await Promise.all([
      WorkflowTriggerModel.countDocuments(filter),
      WorkflowTriggerModel.find(filter).sort({ createdAt: -1 })
        .skip((page - 1) * limit).limit(limit).lean(),
    ]);
    return { items: rows.map((r) => toTrigger(r as WorkflowTriggerDoc)), total };
  }
  async update(organizationId: string, id: string, patch: WorkflowTriggerPatch) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const { sourceWorkflowId, ...rest } = patch;
    const normalized: Record<string, unknown> = { ...rest };
    if ('sourceWorkflowId' in patch) {
      normalized.sourceWorkflowId = sourceWorkflowId && isValidId(sourceWorkflowId)
        ? oid(sourceWorkflowId) : undefined;
    }
    const t = await WorkflowTriggerModel.findOneAndUpdate(
      { _id: oid(id), organizationId: oid(organizationId) },
      splitPatch(normalized), { new: true },
    ).lean();
    return t ? toTrigger(t as WorkflowTriggerDoc) : null;
  }
  async delete(organizationId: string, id: string) {
    if (!isValidId(organizationId) || !isValidId(id)) return false;
    const r = await WorkflowTriggerModel.deleteOne({
      _id: oid(id), organizationId: oid(organizationId),
    });
    return r.deletedCount > 0;
  }
  async deleteByWorkflow(organizationId: string, workflowId: string) {
    if (!isValidId(organizationId) || !isValidId(workflowId)) return 0;
    const r = await WorkflowTriggerModel.deleteMany({
      organizationId: oid(organizationId), workflowId: oid(workflowId),
    });
    return r.deletedCount;
  }
  async listDueSchedules(now: Date, limit: number) {
    const rows = await WorkflowTriggerModel.find({
      type: 'schedule', enabled: true, nextRunAt: { $lte: now },
    }).sort({ nextRunAt: 1 }).limit(limit).lean();
    return rows.map((r) => toTrigger(r as WorkflowTriggerDoc));
  }
  async claimScheduleOccurrence(
    organizationId: string, id: string, expectedNextRunAt: Date, patch: WorkflowTriggerPatch,
  ) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const t = await WorkflowTriggerModel.findOneAndUpdate(
      {
        _id: oid(id), organizationId: oid(organizationId),
        type: 'schedule', enabled: true, nextRunAt: expectedNextRunAt,
      },
      splitPatch({ ...patch }), { new: true },
    ).lean();
    return t ? toTrigger(t as WorkflowTriggerDoc) : null;
  }
  async listEventTriggers(organizationId: string, eventType: string) {
    if (!isValidId(organizationId)) return [];
    const rows = await WorkflowTriggerModel.find({
      organizationId: oid(organizationId), type: 'event', enabled: true, eventType,
    }).lean();
    return rows.map((r) => toTrigger(r as WorkflowTriggerDoc));
  }
  async replaceWebhookSecretCipher(
    organizationId: string, id: string, expectedCipher: string, newCipher: string,
  ) {
    if (!isValidId(organizationId) || !isValidId(id)) return false;
    // The expected cipher is part of the filter: check and replace are
    // one atomic operation, so a rotation that landed after the caller
    // read the trigger makes this a no-op instead of a clobber.
    const t = await WorkflowTriggerModel.findOneAndUpdate(
      {
        _id: oid(id), organizationId: oid(organizationId),
        webhookSecretCipher: expectedCipher,
      },
      { $set: { webhookSecretCipher: newCipher } },
      { new: true },
    ).lean();
    return Boolean(t);
  }
  async listWebhookSecretCiphers() {
    const rows = await WorkflowTriggerModel.find(
      { webhookSecretCipher: { $exists: true, $nin: [null, ''] } },
      { webhookSecretCipher: 1 },
    ).lean();
    return rows.map((r) => (r as { webhookSecretCipher?: string }).webhookSecretCipher)
      .filter((c): c is string => Boolean(c));
  }
}

export class MongooseTriggerJobRepository implements TriggerJobRepository {
  async createIdempotent(input: Omit<TriggerJobRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    try {
      const j = await TriggerJobModel.create({
        ...input,
        organizationId: oid(input.organizationId), triggerId: oid(input.triggerId),
        workflowId: oid(input.workflowId), ownerId: oid(input.ownerId),
        executionId: input.executionId && isValidId(input.executionId) ? oid(input.executionId) : undefined,
        eventId: input.eventId && isValidId(input.eventId) ? oid(input.eventId) : undefined,
      });
      return { job: toJob(j), created: true };
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
      const existing = await TriggerJobModel.findOne({
        organizationId: oid(input.organizationId), idempotencyKey: input.idempotencyKey,
      }).lean();
      if (!existing) throw err;
      return { job: toJob(existing as TriggerJobDoc), created: false };
    }
  }
  async findById(organizationId: string, id: string) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const j = await TriggerJobModel.findOne({
      _id: oid(id), organizationId: oid(organizationId),
    }).lean();
    return j ? toJob(j as TriggerJobDoc) : null;
  }
  async listForTrigger(organizationId: string, triggerId: string, page: number, limit: number) {
    if (!isValidId(organizationId) || !isValidId(triggerId)) return { items: [], total: 0 };
    const filter = { organizationId: oid(organizationId), triggerId: oid(triggerId) };
    const [total, rows] = await Promise.all([
      TriggerJobModel.countDocuments(filter),
      TriggerJobModel.find(filter).sort({ createdAt: -1 })
        .skip((page - 1) * limit).limit(limit).lean(),
    ]);
    return { items: rows.map((r) => toJob(r as TriggerJobDoc)), total };
  }
  async update(organizationId: string, id: string, patch: TriggerJobPatch) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const { executionId, ...rest } = patch;
    const normalized: Record<string, unknown> = { ...rest };
    if ('executionId' in patch) {
      normalized.executionId = executionId && isValidId(executionId) ? oid(executionId) : undefined;
    }
    const j = await TriggerJobModel.findOneAndUpdate(
      { _id: oid(id), organizationId: oid(organizationId) },
      splitPatch(normalized), { new: true },
    ).lean();
    return j ? toJob(j as TriggerJobDoc) : null;
  }
  async cancelIfQueued(organizationId: string, id: string, finishedAt: Date) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const j = await TriggerJobModel.findOneAndUpdate(
      { _id: oid(id), organizationId: oid(organizationId), status: 'queued' },
      { $set: { status: 'cancelled', finishedAt } }, { new: true },
    ).lean();
    return j ? toJob(j as TriggerJobDoc) : null;
  }
  async claimNextDue(now: Date, leaseUntil: Date) {
    const j = await TriggerJobModel.findOneAndUpdate(
      {
        $or: [
          { status: 'queued', runAt: { $lte: now } },
          // Worker died mid-dispatch: lease expired, reclaim the job.
          { status: 'running', leaseUntil: { $lte: now } },
        ],
      },
      { $set: { status: 'running', leaseUntil }, $inc: { attempts: 1 } },
      { new: true, sort: { runAt: 1 } },
    ).lean();
    return j ? toJob(j as TriggerJobDoc) : null;
  }
  async deleteByTrigger(organizationId: string, triggerId: string) {
    if (!isValidId(organizationId) || !isValidId(triggerId)) return 0;
    const r = await TriggerJobModel.deleteMany({
      organizationId: oid(organizationId), triggerId: oid(triggerId),
    });
    return r.deletedCount;
  }
  async deleteByWorkflow(organizationId: string, workflowId: string) {
    if (!isValidId(organizationId) || !isValidId(workflowId)) return 0;
    const r = await TriggerJobModel.deleteMany({
      organizationId: oid(organizationId), workflowId: oid(workflowId),
    });
    return r.deletedCount;
  }
}

export class MongooseTriggerEventRepository implements TriggerEventRepository {
  async findByIdempotencyKey(organizationId: string, idempotencyKey: string) {
    if (!isValidId(organizationId)) return null;
    const e = await TriggerEventModel.findOne({
      organizationId: oid(organizationId), idempotencyKey,
    }).lean();
    return e ? toEvent(e as TriggerEventDoc) : null;
  }
  async createIdempotent(input: Omit<TriggerEventRecordInternal, 'id' | 'createdAt' | 'updatedAt'>) {
    try {
      const e = await TriggerEventModel.create({
        ...input,
        organizationId: oid(input.organizationId),
        sourceWorkflowId: input.sourceWorkflowId && isValidId(input.sourceWorkflowId)
          ? oid(input.sourceWorkflowId) : undefined,
        matchedTriggerIds: input.matchedTriggerIds.filter(isValidId).map(oid),
        jobIds: input.jobIds.filter(isValidId).map(oid),
      });
      return { event: toEvent(e), created: true };
    } catch (err) {
      if (!isDuplicateKey(err) || !input.idempotencyKey) throw err;
      const existing = await TriggerEventModel.findOne({
        organizationId: oid(input.organizationId), idempotencyKey: input.idempotencyKey,
      }).lean();
      if (!existing) throw err;
      return { event: toEvent(existing as TriggerEventDoc), created: false };
    }
  }
  async update(
    organizationId: string, id: string,
    patch: Partial<Pick<TriggerEventRecordInternal, 'status' | 'matchedTriggerIds' | 'jobIds' | 'error'>>,
  ) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const normalized: Record<string, unknown> = { ...patch };
    if (patch.matchedTriggerIds) normalized.matchedTriggerIds = patch.matchedTriggerIds.filter(isValidId).map(oid);
    if (patch.jobIds) normalized.jobIds = patch.jobIds.filter(isValidId).map(oid);
    const e = await TriggerEventModel.findOneAndUpdate(
      { _id: oid(id), organizationId: oid(organizationId) },
      splitPatch(normalized), { new: true },
    ).lean();
    return e ? toEvent(e as TriggerEventDoc) : null;
  }
  async claimFanout(
    organizationId: string, id: string, token: string, now: Date, leaseUntil: Date,
  ) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const e = await TriggerEventModel.findOneAndUpdate(
      {
        _id: oid(id), organizationId: oid(organizationId),
        status: { $in: ['pending', 'failed'] },
        $or: [
          { fanoutLeaseUntil: { $exists: false } },
          { fanoutLeaseUntil: { $lte: now } },
          { fanoutToken: token },
        ],
      },
      { $set: { status: 'pending', fanoutToken: token, fanoutLeaseUntil: leaseUntil } },
      { new: true },
    ).lean();
    return e ? toEvent(e as TriggerEventDoc) : null;
  }
  async addFanoutProgress(
    organizationId: string, id: string, triggerIds: string[], jobIds: string[],
  ) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const $addToSet: Record<string, unknown> = {};
    const triggers = triggerIds.filter(isValidId).map(oid);
    const jobs = jobIds.filter(isValidId).map(oid);
    if (triggers.length > 0) $addToSet.matchedTriggerIds = { $each: triggers };
    if (jobs.length > 0) $addToSet.jobIds = { $each: jobs };
    if (Object.keys($addToSet).length === 0) return null;
    const e = await TriggerEventModel.findOneAndUpdate(
      { _id: oid(id), organizationId: oid(organizationId) },
      { $addToSet }, { new: true },
    ).lean();
    return e ? toEvent(e as TriggerEventDoc) : null;
  }
  async finishFanout(
    organizationId: string, id: string, token: string,
    status: 'processed' | 'no_matching_triggers' | 'failed', error?: string,
  ) {
    if (!isValidId(organizationId) || !isValidId(id)) return null;
    const e = await TriggerEventModel.findOneAndUpdate(
      { _id: oid(id), organizationId: oid(organizationId), fanoutToken: token },
      splitPatch({
        status, error, fanoutToken: undefined, fanoutLeaseUntil: undefined,
      }),
      { new: true },
    ).lean();
    return e ? toEvent(e as TriggerEventDoc) : null;
  }
  async list(organizationId: string, page: number, limit: number) {
    if (!isValidId(organizationId)) return { items: [], total: 0 };
    const filter = { organizationId: oid(organizationId) };
    const [total, rows] = await Promise.all([
      TriggerEventModel.countDocuments(filter),
      TriggerEventModel.find(filter).sort({ createdAt: -1 })
        .skip((page - 1) * limit).limit(limit).lean(),
    ]);
    return { items: rows.map((r) => toEvent(r as TriggerEventDoc)), total };
  }
}
