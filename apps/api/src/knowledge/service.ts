import {
  chunkText, cosineSimilarity, keywordScore, ProviderError,
  type Embedder,
} from '@agentflow/ai';
import {
  API_ERROR_CODES, hasRoleAtLeast, paginate,
  type CreateKnowledgeBaseInput, type KnowledgeBase, type KnowledgeDocument,
  type MemoryEntry, type MessageSource, type Paginated, type Role,
  type UpdateKnowledgeBaseInput,
} from '@agentflow/shared';
import { ApiError } from '../errors.js';
import type {
  ChunkSearchHit, DocumentChunkRepository, KnowledgeBaseRecord, KnowledgeBaseRepository,
  KnowledgeDocumentRecord, KnowledgeDocumentRepository, MemoryRecord, MemoryRepository,
} from '../repositories.js';
import { detectFileKind, extractDocumentText, MIME_BY_KIND, sanitizeFilename } from './extract.js';

/* ------------------------------------------------------------------ bounds */
/** Long-term memories kept per (agent, user); oldest are not auto-deleted —
 *  creation beyond the cap is refused so nothing vanishes silently. */
export const MAX_MEMORIES_PER_AGENT_USER = 500;
export const MAX_MEMORY_CONTENT_CHARS = 1000;
/** Context budgets (chars) for injected memory / knowledge excerpts. */
export const MAX_MEMORY_CONTEXT_CHARS = 4000;
export const MAX_KNOWLEDGE_CONTEXT_CHARS = 8000;
export const MEMORY_RECALL_LIMIT = 5;
export const KNOWLEDGE_TOP_K = 5;
/** Minimum cosine score for a chunk/memory to count as relevant. */
export const RELEVANCE_THRESHOLD = 0.35;
/** Bound on chunks scanned by the in-app cosine fallback. */
export const FALLBACK_SCAN_LIMIT = 5000;
const EMBED_BATCH = 32;

/* ------------------------------------------------------- secret protection */
/** Patterns that must never be stored as memory (manual or extracted). */
const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/, // OpenAI-style keys
  /\bAIza[A-Za-z0-9_-]{20,}\b/, // Google API keys
  /\bghp_[A-Za-z0-9]{20,}\b/, // GitHub tokens
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, // Slack tokens
  /\bAKIA[A-Z0-9]{16}\b/, // AWS access key ids
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(password|passwd|pwd|api[_-]?key|secret|token)\s*[:=]\s*\S+/i,
  /\b(كلمة المرور|كلمة السر|المفتاح السري)\s*[:=]/,
];
export function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((re) => re.test(text));
}
function assertNoSecret(content: string): void {
  if (containsSecret(content)) {
    throw ApiError.validation(
      'This looks like a secret or credential. Secrets are never stored in memory.');
  }
}

/**
 * Deterministic memory extraction from a user message (documented, no LLM
 * call, no invented facts): explicit "remember …" requests and simple
 * self-statements (name / preference / location / role), English + Arabic.
 * Returns candidate contents; secret-looking candidates are dropped.
 */
export function extractMemoryCandidates(message: string): string[] {
  const text = message.replace(/\s+/g, ' ').trim();
  const candidates: string[] = [];
  const patterns: RegExp[] = [
    /\bremember(?: that)?\s+(.{3,300}?)(?:[.!؟]|$)/i,
    /\bmy name is\s+([^\s,.!?]{1,60}(?:\s[^\s,.!?]{1,60})?)/i,
    /\bi (?:prefer|like|love|hate|use|work with)\s+(.{2,120}?)(?:[.!؟]|$)/i,
    /\bi (?:live|work) in\s+(.{2,80}?)(?:[.!؟]|$)/i,
    /\bi am an?\s+(.{2,80}?)(?:[.!؟]|$)/i,
    /تذكّر(?: أن)?\s+(.{3,300}?)(?:[.!؟]|$)/,
    /اسمي\s+(\S+(?:\s\S+)?)/,
    /أنا (?:أفضّل|أحب|أستخدم|أعمل في|أسكن في)\s+(.{2,120}?)(?:[.!؟]|$)/,
  ];
  for (const re of patterns) {
    const match = text.match(re);
    if (!match?.[1]) continue;
    const fact = match[0].trim().slice(0, MAX_MEMORY_CONTENT_CHARS);
    if (fact.length >= 3 && !containsSecret(fact)) candidates.push(fact);
  }
  return [...new Set(candidates)];
}

