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
  const memories = new InMemoryMemories();
  const knowledgeBases = new InMemoryKnowledgeBases();
  const knowledgeDocuments = new InMemoryKnowledgeDocuments();
  const documentChunks = new InMemoryDocumentChunks();
  const toolSettings = new InMemoryToolSettings();
  const toolApprovals = new InMemoryToolApprovals();
  const workflows = new InMemoryWorkflows();
  const workflowExecutions = new InMemoryWorkflowExecutions();
  const workflowCheckpoints = new InMemoryCheckpointStorage();
  const workflowTriggers = new InMemoryWorkflowTriggers();
  const triggerJobs = new InMemoryTriggerJobs();
  const triggerEvents = new InMemoryTriggerEvents();
  return {
    config, users, memberships, organizations, refreshTokens, tokenService, authService,
    agents, conversations, messages, memories, knowledgeBases, knowledgeDocuments, documentChunks,
    toolSettings, toolApprovals, workflows, workflowExecutions, workflowCheckpoints,
    workflowTriggers, triggerJobs, triggerEvents,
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
  /** TEST ONLY scripted tool calls: each inner array is returned (as
   *  toolCalls) on successive model rounds that offer tools; after the
   *  script is exhausted the fake answers with chatContent/tokens. */
  toolCallScript?: Array<Array<{ id: string; name: string; args: Record<string, unknown> }>>;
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
  let scriptRound = 0;
  const nextToolCalls = (options?: ChatOptions) => {
    if (!options?.tools?.length || !behavior.toolCallScript) return [];
    const calls = behavior.toolCallScript[scriptRound] ?? [];
    scriptRound += 1;
    return calls;
  };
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
        const toolCalls = nextToolCalls(options);
        return {
          content: toolCalls.length ? '' : behavior.chatContent ?? tokens.join(''),
          provider, model, toolCalls,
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
      async *streamChat(messages, options) {
        calls.push({ provider, model, messages, options });
        const toolCalls = nextToolCalls(options);
        if (toolCalls.length) {
          yield { type: 'tool_calls' as const, toolCalls };
          return;
        }
        let i = 0;
        for (const token of tokens) {
          if (behavior.hangUntilAbort && i > 0) await wait(60000, options?.signal);
          else if (behavior.delayMs) await wait(behavior.delayMs, options?.signal);
          if (options?.signal?.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
          if (behavior.error && i >= (behavior.streamErrorAfter ?? 0)) throw behavior.error;
          yield { type: 'text' as const, delta: token };
          i += 1;
        }
      },
    };
    return fake;
  };
  return { factory, calls, wasAborted: () => aborted };
}

/* ------------------------------------- Phase 3 in-memory repos (TEST ONLY) */
import { cosineSimilarity, tokenize, type Embedder } from '@agentflow/ai';
import type {
  ChunkSearchHit, DocumentChunkRecord, DocumentChunkRepository, KnowledgeBaseRecord,
  KnowledgeBaseRepository, KnowledgeDocumentRecord, KnowledgeDocumentRepository,
  MemoryRecord, MemoryRepository,
} from '../repositories.js';

export class InMemoryMemories implements MemoryRepository {
  rows = new Map<string, MemoryRecord>();
  async create(input: Omit<MemoryRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const m: MemoryRecord = { id: randomUUID(), createdAt: now(), updatedAt: now(), ...input };
    this.rows.set(m.id, m); return m;
  }
  async listForAgentUser(organizationId: string, agentId: string, userId: string, limit: number) {
    return [...this.rows.values()]
      .filter((m) => m.organizationId === organizationId && m.agentId === agentId && m.userId === userId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, limit);
  }
  async countForAgentUser(organizationId: string, agentId: string, userId: string) {
    return (await this.listForAgentUser(organizationId, agentId, userId, Number.MAX_SAFE_INTEGER)).length;
  }
  async delete(organizationId: string, id: string, userId: string) {
    const m = this.rows.get(id);
    if (!m || m.organizationId !== organizationId || m.userId !== userId) return false;
    return this.rows.delete(id);
  }
  async deleteByAgent(organizationId: string, agentId: string) {
    const ids = [...this.rows.values()]
      .filter((m) => m.organizationId === organizationId && m.agentId === agentId).map((m) => m.id);
    ids.forEach((id) => this.rows.delete(id));
    return ids.length;
  }
}

