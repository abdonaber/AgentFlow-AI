/**
 * Contracts for RAG, Memory and the Tools registry.
 *
 * Phase 3 implements Memory + RAG in apps/api (MongoDB persistence, Atlas
 * $vectorSearch when configured, documented in-app cosine fallback) on top
 * of these shapes. Phase 4 implements tool calling: this package advertises
 * tools to the model (ToolSpec via ChatOptions.tools, bindTools in
 * providers.ts) and surfaces requested calls; the registry, persistence and
 * execution live in apps/api on top of the ToolDefinition contract below.
 */
import type { EmbeddingResult } from './types.js';

/* ------------------------------------------------------------------- Tools */
export interface ToolContext {
  organizationId: string;
  userId: string;
  agentId?: string;
  signal?: AbortSignal;
}
/** A tool an agent may call. `execute` must be a real implementation supplied
 *  by the registering code; the graph never invents tool results. */
export interface ToolDefinition<Args = Record<string, unknown>> {
  name: string;
  description: string;
  /** JSON Schema of Args; advertised to the model as a ToolSpec (types.ts). */
  parameters?: Record<string, unknown>;
  execute(args: Args, context: ToolContext): Promise<unknown>;
}
/** Persistent, tenant-scoped tool registry — implemented in apps/api
 *  (Phase 4); this package only defines the contract. */
export interface ToolRegistry {
  register(tool: ToolDefinition): void;
  get(name: string): ToolDefinition | undefined;
  list(): ToolDefinition[];
}

/* --------------------------------------------------------------------- RAG */
export interface DocumentChunk {
  id: string;
  organizationId: string;
  documentId: string;
  content: string;
  embedding?: number[];
  metadata?: Record<string, unknown>;
}
export interface VectorSearchHit { chunk: DocumentChunk; score: number }
/** Vector store contract (tenant isolation by organizationId is mandatory);
 *  implemented by the API's chunk repositories in Phase 3. */
export interface VectorStore {
  upsert(chunks: DocumentChunk[]): Promise<void>;
  search(organizationId: string, queryEmbedding: number[], topK: number): Promise<VectorSearchHit[]>;
  deleteByDocument(organizationId: string, documentId: string): Promise<void>;
}
/** Retrieval pipeline built on an embedder + VectorStore (Phase 3, apps/api). */
export interface Retriever {
  retrieve(organizationId: string, query: string, topK?: number): Promise<VectorSearchHit[]>;
}
/** Minimal embedder shape; see providers.ts createEmbedder for the real one. */
export interface EmbedderLike {
  embed(texts: string[]): Promise<EmbeddingResult>;
}

/* ------------------------------------------------------------------ Memory */
export interface MemoryEntry {
  id: string;
  organizationId: string;
  agentId: string;
  userId?: string;
  content: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
}
/** Long-term agent memory, always scoped by organizationId (Phase 3, apps/api). */
export interface AgentMemory {
  remember(entry: Omit<MemoryEntry, 'id' | 'createdAt'>): Promise<MemoryEntry>;
  recall(organizationId: string, agentId: string, query: string, limit?: number): Promise<MemoryEntry[]>;
  forget(organizationId: string, entryId: string): Promise<void>;
}