/* ---------------------------------------------------------------- summaries */
export const toMemorySummary = (m: MemoryRecord): MemoryEntry => ({
  id: m.id, organizationId: m.organizationId, agentId: m.agentId, userId: m.userId,
  content: m.content, source: m.source,
  createdAt: m.createdAt.toISOString(), updatedAt: m.updatedAt.toISOString(),
});
export const toKnowledgeBaseSummary = (k: KnowledgeBaseRecord, documentCount: number): KnowledgeBase => ({
  id: k.id, organizationId: k.organizationId, ownerId: k.ownerId, name: k.name,
  description: k.description, documentCount,
  createdAt: k.createdAt.toISOString(), updatedAt: k.updatedAt.toISOString(),
});
export const toDocumentSummary = (d: KnowledgeDocumentRecord): KnowledgeDocument => ({
  id: d.id, organizationId: d.organizationId, knowledgeBaseId: d.knowledgeBaseId,
  ownerId: d.ownerId, filename: d.filename, mimeType: d.mimeType, sizeBytes: d.sizeBytes,
  status: d.status, ...(d.error ? { error: d.error } : {}), chunkCount: d.chunkCount,
  createdAt: d.createdAt.toISOString(), updatedAt: d.updatedAt.toISOString(),
});

/* ------------------------------------------------------------- embed helper */
async function embedBatches(embedder: Embedder, texts: string[]): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const result = await embedder.embed(texts.slice(i, i + EMBED_BATCH));
    vectors.push(...result.embeddings);
  }
  return vectors;
}

export interface RetrievalOutcome<T> {
  items: T[];
  /** Honest, user-visible notes (fallback used, provider failure, …). */
  warnings: string[];
}

/* ------------------------------------------------------------ memory service */
export class MemoryService {
  constructor(
    private readonly memories: MemoryRepository,
    private readonly embedder: Embedder | null,
  ) {}

  async list(organizationId: string, agentId: string, userId: string): Promise<MemoryEntry[]> {
    const rows = await this.memories.listForAgentUser(
      organizationId, agentId, userId, MAX_MEMORIES_PER_AGENT_USER);
    return rows.map(toMemorySummary);
  }

  async create(
    organizationId: string, agentId: string, userId: string,
    content: string, source: 'manual' | 'extracted' = 'manual',
  ): Promise<MemoryEntry> {
    const cleaned = content.trim().slice(0, MAX_MEMORY_CONTENT_CHARS);
    if (!cleaned) throw ApiError.validation('Memory content is required');
    assertNoSecret(cleaned);
    const count = await this.memories.countForAgentUser(organizationId, agentId, userId);
    if (count >= MAX_MEMORIES_PER_AGENT_USER) {
      throw new ApiError(409, API_ERROR_CODES.CONFLICT,
        `Memory limit reached (${MAX_MEMORIES_PER_AGENT_USER} per agent). Delete some memories first.`);
    }
    let embedding: number[] | undefined;
    let embeddingModel: string | undefined;
    if (this.embedder) {
      // A failed embedding must not lose the memory; recall falls back to
      // keyword scoring for entries without vectors (documented).
      try {
        const [vector] = await embedBatches(this.embedder, [cleaned]);
        embedding = vector;
        embeddingModel = this.embedder.model;
      } catch { /* stored without vector; keyword recall still applies */ }
    }
    const record = await this.memories.create({
      organizationId, agentId, userId, content: cleaned, source, embedding, embeddingModel,
    });
    return toMemorySummary(record);
  }

  async delete(organizationId: string, id: string, userId: string): Promise<void> {
    const deleted = await this.memories.delete(organizationId, id, userId);
    if (!deleted) throw ApiError.notFound('Memory not found');
  }