export class InMemoryKnowledgeBases implements KnowledgeBaseRepository {
  rows = new Map<string, KnowledgeBaseRecord>();
  async create(input: Omit<KnowledgeBaseRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const k: KnowledgeBaseRecord = { id: randomUUID(), createdAt: now(), updatedAt: now(), ...input };
    this.rows.set(k.id, k); return k;
  }
  async findById(organizationId: string, id: string) {
    const k = this.rows.get(id);
    return k && k.organizationId === organizationId ? k : null;
  }
  async list(organizationId: string, page: number, limit: number) {
    const scoped = [...this.rows.values()]
      .filter((k) => k.organizationId === organizationId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return { items: scoped.slice((page - 1) * limit, page * limit), total: scoped.length };
  }
  async update(organizationId: string, id: string, patch: Partial<KnowledgeBaseRecord>) {
    const k = await this.findById(organizationId, id);
    if (!k) return null;
    Object.assign(k, patch, { updatedAt: now() });
    return k;
  }
  async delete(organizationId: string, id: string) {
    if (!(await this.findById(organizationId, id))) return false;
    return this.rows.delete(id);
  }
}

export class InMemoryKnowledgeDocuments implements KnowledgeDocumentRepository {
  rows = new Map<string, KnowledgeDocumentRecord>();
  async create(input: Omit<KnowledgeDocumentRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const d: KnowledgeDocumentRecord = { id: randomUUID(), createdAt: now(), updatedAt: now(), ...input };
    this.rows.set(d.id, d); return d;
  }
  async findById(organizationId: string, knowledgeBaseId: string, id: string) {
    const d = this.rows.get(id);
    return d && d.organizationId === organizationId && d.knowledgeBaseId === knowledgeBaseId ? d : null;
  }
  async listForKnowledgeBase(organizationId: string, knowledgeBaseId: string, page: number, limit: number) {
    const scoped = [...this.rows.values()]
      .filter((d) => d.organizationId === organizationId && d.knowledgeBaseId === knowledgeBaseId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return { items: scoped.slice((page - 1) * limit, page * limit), total: scoped.length };
  }
  async countForKnowledgeBase(organizationId: string, knowledgeBaseId: string) {
    return [...this.rows.values()]
      .filter((d) => d.organizationId === organizationId && d.knowledgeBaseId === knowledgeBaseId).length;
  }
  async countsByKnowledgeBase(organizationId: string, knowledgeBaseIds: string[]) {
    const counts = new Map<string, number>();
    for (const id of knowledgeBaseIds) {
      counts.set(id, await this.countForKnowledgeBase(organizationId, id));
    }
    return counts;
  }
  async update(organizationId: string, id: string, patch: Partial<KnowledgeDocumentRecord>) {
    const d = this.rows.get(id);
    if (!d || d.organizationId !== organizationId) return null;
    Object.assign(d, patch, { updatedAt: now() });
    return d;
  }
  async delete(organizationId: string, knowledgeBaseId: string, id: string) {
    if (!(await this.findById(organizationId, knowledgeBaseId, id))) return false;
    return this.rows.delete(id);
  }
  async deleteByKnowledgeBase(organizationId: string, knowledgeBaseId: string) {
    const ids = [...this.rows.values()]
      .filter((d) => d.organizationId === organizationId && d.knowledgeBaseId === knowledgeBaseId)
      .map((d) => d.id);
    ids.forEach((id) => this.rows.delete(id));
    return ids.length;
  }
}

export class InMemoryDocumentChunks implements DocumentChunkRepository {
  rows = new Map<string, DocumentChunkRecord>();
  /** TEST ONLY: simulate an Atlas cluster without the vector index. */
  atlasFails = false;
  async replaceForDocument(
    organizationId: string, documentId: string,
    chunks: Array<Omit<DocumentChunkRecord, 'id' | 'createdAt' | 'updatedAt'>>,
  ) {
    await this.deleteByDocument(organizationId, documentId);
    for (const c of chunks) {
      const record: DocumentChunkRecord = { id: randomUUID(), createdAt: now(), updatedAt: now(), ...c };
      this.rows.set(record.id, record);
    }
  }
  async deleteByDocument(organizationId: string, documentId: string) {
    const ids = [...this.rows.values()]
      .filter((c) => c.organizationId === organizationId && c.documentId === documentId).map((c) => c.id);
    ids.forEach((id) => this.rows.delete(id));
    return ids.length;
  }
  async deleteByKnowledgeBase(organizationId: string, knowledgeBaseId: string) {
    const ids = [...this.rows.values()]
      .filter((c) => c.organizationId === organizationId && c.knowledgeBaseId === knowledgeBaseId)
      .map((c) => c.id);
    ids.forEach((id) => this.rows.delete(id));
    return ids.length;
  }
  async listForSearch(organizationId: string, knowledgeBaseIds: string[], limit: number) {
    return [...this.rows.values()]
      .filter((c) => c.organizationId === organizationId && knowledgeBaseIds.includes(c.knowledgeBaseId))
      .slice(0, limit);
  }
  async searchAtlas(
    organizationId: string, knowledgeBaseIds: string[], queryVector: number[], topK: number,
  ): Promise<ChunkSearchHit[]> {
    if (this.atlasFails) throw new Error('vector index not found (simulated)');
    const scoped = await this.listForSearch(organizationId, knowledgeBaseIds, Number.MAX_SAFE_INTEGER);
    return scoped
      .map((chunk) => ({ chunk, score: cosineSimilarity(queryVector, chunk.embedding) }))
      .sort((a, b) => b.score - a.score).slice(0, topK);
  }
}

/**
 * TEST ONLY deterministic embedder: hashed bag-of-words vectors. Similar
 * texts get similar vectors, which is enough to test retrieval plumbing —
 * it is NOT a semantic model and never proves a live integration.
 */
export function makeFakeEmbedder(options: { fail?: boolean } = {}): Embedder & { calls: string[][] } {
  const calls: string[][] = [];
  const dims = 64;
  return {
    provider: 'google', model: 'test-only-embedder', calls,
    async embed(texts: string[]) {
      calls.push(texts);
      if (options.fail) {
        const { ProviderError } = await import('@agentflow/ai');
        throw new ProviderError('google', 'unavailable', 503);
      }
      const embeddings = texts.map((text) => {
        const vector = Array.from({ length: dims }, () => 0);
        for (const word of tokenize(text)) {
          let hash = 0;
          for (const ch of word) hash = (hash * 31 + ch.codePointAt(0)!) % 100000;
          vector[hash % dims]! += 1;
        }
        const norm = Math.sqrt(vector.reduce((s, v) => s + v * v, 0)) || 1;
        return vector.map((v) => v / norm);
      });
      return { embeddings, provider: 'google' as const, model: 'test-only-embedder', dimensions: dims };
    },
  };
}

/* ------------------------------------- Phase 4 in-memory repos (TEST ONLY) */
import type {
  ToolApprovalRecord, ToolApprovalRepository, ToolSettingRecord, ToolSettingRepository,
} from '../repositories.js';

export class InMemoryToolSettings implements ToolSettingRepository {
  rows = new Map<string, ToolSettingRecord>();
  async listForOrganization(organizationId: string) {
    return [...this.rows.values()].filter((r) => r.organizationId === organizationId);
  }
  async upsert(organizationId: string, toolName: string, enabled: boolean, updatedBy: string) {
    const key = `${organizationId}:${toolName}`;
    const existing = this.rows.get(key);
    const record: ToolSettingRecord = existing
      ? { ...existing, enabled, updatedBy, updatedAt: now() }
      : {
        id: randomUUID(), organizationId, toolName, enabled, updatedBy,
        createdAt: now(), updatedAt: now(),
      };
    this.rows.set(key, record);
    return record;
  }
}

export class InMemoryToolApprovals implements ToolApprovalRepository {
  rows = new Map<string, ToolApprovalRecord>();
  async create(input: Omit<ToolApprovalRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const r: ToolApprovalRecord = { id: randomUUID(), createdAt: now(), updatedAt: now(), ...input };
    this.rows.set(r.id, r);
    return r;
  }
  async findOwned(organizationId: string, id: string, userId: string) {
    const r = this.rows.get(id);
    return r && r.organizationId === organizationId && r.userId === userId ? r : null;
  }
  async findPendingForConversation(organizationId: string, conversationId: string, userId: string) {
    const rows = [...this.rows.values()].filter((r) =>
      r.organizationId === organizationId && r.conversationId === conversationId
      && r.userId === userId && r.status === 'pending'
      && r.expiresAt.getTime() > Date.now());
    return rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null;
  }
  async claim(organizationId: string, id: string, userId: string, status: 'approved' | 'rejected') {
    const r = await this.findOwned(organizationId, id, userId);
    if (!r || r.status !== 'pending' || r.expiresAt.getTime() <= Date.now()) return null;
    r.status = status;
    r.updatedAt = now();
    return r;
  }
  async deleteByConversation(organizationId: string, conversationId: string) {
    const ids = [...this.rows.values()]
      .filter((r) => r.organizationId === organizationId && r.conversationId === conversationId)
      .map((r) => r.id);
    ids.forEach((id) => this.rows.delete(id));
    return ids.length;
  }
  async deleteByAgent(organizationId: string, agentId: string) {
    const ids = [...this.rows.values()]
      .filter((r) => r.organizationId === organizationId && r.agentId === agentId)
      .map((r) => r.id);
    ids.forEach((id) => this.rows.delete(id));
    return ids.length;
  }
}

/* ------------------------------------- Phase 5 in-memory repos (TEST ONLY) */
import type { CheckpointStorage, StoredCheckpoint, StoredCheckpointWrite } from '@agentflow/ai';
import type {
  WorkflowExecutionRecord, WorkflowExecutionRepository, WorkflowRecord, WorkflowRepository,
} from '../repositories.js';

export class InMemoryWorkflows implements WorkflowRepository {
  rows = new Map<string, WorkflowRecord>();
  /** skip_if_running reservations, keyed by workflow id (TEST ONLY
   *  mirror of the atomic conditional update on the workflow doc). */
  reservations = new Map<string, { token: string; leaseUntil: Date }>();
  async create(input: Omit<WorkflowRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const w: WorkflowRecord = { id: randomUUID(), createdAt: now(), updatedAt: now(), ...input };
    this.rows.set(w.id, w); return w;
  }
  async findById(organizationId: string, id: string) {
    const w = this.rows.get(id);
    return w && w.organizationId === organizationId ? w : null;
  }
  async list(organizationId: string, page: number, limit: number) {
    const scoped = [...this.rows.values()]
      .filter((w) => w.organizationId === organizationId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return { items: scoped.slice((page - 1) * limit, page * limit), total: scoped.length };
  }
  async update(organizationId: string, id: string, patch: Partial<WorkflowRecord>) {
    const w = await this.findById(organizationId, id);
    if (!w) return null;
    Object.assign(w, patch, { updatedAt: now() });
    return w;
  }
  async delete(organizationId: string, id: string) {
    if (!(await this.findById(organizationId, id))) return false;
    this.reservations.delete(id);
    return this.rows.delete(id);
  }
  async tryAcquireRunReservation(
    organizationId: string, id: string, token: string, at: Date, leaseUntil: Date,
  ) {
    // Synchronous check-and-set (no await in between) mirrors the atomic
    // conditional update: exactly one concurrent caller wins.
    const w = this.rows.get(id);
    if (!w || w.organizationId !== organizationId) return 'missing' as const;
    const held = this.reservations.get(id);
    if (held && held.token !== token && held.leaseUntil.getTime() > at.getTime()) {
      return 'held' as const;
    }
    this.reservations.set(id, { token, leaseUntil });
    return 'acquired' as const;
  }
  async releaseRunReservation(organizationId: string, id: string, token: string) {
    const w = this.rows.get(id);
    if (!w || w.organizationId !== organizationId) return false;
    if (this.reservations.get(id)?.token !== token) return false;
    return this.reservations.delete(id);
  }
}

export class InMemoryWorkflowExecutions implements WorkflowExecutionRepository {
  rows = new Map<string, WorkflowExecutionRecord>();
  async create(input: Omit<WorkflowExecutionRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const e: WorkflowExecutionRecord = {
      id: randomUUID(), createdAt: now(), updatedAt: now(),
      ...input, stepRuns: input.stepRuns.map((r) => ({ ...r })),
    };
    this.rows.set(e.id, e); return e;
  }
  async findById(organizationId: string, id: string) {
    const e = this.rows.get(id);
    return e && e.organizationId === organizationId ? e : null;
  }
  async findByIdempotencyKey(organizationId: string, workflowId: string, key: string) {
    return [...this.rows.values()].find((e) =>
      e.organizationId === organizationId && e.workflowId === workflowId
      && e.idempotencyKey === key) ?? null;
  }
  async listForWorkflow(
    organizationId: string, workflowId: string, page: number, limit: number, ownerId?: string,
  ) {
    const scoped = [...this.rows.values()]
      .filter((e) => e.organizationId === organizationId && e.workflowId === workflowId
        && (ownerId === undefined || e.ownerId === ownerId))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return { items: scoped.slice((page - 1) * limit, page * limit), total: scoped.length };
  }
  async update(
    organizationId: string, id: string,
    patch: Partial<WorkflowExecutionRecord>,
  ) {
    const e = await this.findById(organizationId, id);
    if (!e) return null;
    // Mirror Mongo $unset semantics: undefined removes the field entirely.
    const record = e as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete record[key];
      else record[key] = value;
    }
    e.updatedAt = now();
    return e;
  }
  async claimApproval(
    organizationId: string, id: string, approvalId: string,
    decision: 'approve' | 'reject', decidedBy: string, at: Date,
    leaseUntil?: Date,
  ) {
    // Synchronous check-and-set mirrors the atomic conditional update:
    // exactly one concurrent decision for an approval wins.
    const e = this.rows.get(id);
    if (!e || e.organizationId !== organizationId || e.status !== 'waiting_approval') return null;
    const approval = e.approvals?.find((a) => a.id === approvalId);
    if (!approval || approval.status !== 'pending'
      || new Date(approval.expiresAt).getTime() <= at.getTime()) return null;
    approval.status = decision === 'approve' ? 'approved' : 'rejected';
    approval.decision = decision;
    approval.decidedBy = decidedBy;
    approval.decidedAt = at.toISOString();
    e.status = 'running';
    if (leaseUntil) e.runLeaseUntil = leaseUntil;
    delete e.runOwnerId;
    delete e.pendingApproval;
    e.updatedAt = now();
    return e;
  }
  async acquireRunLease(
    organizationId: string, id: string, ownerId: string, at: Date, leaseUntil: Date,
  ) {
    const e = this.rows.get(id);
    if (!e || e.organizationId !== organizationId
      || !['queued', 'running'].includes(e.status)) return null;
    const held = e.runOwnerId && e.runOwnerId !== ownerId
      && e.runLeaseUntil && e.runLeaseUntil.getTime() > at.getTime();
    if (held) return null;
    e.runOwnerId = ownerId;
    e.runLeaseUntil = leaseUntil;
    e.updatedAt = now();
    return e;
  }
  private orphaned(e: WorkflowExecutionRecord, at: Date, legacyBefore: Date) {
    if (!['queued', 'running'].includes(e.status)) return false;
    if (e.runLeaseUntil) return e.runLeaseUntil.getTime() <= at.getTime();
    return e.updatedAt.getTime() <= legacyBefore.getTime();
  }
  async listOrphanedExecutions(at: Date, legacyBefore: Date, limit: number) {
    return [...this.rows.values()]
      .filter((e) => this.orphaned(e, at, legacyBefore))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit);
  }
  async failOrphanedExecution(
    organizationId: string, id: string, at: Date, legacyBefore: Date,
  ) {
    const e = this.rows.get(id);
    if (!e || e.organizationId !== organizationId
      || !this.orphaned(e, at, legacyBefore)) return null;
    for (const a of e.approvals ?? []) {
      if (a.status === 'pending') a.status = 'cancelled';
    }
    e.stepRuns = e.stepRuns.map((r) =>
      ['pending', 'running', 'waiting_approval'].includes(r.status)
        ? { ...r, status: 'failed' as const } : r);
    e.status = 'failed';
    e.error = 'Execution was interrupted by a server restart before it '
      + 'could finish; any recorded approval decision was preserved '
      + 'but the run was not resumed again, to avoid duplicate '
      + 'execution. Re-run the workflow.';
    e.finishedAt = at;
    delete e.pendingApproval;
    delete e.agentApproval;
    delete e.agentApprovals;
    delete e.runOwnerId;
    delete e.runLeaseUntil;
    e.updatedAt = now();
    return e;
  }
  async expireApproval(organizationId: string, id: string, approvalId: string, at: Date) {
    const e = this.rows.get(id);
    if (!e || e.organizationId !== organizationId || e.status !== 'waiting_approval') return null;
    const approval = e.approvals?.find((a) => a.id === approvalId);
    if (!approval || approval.status !== 'pending'
      || new Date(approval.expiresAt).getTime() > at.getTime()) return null;
    // Same atomic transition as Mongo: named approval expires, every
    // other pending approval is cancelled, resume bindings dropped.
    for (const a of e.approvals ?? []) {
      if (a.id === approvalId && a.status === 'pending') a.status = 'expired';
      else if (a.status === 'pending') a.status = 'cancelled';
    }
    e.status = 'failed';
    e.error = 'Approval request expired before a decision was made.';
    e.finishedAt = at;
    delete e.pendingApproval;
    delete e.agentApproval;
    delete e.agentApprovals;
    delete e.runOwnerId;
    delete e.runLeaseUntil;
    e.updatedAt = now();
    return e;
  }
  async listWaitingApprovals(limit: number) {
    return [...this.rows.values()]
      .filter((e) => e.status === 'waiting_approval')
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit);
  }
  async requestCancellationForWorkflow(organizationId: string, workflowId: string) {
    const scoped = [...this.rows.values()]
      .filter((e) => e.organizationId === organizationId && e.workflowId === workflowId);
    for (const e of scoped) {
      if (!['completed', 'failed', 'cancelled'].includes(e.status)) {
        e.cancelRequested = true;
        e.updatedAt = now();
      }
    }
    return scoped.map((e) => e.id);
  }
  async deleteByWorkflow(organizationId: string, workflowId: string) {
    const ids = [...this.rows.values()]
      .filter((e) => e.organizationId === organizationId && e.workflowId === workflowId)
      .map((e) => e.id);
    ids.forEach((id) => this.rows.delete(id));
    return ids.length;
  }
  async countActiveForWorkflow(organizationId: string, workflowId: string) {
    return [...this.rows.values()].filter((e) =>
      e.organizationId === organizationId && e.workflowId === workflowId
      && ['queued', 'running', 'waiting_approval'].includes(e.status)).length;
  }
}

