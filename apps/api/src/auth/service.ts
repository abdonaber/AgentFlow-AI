import { randomBytes } from 'node:crypto';
import {
  API_ERROR_CODES, paginate,
  type LoginInput, type Paginated, type MemberSummary, type RegisterInput,
} from '@agentflow/shared';
import { ApiError } from '../errors.js';
import type {
  MembershipRepository, OrganizationRecord, OrganizationRepository, UserRecord, UserRepository,
} from '../repositories.js';
import { dummyPasswordHash, hashPassword, verifyPassword } from './password.js';
import type { TokenService } from './tokens.js';

export function slugify(name: string): string {
  const slug = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return slug.length >= 2 ? slug : `org-${randomBytes(3).toString('hex')}`;
}

export const toUserSummary = (u: UserRecord) => ({ id: u.id, name: u.name, email: u.email, createdAt: u.createdAt.toISOString() });
export const toOrganizationSummary = (o: OrganizationRecord) =>
  ({ id: o.id, name: o.name, slug: o.slug, createdAt: o.createdAt.toISOString() });

export interface AuthResult {
  user: ReturnType<typeof toUserSummary>;
  organization: ReturnType<typeof toOrganizationSummary>;
  role: 'owner' | 'admin' | 'member';
  tokens: Awaited<ReturnType<TokenService['issuePair']>>;
}

export class AuthService {
  constructor(
    private readonly users: UserRepository,
    private readonly organizations: OrganizationRepository,
    private readonly memberships: MembershipRepository,
    private readonly tokens: TokenService,
  ) {}

  private async uniqueSlug(base: string): Promise<string> {
    let slug = base;
    for (let i = 0; i < 5; i++) {
      if (!(await this.organizations.findBySlug(slug))) return slug;
      slug = `${base}-${randomBytes(2).toString('hex')}`;
    }
    throw ApiError.conflict(API_ERROR_CODES.SLUG_TAKEN, 'Could not allocate a unique organization slug');
  }

  async createOrganization(userId: string, name: string, requestedSlug?: string) {
    const slug = requestedSlug
      ? (await this.organizations.findBySlug(requestedSlug)
          ? (() => { throw ApiError.conflict(API_ERROR_CODES.SLUG_TAKEN, 'Organization slug is already taken'); })()
          : requestedSlug)
      : await this.uniqueSlug(slugify(name));
    const organization = await this.organizations.create({ name, slug, createdBy: userId });
    try {
      const membership = await this.memberships.create({ organizationId: organization.id, userId, role: 'owner' });
      return { organization, membership };
    } catch (err) {
      await this.organizations.deleteById(organization.id).catch(() => undefined);
      throw err;
    }
  }

  /** Register = create user + their first organization + owner membership.
   *  Sequential with compensating deletes (no replica-set transaction assumed). */
  async register(input: RegisterInput): Promise<AuthResult> {
    if (await this.users.findByEmail(input.email)) {
      throw ApiError.conflict(API_ERROR_CODES.EMAIL_TAKEN, 'Email is already registered');
    }
    const user = await this.users.create({
      name: input.name, email: input.email, passwordHash: await hashPassword(input.password),
    });
    try {
      const { organization, membership } = await this.createOrganization(user.id, input.organizationName);
      const tokens = await this.tokens.issuePair(user.id, organization.id);
      return { user: toUserSummary(user), organization: toOrganizationSummary(organization), role: membership.role, tokens };
    } catch (err) {
      await this.users.deleteById(user.id).catch(() => undefined);
      throw err;
    }
  }

  async login(input: LoginInput): Promise<AuthResult> {
    const user = await this.users.findByEmail(input.email);
    const passwordOk = await verifyPassword(input.password, user?.passwordHash ?? (await dummyPasswordHash()));
    if (!user || !passwordOk) {
      throw new ApiError(401, API_ERROR_CODES.INVALID_CREDENTIALS, 'Invalid email or password');
    }
    const mine = await this.organizations.listForUser(user.id);
    const first = mine[0];
    if (!first) throw ApiError.forbidden('User does not belong to any organization');
    const tokens = await this.tokens.issuePair(user.id, first.organization.id);
    return {
      user: toUserSummary(user), organization: toOrganizationSummary(first.organization),
      role: first.role, tokens,
    };
  }
}

/**
 * Tenant-scoped member listing: membership of the REQUESTER in exactly this
 * organization is verified first, then the repository query is filtered by
 * organizationId. A member of org A can never list org B through this path.
 */
export async function listMembersForUser(
  memberships: MembershipRepository,
  organizationId: string,
  requesterUserId: string,
  page: number,
  limit: number,
): Promise<Paginated<MemberSummary>> {
  if (!organizationId) throw ApiError.validation('organizationId is required');
  const membership = await memberships.find(organizationId, requesterUserId);
  if (!membership) throw ApiError.notMember();
  const { items, total } = await memberships.listMembers(organizationId, page, limit);
  return paginate(items.map((m) => ({
    id: m.id, organizationId: m.organizationId, userId: m.userId, role: m.role,
    createdAt: m.createdAt.toISOString(),
    user: { ...m.user, createdAt: m.user.createdAt.toISOString() },
  })), page, limit, total);
}

/** Resolve an organization only if the user is a member of it. */
export async function getOrganizationForUser(
  organizations: OrganizationRepository,
  memberships: MembershipRepository,
  organizationId: string,
  userId: string,
) {
  const membership = await memberships.find(organizationId, userId);
  if (!membership) throw ApiError.notMember();
  const organization = await organizations.findById(organizationId);
  if (!organization) throw ApiError.notFound('Organization not found');
  return { organization, membership };
}