  /**
   * Recall memories relevant to `query` for exactly this org+agent+user.
   * Semantic (embedding cosine) when an embedder is configured and entries
   * have vectors from the same model; keyword-overlap otherwise. The method
   * used is reported via warnings when it is not semantic.
   */
  async recall(
    organizationId: string, agentId: string, userId: string, query: string,
    limit: number = MEMORY_RECALL_LIMIT,
  ): Promise<RetrievalOutcome<MemoryRecord>> {
    const rows = await this.memories.listForAgentUser(
      organizationId, agentId, userId, MAX_MEMORIES_PER_AGENT_USER);
    if (rows.length === 0) return { items: [], warnings: [] };
    const warnings: string[] = [];
    let scored: Array<{ record: MemoryRecord; score: number }> | null = null;

    if (this.embedder && rows.some((r) => r.embedding && r.embeddingModel === this.embedder!.model)) {
      try {
        const [queryVector] = await embedBatches(this.embedder, [query]);
        scored = rows.map((record) => ({
          record,
          score: record.embedding && record.embeddingModel === this.embedder!.model
            ? cosineSimilarity(queryVector!, record.embedding)
            : keywordScore(query, record.content) * 0.9,
        }));
      } catch (err) {
        warnings.push(err instanceof ProviderError
          ? 'Memory recall fell back to keyword matching: the embedding provider failed.'
          : 'Memory recall fell back to keyword matching.');
      }
    } else if (!this.embedder) {
      warnings.push('Memory recall used keyword matching: no embedding provider is configured.');
    }
    if (!scored) {
      scored = rows.map((record) => ({ record, score: keywordScore(query, record.content) }));
    }
    const items = scored
      .filter((s) => s.score >= (this.embedder ? RELEVANCE_THRESHOLD : 0.2))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((s) => s.record);
    return { items, warnings };
  }

  /** Extract + store candidate facts from a user message (deduped). */
  async extractAndStore(
    organizationId: string, agentId: string, userId: string, message: string,
  ): Promise<number> {
    const candidates = extractMemoryCandidates(message);
    if (candidates.length === 0) return 0;
    const existing = await this.memories.listForAgentUser(
      organizationId, agentId, userId, MAX_MEMORIES_PER_AGENT_USER);
    const known = new Set(existing.map((m) => m.content.toLowerCase()));
    let stored = 0;
    for (const candidate of candidates) {
      if (known.has(candidate.toLowerCase())) continue;
      try {
        await this.create(organizationId, agentId, userId, candidate, 'extracted');
        stored += 1;
      } catch { /* cap/secret refusal: extraction never breaks a run */ }
    }
    return stored;
  }
}

/* --------------------------------------------------------- knowledge service */
export interface KnowledgeServiceOptions {
  maxUploadBytes: number;
  maxDocumentsPerKb: number;
  vectorSearchIndex?: string;
}

export class KnowledgeService {
  constructor(
    private readonly knowledgeBases: KnowledgeBaseRepository,
    private readonly documents: KnowledgeDocumentRepository,
    private readonly chunks: DocumentChunkRepository,
    private readonly embedder: Embedder | null,
    private readonly options: KnowledgeServiceOptions,
  ) {}

  get embeddingsConfigured(): boolean { return this.embedder !== null; }

  private assertCanModify(ownerId: string, userId: string, role: Role, what: string): void {
    if (ownerId !== userId && !hasRoleAtLeast(role, 'admin')) {
      throw ApiError.forbidden(`Only the ${what} owner or an organization admin can modify it`);
    }
  }

  async getKnowledgeBaseRecord(organizationId: string, id: string): Promise<KnowledgeBaseRecord> {
    const record = await this.knowledgeBases.findById(organizationId, id);
    if (!record) throw ApiError.notFound('Knowledge base not found');
    return record;
  }

  async createKnowledgeBase(
    organizationId: string, ownerId: string, input: CreateKnowledgeBaseInput,
  ): Promise<KnowledgeBase> {
    const record = await this.knowledgeBases.create({ organizationId, ownerId, ...input });
    return toKnowledgeBaseSummary(record, 0);
  }

  async listKnowledgeBases(
    organizationId: string, page: number, limit: number,
  ): Promise<Paginated<KnowledgeBase>> {
    const { items, total } = await this.knowledgeBases.list(organizationId, page, limit);
    const counts = await this.documents.countsByKnowledgeBase(
      organizationId, items.map((k) => k.id));
    return paginate(
      items.map((k) => toKnowledgeBaseSummary(k, counts.get(k.id) ?? 0)), page, limit, total);
  }