/** TEST ONLY checkpoint storage with production semantics (serialized
 *  records keyed by thread), so restart-resume is honestly exercised by
 *  building a new service over the same store. */
export class InMemoryCheckpointStorage implements CheckpointStorage {
  checkpoints = new Map<string, StoredCheckpoint>();
  writes = new Map<string, StoredCheckpointWrite>();
  private key(threadId: string, ns: string, checkpointId: string) {
    return `${threadId}|${ns}|${checkpointId}`;
  }
  async get(threadId: string, checkpointNs: string, checkpointId?: string) {
    if (checkpointId) return this.checkpoints.get(this.key(threadId, checkpointNs, checkpointId)) ?? null;
    const rows = await this.list(threadId, checkpointNs, 1);
    return rows[0] ?? null;
  }
  async put(record: StoredCheckpoint) {
    this.checkpoints.set(this.key(record.threadId, record.checkpointNs, record.checkpointId), { ...record });
  }
  async list(threadId: string, checkpointNs: string, limit: number, beforeCheckpointId?: string) {
    // Checkpoint ids are time-ordered (uuid6): they are the ordering key.
    // createdAt has only millisecond granularity, so checkpoints written
    // in the same millisecond tie — and a stable sort then returns the
    // OLDEST first, making resume reload a pre-interrupt checkpoint and
    // re-interrupt forever instead of completing.
    let rows = [...this.checkpoints.values()]
      .filter((r) => r.threadId === threadId && r.checkpointNs === checkpointNs)
      .sort((a, b) => b.checkpointId.localeCompare(a.checkpointId));
    if (beforeCheckpointId) {
      rows = rows.filter((r) => r.checkpointId < beforeCheckpointId);
    }
    return rows.slice(0, limit);
  }
  async putWrites(writes: StoredCheckpointWrite[]) {
    for (const w of writes) {
      this.writes.set(`${this.key(w.threadId, w.checkpointNs, w.checkpointId)}|${w.taskId}|${w.idx}`, { ...w });
    }
  }
  async getWrites(threadId: string, checkpointNs: string, checkpointId: string) {
    return [...this.writes.values()]
      .filter((w) => w.threadId === threadId && w.checkpointNs === checkpointNs
        && w.checkpointId === checkpointId)
      .sort((a, b) => a.idx - b.idx);
  }
  async deleteThread(threadId: string) {
    for (const [k, v] of this.checkpoints) if (v.threadId === threadId) this.checkpoints.delete(k);
    for (const [k, v] of this.writes) if (v.threadId === threadId) this.writes.delete(k);
  }
}

