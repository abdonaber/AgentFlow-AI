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
  const agents = new InMemoryAgents();
  const conversations = new InMemoryConversations();
  const messages = new InMemoryMessages();
  return {
    config, users, memberships, organizations, refreshTokens, tokenService, authService,
    agents, conversations, messages,
  };
}

/* ------------------------------------- Phase 2 in-memory repos (TEST ONLY) */
import type { ChatMessage, ChatOptions, LlmProvider, ProviderName } from '@agentflow/ai';
import type { ProviderFactory } from '../agents/runtime.js';
import type {
  AgentListFilter, AgentRecord, AgentRepository, ConversationRecord, ConversationRepository,
  MessageRecord, MessageRepository,
} from '../repositories.js';

let tick = 0;
const now = () => new Date(Date.now() + (tick += 1));

export class InMemoryAgents implements AgentRepository {
  rows = new Map<string, AgentRecord>();
  async create(input: Omit<AgentRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const a: AgentRecord = { id: randomUUID(), createdAt: now(), updatedAt: now(), ...input };
    this.rows.set(a.id, a); return a;
  }
  async findById(organizationId: string, id: string) {
    const a = this.rows.get(id);
    return a && a.organizationId === organizationId ? a : null;
  }
  async list(organizationId: string, filter: AgentListFilter, page: number, limit: number) {
    let scoped = [...this.rows.values()].filter((a) => a.organizationId === organizationId);
    if (filter.status) scoped = scoped.filter((a) => a.status === filter.status);
    if (filter.provider) scoped = scoped.filter((a) => a.provider === filter.provider);
    if (filter.search) {
      const q = filter.search.toLowerCase();
      scoped = scoped.filter((a) => a.name.toLowerCase().includes(q) || a.description.toLowerCase().includes(q));
    }
    scoped.sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime());
    return { items: scoped.slice((page - 1) * limit, page * limit), total: scoped.length };
  }
  async update(organizationId: string, id: string, patch: Partial<AgentRecord>) {
    const a = await this.findById(organizationId, id);
    if (!a) return null;
    Object.assign(a, patch, { updatedAt: now() });
    return a;
  }
  async delete(organizationId: string, id: string) {
    if (!(await this.findById(organizationId, id))) return false;
    return this.rows.delete(id);
  }
}
export class InMemoryConversations implements ConversationRepository {
  rows = new Map<string, ConversationRecord>();
  async create(input: { organizationId: string; agentId: string; ownerId: string; title: string }) {
    const c: ConversationRecord = { id: randomUUID(), createdAt: now(), updatedAt: now(), ...input };
    this.rows.set(c.id, c); return c;
  }
  async findOwned(organizationId: string, id: string, ownerId: string) {
    const c = this.rows.get(id);
    return c && c.organizationId === organizationId && c.ownerId === ownerId ? c : null;
  }
  async listForAgent(organizationId: string, agentId: string, ownerId: string, page: number, limit: number) {
    const scoped = [...this.rows.values()]
      .filter((c) => c.organizationId === organizationId && c.agentId === agentId && c.ownerId === ownerId)
      .sort((x, y) => y.updatedAt.getTime() - x.updatedAt.getTime());
    return { items: scoped.slice((page - 1) * limit, page * limit), total: scoped.length };
  }
  async setTitle(organizationId: string, id: string, title: string) {
    const c = this.rows.get(id);
    if (c && c.organizationId === organizationId) { c.title = title; c.updatedAt = now(); }
  }
  async touch(organizationId: string, id: string) {
    const c = this.rows.get(id);
    if (c && c.organizationId === organizationId) c.updatedAt = now();
  }
  async delete(organizationId: string, id: string) {
    const c = this.rows.get(id);
    if (!c || c.organizationId !== organizationId) return false;
    return this.rows.delete(id);
  }
  async deleteByAgent(organizationId: string, agentId: string) {
    const ids = [...this.rows.values()]
      .filter((c) => c.organizationId === organizationId && c.agentId === agentId).map((c) => c.id);
    ids.forEach((id) => this.rows.delete(id));
    return ids.length;
  }
}
export class InMemoryMessages implements MessageRepository {
  rows = new Map<string, MessageRecord>();
  async create(input: Omit<MessageRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const m: MessageRecord = { id: randomUUID(), createdAt: now(), updatedAt: now(), ...input };
    this.rows.set(m.id, m); return m;
  }
  async update(organizationId: string, id: string, patch: Partial<MessageRecord>) {
    const m = this.rows.get(id);
    if (!m || m.organizationId !== organizationId) return null;
    Object.assign(m, patch, { updatedAt: now() });
    return m;
  }
  async listByConversation(organizationId: string, conversationId: string, limit: number) {
    return [...this.rows.values()]
      .filter((m) => m.organizationId === organizationId && m.conversationId === conversationId)
      .sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime())
      .slice(-limit);
  }
  async deleteByConversation(organizationId: string, conversationId: string) {
    const ids = [...this.rows.values()]
      .filter((m) => m.organizationId === organizationId && m.conversationId === conversationId).map((m) => m.id);
    ids.forEach((id) => this.rows.delete(id));
    return ids.length;
  }
  async deleteByAgent(organizationId: string, agentId: string) {
    const ids = [...this.rows.values()]
      .filter((m) => m.organizationId === organizationId && m.agentId === agentId).map((m) => m.id);
    ids.forEach((id) => this.rows.delete(id));
    return ids.length;
  }
}

/** TEST ONLY fake LLM provider — never used by application code. */
export interface FakeProviderBehavior {
  tokens?: string[];
  chatContent?: string;
  /** Thrown by chat, and by stream after `streamErrorAfter` tokens. */
  error?: Error;
  streamErrorAfter?: number;
  /** Delay before chat resolves / between stream tokens. */
  delayMs?: number;
  /** Stream/chat wait until the AbortSignal fires, then reject AbortError. */
  hangUntilAbort?: boolean;
}
export function makeFakeProviderFactory(behavior: FakeProviderBehavior = {}) {
  const calls: Array<{ provider: ProviderName; model: string; messages: ChatMessage[]; options?: ChatOptions }> = [];
  let aborted = false;
  const wait = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer); aborted = true;
      const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
    }, { once: true });
  });
  const factory: ProviderFactory = (provider, model) => {
    const tokens = behavior.tokens ?? ['Hello', ' from', ' fake'];
    const fake: LlmProvider = {
      name: provider, model,
      async chat(messages, options) {
        calls.push({ provider, model, messages, options });
        if (behavior.hangUntilAbort) await wait(60000, options?.signal);
        else if (behavior.delayMs) await wait(behavior.delayMs, options?.signal);
        if (options?.signal?.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
        if (behavior.error) throw behavior.error;
        return {
          content: behavior.chatContent ?? tokens.join(''), provider, model, toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
      async *stream(messages, options) {
        calls.push({ provider, model, messages, options });
        let i = 0;
        for (const token of tokens) {
          if (behavior.hangUntilAbort && i > 0) await wait(60000, options?.signal);
          else if (behavior.delayMs) await wait(behavior.delayMs, options?.signal);
          if (options?.signal?.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
          if (behavior.error && i >= (behavior.streamErrorAfter ?? 0)) throw behavior.error;
          yield token;
          i += 1;
        }
        if (behavior.error && i >= (behavior.streamErrorAfter ?? 0) && (behavior.streamErrorAfter ?? 0) >= tokens.length) {
          throw behavior.error;
        }
      },
    };
    return fake;
  };
  return { factory, calls, wasAborted: () => aborted };
}
