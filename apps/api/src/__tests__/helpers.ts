/** TEST ONLY in-memory repository implementations (never used by the app). */
import { randomUUID } from 'node:crypto';
import type { Role } from '@agentflow/shared';
import { AuthService } from '../auth/service.js';
import { TokenService } from '../auth/tokens.js';
import { loadConfig, type AppConfig } from '../config.js';
import type {
  MemberRecord, MembershipRecord, MembershipRepository, OrganizationRecord, OrganizationRepository,
  RefreshTokenRecord, RefreshTokenStore, UserRecord, UserRepository,
} from '../repositories.js';

export class InMemoryUsers implements UserRepository {
  rows = new Map<string, UserRecord>();
  async findByEmail(email: string) { return [...this.rows.values()].find((u) => u.email === email.toLowerCase()) ?? null; }
  async findById(id: string) { return this.rows.get(id) ?? null; }
  async create(input: { name: string; email: string; passwordHash: string }) {
    const u: UserRecord = { id: randomUUID(), createdAt: new Date(), ...input };
    this.rows.set(u.id, u); return u;
  }
  async deleteById(id: string) { this.rows.delete(id); }
}
export class InMemoryOrganizations implements OrganizationRepository {
  rows = new Map<string, OrganizationRecord>();
  constructor(private memberships: InMemoryMemberships) {}
  async create(input: { name: string; slug: string; createdBy: string }) {
    const o: OrganizationRecord = { id: randomUUID(), createdAt: new Date(), ...input };
    this.rows.set(o.id, o); return o;
  }
  async findById(id: string) { return this.rows.get(id) ?? null; }
  async findBySlug(slug: string) { return [...this.rows.values()].find((o) => o.slug === slug) ?? null; }
  async listForUser(userId: string) {
    return (await this.memberships.listForUser(userId)).flatMap((m) => {
      const organization = this.rows.get(m.organizationId);
      return organization ? [{ organization, role: m.role }] : [];
    });
  }
  async updateName(organizationId: string, name: string) {
    const o = this.rows.get(organizationId); if (!o) return null;
    o.name = name; return o;
  }
  async deleteById(id: string) { this.rows.delete(id); }
}
export class InMemoryMemberships implements MembershipRepository {
  rows: MembershipRecord[] = [];
  constructor(private users: InMemoryUsers) {}
  async create(input: { organizationId: string; userId: string; role: Role }) {
    if (await this.find(input.organizationId, input.userId)) throw new Error('duplicate membership');
    const m: MembershipRecord = { id: randomUUID(), createdAt: new Date(), ...input };
    this.rows.push(m); return m;
  }
  async find(organizationId: string, userId: string) {
    return this.rows.find((m) => m.organizationId === organizationId && m.userId === userId) ?? null;
  }
  async listForUser(userId: string) { return this.rows.filter((m) => m.userId === userId); }
  async listMembers(organizationId: string, page: number, limit: number) {
    // Mirrors the Mongo filter: organizationId always scopes the query.
    const scoped = this.rows.filter((m) => m.organizationId === organizationId);
    const items: MemberRecord[] = scoped.slice((page - 1) * limit, page * limit).flatMap((m) => {
      const u = this.users.rows.get(m.userId);
      return u ? [{ ...m, user: { id: u.id, name: u.name, email: u.email, createdAt: u.createdAt } }] : [];
    });
    return { items, total: scoped.length };
  }
}
export class InMemoryRefreshTokens implements RefreshTokenStore {
  rows = new Map<string, RefreshTokenRecord>();
  async create(record: RefreshTokenRecord) { this.rows.set(record.tokenHash, { ...record }); }
  async findByHash(tokenHash: string) { const r = this.rows.get(tokenHash); return r ? { ...r } : null; }
  async markRotated(tokenHash: string, replacedByTokenHash: string) {
    const r = this.rows.get(tokenHash);
    if (!r || r.revokedAt) return false;
    r.revokedAt = new Date(); r.replacedByTokenHash = replacedByTokenHash; return true;
  }
  async revokeFamily(familyId: string) {
    for (const r of this.rows.values()) if (r.familyId === familyId && !r.revokedAt) r.revokedAt = new Date();
  }
  async revokeByHash(tokenHash: string) {
    const r = this.rows.get(tokenHash); if (r && !r.revokedAt) r.revokedAt = new Date();
  }
}

export function testConfig(overrides: Record<string, string | undefined> = {}): AppConfig {
  return loadConfig({
    NODE_ENV: 'test', LOG_LEVEL: 'silent',
    JWT_SECRET: 'test-access-secret-at-least-32-chars-long',
    JWT_REFRESH_SECRET: 'test-refresh-secret-at-least-32-chars!!',
    ...overrides,
  });
}

export function makeDeps(config: AppConfig = testConfig()) {
  const users = new InMemoryUsers();
  const memberships = new InMemoryMemberships(users);
  const organizations = new InMemoryOrganizations(memberships);
  const refreshTokens = new InMemoryRefreshTokens();
  const tokenService = new TokenService(refreshTokens, {
    jwtSecret: config.jwtSecret, jwtRefreshSecret: config.jwtRefreshSecret,
    accessTtlSeconds: config.accessTokenTtlSeconds, refreshTtlSeconds: config.refreshTokenTtlSeconds,
  });
  const authService = new AuthService(users, organizations, memberships, tokenService);
  return { config, users, memberships, organizations, refreshTokens, tokenService, authService };
}
