import { Types } from 'mongoose';
import type { Role } from '@agentflow/shared';
import { MembershipModel, OrganizationModel, RefreshTokenModel, UserModel } from './models.js';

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