  async getKnowledgeBase(organizationId: string, id: string): Promise<KnowledgeBase> {
    const record = await this.getKnowledgeBaseRecord(organizationId, id);
    const count = await this.documents.countForKnowledgeBase(organizationId, id);
    return toKnowledgeBaseSummary(record, count);
  }

  async updateKnowledgeBase(
    organizationId: string, id: string, userId: string, role: Role,
    input: UpdateKnowledgeBaseInput,
  ): Promise<KnowledgeBase> {
    const existing = await this.getKnowledgeBaseRecord(organizationId, id);
    this.assertCanModify(existing.ownerId, userId, role, 'knowledge base');
    const updated = await this.knowledgeBases.update(organizationId, id, input);
    if (!updated) throw ApiError.notFound('Knowledge base not found');
    const count = await this.documents.countForKnowledgeBase(organizationId, id);
    return toKnowledgeBaseSummary(updated, count);
  }

  /** Deletes the knowledge base with all its documents and chunks. */
  async deleteKnowledgeBase(
    organizationId: string, id: string, userId: string, role: Role,
  ): Promise<void> {
    const existing = await this.getKnowledgeBaseRecord(organizationId, id);
    this.assertCanModify(existing.ownerId, userId, role, 'knowledge base');
    // Documents first, then chunks: a detached ingestion worker checks
    // document existence around its chunk insert, so deleting documents
    // first means any chunk inserted after this point is cleaned up by
    // the worker itself instead of being orphaned (see processExtractedText).
    await this.documents.deleteByKnowledgeBase(organizationId, id);
    await this.chunks.deleteByKnowledgeBase(organizationId, id);
    await this.knowledgeBases.delete(organizationId, id);
  }

  /** Validate that every id is a knowledge base of this organization. */
  async assertKnowledgeBasesExist(organizationId: string, ids: string[]): Promise<void> {
    for (const id of ids) {
      const record = await this.knowledgeBases.findById(organizationId, id);
      if (!record) {
        throw ApiError.validation(
          'knowledgeBaseIds must reference knowledge bases in this organization');
      }
    }
  }

  async listDocuments(
    organizationId: string, knowledgeBaseId: string, page: number, limit: number,
  ): Promise<Paginated<KnowledgeDocument>> {
    await this.getKnowledgeBaseRecord(organizationId, knowledgeBaseId);
    const { items, total } = await this.documents.listForKnowledgeBase(
      organizationId, knowledgeBaseId, page, limit);
    return paginate(items.map(toDocumentSummary), page, limit, total);
  }

  /**
   * Accept an upload: validate size/type/content, persist as `pending`,
   * then process asynchronously (extract -> chunk -> embed -> store).
   * The returned document's status is the honest current state; poll the
   * list endpoint for completion. Processing failures land in `failed`
   * with a safe error message — never a fake `completed`.
   */
  async uploadDocument(
    organizationId: string, knowledgeBaseId: string, ownerId: string, role: Role,
    filename: string, body: Buffer,
  ): Promise<KnowledgeDocument> {
    const knowledgeBase = await this.getKnowledgeBaseRecord(organizationId, knowledgeBaseId);
    // Uploading modifies the knowledge base: same owner-or-admin rule as
    // update/delete/reprocess. A plain member who merely knows the id of
    // another member's knowledge base must not add documents to it.
    this.assertCanModify(knowledgeBase.ownerId, ownerId, role, 'knowledge base');
    if (body.byteLength === 0) throw ApiError.validation('Uploaded file is empty');
    if (body.byteLength > this.options.maxUploadBytes) {
      throw new ApiError(413, API_ERROR_CODES.FILE_TOO_LARGE,
        `File exceeds the ${Math.floor(this.options.maxUploadBytes / (1024 * 1024))} MB upload limit.`);
    }
    const safeName = sanitizeFilename(filename);
    const kind = detectFileKind(safeName, body);
    const count = await this.documents.countForKnowledgeBase(organizationId, knowledgeBaseId);
    if (count >= this.options.maxDocumentsPerKb) {
      throw new ApiError(409, API_ERROR_CODES.CONFLICT,
        `Document limit reached for this knowledge base (${this.options.maxDocumentsPerKb}).`);
    }
    if (!this.embedder) {
      throw new ApiError(503, API_ERROR_CODES.EMBEDDING_NOT_CONFIGURED,
        'No embedding provider is configured on this server. Set GOOGLE_API_KEY or OPENAI_API_KEY to enable knowledge ingestion.');
    }
    const record = await this.documents.create({
      organizationId, knowledgeBaseId, ownerId, filename: safeName,
      mimeType: MIME_BY_KIND[kind], sizeBytes: body.byteLength,
      status: 'pending', chunkCount: 0,
    });
    const snapshot = toDocumentSummary({ ...record });
    void this.processDocument(organizationId, record.id, kind, body).catch(() => undefined);
    return snapshot;
  }

