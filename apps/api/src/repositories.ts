import { Types } from 'mongoose';
import type { AgentStatus, MessageRole, MessageStatus, ProviderName, Role } from '@agentflow/shared';
import {
  AgentModel, ConversationModel, MembershipModel, MessageModel, OrganizationModel, RefreshTokenModel, UserModel,
  type AgentDoc, type ConversationDoc, type MessageDoc,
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
  update(organizationId: string, id: string, patch: Partial<Pick<MessageRecord, 'content' | 'status' | 'provider' | 'model' | 'usage'>>): Promise<MessageRecord | null>;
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
  createdAt: m.createdAt, updatedAt: m.updatedAt,
});

export class MongooseAgentRepository implements AgentRepository {
  async create(input: Omit<AgentRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const a = await AgentModel.create({
      ...input, organizationId: oid(input.organizationId), ownerId: oid(input.ownerId),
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
    const a = await AgentModel.findOneAndUpdate(
      { _id: oid(id), organizationId: oid(organizationId) }, patch, { new: true },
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
  async update(organizationId: string, id: string, patch: Partial<Pick<MessageRecord, 'content' | 'status' | 'provider' | 'model' | 'usage'>>) {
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