/* ------------------------------------- Phase 6 in-memory repos (TEST ONLY) */
import type {
  TriggerEventRecordInternal, TriggerEventRepository, TriggerJobRecord,
  TriggerJobRepository, WorkflowTriggerRecord, WorkflowTriggerRepository,
} from '../repositories.js';

function applyPatch<T extends object>(record: T, patch: Partial<T>): T {
  const target = record as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete target[key];
    else target[key] = value;
  }
  return record;
}

export class InMemoryWorkflowTriggers implements WorkflowTriggerRepository {
  rows = new Map<string, WorkflowTriggerRecord>();
  async create(input: Omit<WorkflowTriggerRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const t: WorkflowTriggerRecord = { id: randomUUID(), createdAt: now(), updatedAt: now(), ...input };
    this.rows.set(t.id, t); return t;
  }
  async findById(organizationId: string, id: string) {
    const t = this.rows.get(id);
    return t && t.organizationId === organizationId ? t : null;
  }
  async findByWebhookTokenHash(tokenHash: string) {
    return [...this.rows.values()].find((t) => t.webhookTokenHash === tokenHash) ?? null;
  }
  async list(organizationId: string, page: number, limit: number, workflowId?: string) {
    const scoped = [...this.rows.values()]
      .filter((t) => t.organizationId === organizationId
        && (workflowId === undefined || t.workflowId === workflowId))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return { items: scoped.slice((page - 1) * limit, page * limit), total: scoped.length };
  }
  async update(organizationId: string, id: string, patch: Partial<WorkflowTriggerRecord>) {
    const t = await this.findById(organizationId, id);
    if (!t) return null;
    applyPatch(t, patch); t.updatedAt = now(); return t;
  }
  async delete(organizationId: string, id: string) {
    if (!(await this.findById(organizationId, id))) return false;
    return this.rows.delete(id);
  }
  async deleteByWorkflow(organizationId: string, workflowId: string) {
    const ids = [...this.rows.values()]
      .filter((t) => t.organizationId === organizationId && t.workflowId === workflowId)
      .map((t) => t.id);
    ids.forEach((id) => this.rows.delete(id));
    return ids.length;
  }
  async listDueSchedules(at: Date, limit: number) {
    return [...this.rows.values()]
      .filter((t) => t.type === 'schedule' && t.enabled
        && t.nextRunAt !== undefined && t.nextRunAt.getTime() <= at.getTime())
      .sort((a, b) => a.nextRunAt!.getTime() - b.nextRunAt!.getTime())
      .slice(0, limit);
  }
  async claimScheduleOccurrence(
    organizationId: string, id: string, expectedNextRunAt: Date,
    patch: Partial<WorkflowTriggerRecord>,
  ) {
    const t = await this.findById(organizationId, id);
    // Mirror the atomic conditional update: only the matching caller wins.
    if (!t || !t.enabled || t.type !== 'schedule'
      || t.nextRunAt?.getTime() !== expectedNextRunAt.getTime()) return null;
    applyPatch(t, patch); t.updatedAt = now(); return t;
  }
  async listEventTriggers(organizationId: string, eventType: string) {
    return [...this.rows.values()].filter((t) =>
      t.organizationId === organizationId && t.type === 'event'
      && t.enabled && t.eventType === eventType);
  }
  async replaceWebhookSecretCipher(
    organizationId: string, id: string, expectedCipher: string, newCipher: string,
  ) {
    const t = await this.findById(organizationId, id);
    // Mirror the Mongo CAS: only the caller whose expected cipher is
    // still stored wins; a concurrent rotation is never overwritten.
    if (!t || t.webhookSecretCipher !== expectedCipher) return false;
    t.webhookSecretCipher = newCipher; t.updatedAt = now(); return true;
  }
  async listWebhookSecretCiphers() {
    return [...this.rows.values()]
      .map((t) => t.webhookSecretCipher).filter((c): c is string => Boolean(c));
  }
}