  /** Re-run ingestion from the stored extracted text (retry after failure). */
  async reprocessDocument(
    organizationId: string, knowledgeBaseId: string, documentId: string,
    userId: string, role: Role,
  ): Promise<KnowledgeDocument> {
    await this.getKnowledgeBaseRecord(organizationId, knowledgeBaseId);
    const document = await this.documents.findById(organizationId, knowledgeBaseId, documentId);
    if (!document) throw ApiError.notFound('Document not found');
    this.assertCanModify(document.ownerId, userId, role, 'document');
    if (!this.embedder) {
      throw new ApiError(503, API_ERROR_CODES.EMBEDDING_NOT_CONFIGURED,
        'No embedding provider is configured on this server.');
    }
    if (!document.extractedText) {
      throw new ApiError(409, API_ERROR_CODES.CONFLICT,
        'This document has no stored extracted text to reprocess; upload it again.');
    }
    const updated = await this.documents.update(organizationId, documentId, {
      status: 'pending', error: undefined,
    });
    const snapshot = toDocumentSummary({ ...(updated ?? document) });
    void this.processExtractedText(organizationId, document, document.extractedText)
      .catch(() => undefined);
    return snapshot;
  }

  async deleteDocument(
    organizationId: string, knowledgeBaseId: string, documentId: string,
    userId: string, role: Role,
  ): Promise<void> {
    await this.getKnowledgeBaseRecord(organizationId, knowledgeBaseId);
    const document = await this.documents.findById(organizationId, knowledgeBaseId, documentId);
    if (!document) throw ApiError.notFound('Document not found');
    this.assertCanModify(document.ownerId, userId, role, 'document');
    // Document first, then chunks (same reasoning as deleteKnowledgeBase):
    // an in-flight ingestion worker must observe the document as gone and
    // remove any chunks it inserts, rather than orphaning them.
    await this.documents.delete(organizationId, knowledgeBaseId, documentId);
    await this.chunks.deleteByDocument(organizationId, documentId);
  }

  private async documentExists(
    organizationId: string, knowledgeBaseId: string, documentId: string,
  ): Promise<boolean> {
    return (await this.documents.findById(organizationId, knowledgeBaseId, documentId)) !== null;
  }

  private async processDocument(
    organizationId: string, documentId: string,
    kind: 'pdf' | 'txt' | 'docx', body: Buffer,
  ): Promise<void> {
    const document = await this.documents.update(organizationId, documentId, { status: 'processing' });
    if (!document) return;
    try {
      const text = await extractDocumentText(kind, body);
      const updated = await this.documents.update(organizationId, documentId, { extractedText: text });
      if (!updated) {
        // Deleted while extracting: insert nothing, leave no chunks behind.
        await this.chunks.deleteByDocument(organizationId, documentId);
        return;
      }
      await this.processExtractedText(organizationId, document, text);
    } catch (err) {
      await this.failDocument(organizationId, documentId, err);
    }
  }

  private async processExtractedText(
    organizationId: string, document: KnowledgeDocumentRecord, text: string,
  ): Promise<void> {
    const started = await this.documents.update(
      organizationId, document.id, { status: 'processing' });
    if (!started) {
      await this.chunks.deleteByDocument(organizationId, document.id);
      return;
    }
    try {
      if (!this.embedder) throw new Error('No embedding provider configured');
      const pieces = chunkText(text);
      if (pieces.length === 0) throw new Error('No extractable text found in the file');
      const vectors = await embedBatches(this.embedder, pieces);
      // The document may have been deleted while embedding (the slow,
      // detached step). Never insert chunks for a document that is gone,
      // and remove any that raced in, instead of orphaning searchable
      // chunks with no owning document. Delete paths remove the document
      // before its chunks, which is what makes these checks decisive.
      if (!(await this.documentExists(organizationId, document.knowledgeBaseId, document.id))) {
        await this.chunks.deleteByDocument(organizationId, document.id);
        return;
      }
      await this.chunks.replaceForDocument(organizationId, document.id, pieces.map((content, i) => ({
        organizationId, knowledgeBaseId: document.knowledgeBaseId, documentId: document.id,
        filename: document.filename, chunkIndex: i, content,
        embedding: vectors[i]!, embeddingModel: this.embedder!.model,
      })));
      if (!(await this.documentExists(organizationId, document.knowledgeBaseId, document.id))) {
        await this.chunks.deleteByDocument(organizationId, document.id);
        return;
      }
      const completed = await this.documents.update(organizationId, document.id, {
        status: 'completed', error: undefined, chunkCount: pieces.length,
      });
      if (!completed) {
        // Deleted between the existence check and the completion update.
        await this.chunks.deleteByDocument(organizationId, document.id);
        return;
      }
    } catch (err) {
      if (!(await this.documentExists(organizationId, document.knowledgeBaseId, document.id))) {
        await this.chunks.deleteByDocument(organizationId, document.id);
        return;
      }
      await this.failDocument(organizationId, document.id, err);
    }
  }

  private async failDocument(organizationId: string, documentId: string, err: unknown): Promise<void> {
    const message = err instanceof ProviderError
      ? `Embedding provider failed (${err.code}). Reprocess the document to retry.`
      : err instanceof Error ? err.message.slice(0, 500) : 'Document processing failed';
    await this.documents.update(organizationId, documentId, {
      status: 'failed', error: message, chunkCount: 0,
    }).catch(() => undefined);
  }

  /**
   * Semantic search over the agent's knowledge bases, strictly org-scoped.
   * Atlas $vectorSearch when VECTOR_SEARCH_INDEX is configured; on any Atlas
   * failure (or without it) the documented in-app cosine fallback scans the
   * tenant's chunks. The path taken is always reported in warnings — the
   * fallback is never presented as Atlas.
   */
  async search(
    organizationId: string, knowledgeBaseIds: string[], query: string,
    topK: number = KNOWLEDGE_TOP_K,
  ): Promise<RetrievalOutcome<ChunkSearchHit>> {
    if (knowledgeBaseIds.length === 0) return { items: [], warnings: [] };
    if (!this.embedder) {
      return {
        items: [],
        warnings: ['Knowledge search unavailable: no embedding provider is configured.'],
      };
    }
    let queryVector: number[];
    try {
      [queryVector] = await embedBatches(this.embedder, [query]);
    } catch (err) {
      return {
        items: [],
        warnings: [err instanceof ProviderError
          ? 'Knowledge search failed: the embedding provider rejected the query.'
          : 'Knowledge search failed.'],
      };
    }
    const warnings: string[] = [];
    if (this.options.vectorSearchIndex) {
      try {
        const hits = await this.chunks.searchAtlas(
          organizationId, knowledgeBaseIds, queryVector!, topK, this.options.vectorSearchIndex);
        return {
          items: hits.filter((h) => h.score >= RELEVANCE_THRESHOLD),
          warnings,
        };
      } catch {
        warnings.push('Atlas Vector Search failed; used the in-app cosine fallback instead.');
      }
    }
    const scoped = await this.chunks.listForSearch(
      organizationId, knowledgeBaseIds, FALLBACK_SCAN_LIMIT);
    const items = scoped
      .filter((c) => c.embeddingModel === this.embedder!.model)
      .map((chunk) => ({ chunk, score: cosineSimilarity(queryVector!, chunk.embedding) }))
      .filter((h) => h.score >= RELEVANCE_THRESHOLD)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
    return { items, warnings };
  }
}

export function hitsToSources(hits: ChunkSearchHit[]): MessageSource[] {
  return hits.map(({ chunk, score }) => ({
    documentId: chunk.documentId,
    knowledgeBaseId: chunk.knowledgeBaseId,
    filename: chunk.filename,
    chunkIndex: chunk.chunkIndex,
    score: Math.round(score * 1000) / 1000,
    snippet: chunk.content.slice(0, 300),
  }));
}