export class InMemoryTriggerJobs implements TriggerJobRepository {
  rows = new Map<string, TriggerJobRecord>();
  async createIdempotent(input: Omit<TriggerJobRecord, 'id' | 'createdAt' | 'updatedAt'>) {
    const existing = [...this.rows.values()].find((j) =>
      j.organizationId === input.organizationId && j.idempotencyKey === input.idempotencyKey);
    if (existing) return { job: existing, created: false };
    const job: TriggerJobRecord = { id: randomUUID(), createdAt: now(), updatedAt: now(), ...input };
    this.rows.set(job.id, job);
    return { job, created: true };
  }
  async findById(organizationId: string, id: string) {
    const j = this.rows.get(id);
    return j && j.organizationId === organizationId ? j : null;
  }
  async listForTrigger(organizationId: string, triggerId: string, page: number, limit: number) {
    const scoped = [...this.rows.values()]
      .filter((j) => j.organizationId === organizationId && j.triggerId === triggerId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return { items: scoped.slice((page - 1) * limit, page * limit), total: scoped.length };
  }
  async update(organizationId: string, id: string, patch: Partial<TriggerJobRecord>) {
    const j = await this.findById(organizationId, id);
    if (!j) return null;
    applyPatch(j, patch); j.updatedAt = now(); return j;
  }
  async cancelIfQueued(organizationId: string, id: string, finishedAt: Date) {
    const j = await this.findById(organizationId, id);
    if (!j || j.status !== 'queued') return null;
    j.status = 'cancelled'; j.finishedAt = finishedAt; j.updatedAt = now();
    return j;
  }
  async claimNextDue(at: Date, leaseUntil: Date) {
    const due = [...this.rows.values()]
      .filter((j) => (j.status === 'queued' && j.runAt.getTime() <= at.getTime())
        || (j.status === 'running' && j.leaseUntil !== undefined
          && j.leaseUntil.getTime() <= at.getTime()))
      .sort((a, b) => a.runAt.getTime() - b.runAt.getTime())[0];
    if (!due) return null;
    due.status = 'running'; due.leaseUntil = leaseUntil;
    due.attempts += 1; due.updatedAt = now();
    return due;
  }
  async deleteByTrigger(organizationId: string, triggerId: string) {
    const ids = [...this.rows.values()]
      .filter((j) => j.organizationId === organizationId && j.triggerId === triggerId)
      .map((j) => j.id);
    ids.forEach((id) => this.rows.delete(id));
    return ids.length;
  }
  async deleteByWorkflow(organizationId: string, workflowId: string) {
    const ids = [...this.rows.values()]
      .filter((j) => j.organizationId === organizationId && j.workflowId === workflowId)
      .map((j) => j.id);
    ids.forEach((id) => this.rows.delete(id));
    return ids.length;
  }
}

export class InMemoryTriggerEvents implements TriggerEventRepository {
  rows = new Map<string, TriggerEventRecordInternal>();
  async findByIdempotencyKey(organizationId: string, idempotencyKey: string) {
    return [...this.rows.values()].find((e) =>
      e.organizationId === organizationId && e.idempotencyKey === idempotencyKey) ?? null;
  }
  async createIdempotent(input: Omit<TriggerEventRecordInternal, 'id' | 'createdAt' | 'updatedAt'>) {
    if (input.idempotencyKey) {
      const existing = [...this.rows.values()].find((e) =>
        e.organizationId === input.organizationId
        && e.idempotencyKey === input.idempotencyKey);
      if (existing) return { event: existing, created: false };
    }
    const event: TriggerEventRecordInternal = {
      id: randomUUID(), createdAt: now(), updatedAt: now(), ...input,
    };
    this.rows.set(event.id, event);
    return { event, created: true };
  }
  async update(
    organizationId: string, id: string, patch: Partial<TriggerEventRecordInternal>,
  ) {
    const e = this.rows.get(id);
    if (!e || e.organizationId !== organizationId) return null;
    applyPatch(e, patch); e.updatedAt = now(); return e;
  }
  async claimFanout(
    organizationId: string, id: string, token: string, at: Date, leaseUntil: Date,
  ) {
    // Synchronous check-and-set mirrors the atomic conditional update.
    const e = this.rows.get(id);
    if (!e || e.organizationId !== organizationId) return null;
    if (e.status !== 'pending' && e.status !== 'failed') return null;
    if (e.fanoutToken !== token && e.fanoutLeaseUntil !== undefined
      && e.fanoutLeaseUntil.getTime() > at.getTime()) return null;
    e.status = 'pending'; e.fanoutToken = token; e.fanoutLeaseUntil = leaseUntil;
    e.updatedAt = now();
    return e;
  }
  async addFanoutProgress(
    organizationId: string, id: string, triggerIds: string[], jobIds: string[],
  ) {
    const e = this.rows.get(id);
    if (!e || e.organizationId !== organizationId) return null;
    for (const t of triggerIds) {
      if (!e.matchedTriggerIds.includes(t)) e.matchedTriggerIds.push(t);
    }
    for (const j of jobIds) {
      if (!e.jobIds.includes(j)) e.jobIds.push(j);
    }
    e.updatedAt = now();
    return e;
  }
  async finishFanout(
    organizationId: string, id: string, token: string,
    status: 'processed' | 'no_matching_triggers' | 'failed', error?: string,
  ) {
    const e = this.rows.get(id);
    if (!e || e.organizationId !== organizationId || e.fanoutToken !== token) return null;
    e.status = status;
    if (error === undefined) delete e.error; else e.error = error;
    delete e.fanoutToken; delete e.fanoutLeaseUntil;
    e.updatedAt = now();
    return e;
  }
  async list(organizationId: string, page: number, limit: number) {
    const scoped = [...this.rows.values()]
      .filter((e) => e.organizationId === organizationId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return { items: scoped.slice((page - 1) * limit, page * limit), total: scoped.length };
  }
}
