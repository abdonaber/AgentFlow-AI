/**
 * Contracts for later phases (RAG, Memory, Tools registry).
 *
 * These are TypeScript interfaces ONLY — there is intentionally no
 * implementation in Phase 1, and nothing in the app may present them as
 * working features. Implementations land in their own phases with tests.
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
  /** JSON-schema-like description of Args, for model tool-calling (later phase). */
  parameters?: Record<string, unknown>;
  execute(args: Args, context: ToolContext): Promise<unknown>;
}
/** NEXT PHASE: persistent, tenant-scoped tool registry. Not implemented yet. */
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
/** NEXT PHASE: vector store (tenant isolation by organizationId is mandatory).
 *  Not implemented yet. */
export interface VectorStore {
  upsert(chunks: DocumentChunk[]): Promise<void>;
  search(organizationId: string, queryEmbedding: number[], topK: number): Promise<VectorSearchHit[]>;
  deleteByDocument(organizationId: string, documentId: string): Promise<void>;
}
/** NEXT PHASE: retrieval pipeline built on an embedder + VectorStore. */
export interface Retriever {
  retrieve(organizationId: string, query: string, topK?: number): Promise<VectorSearchHit[]>;
}
export interface Embedder {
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
/** NEXT PHASE: long-term agent memory, always scoped by organizationId.
 *  Not implemented yet. */
export interface AgentMemory {
  remember(entry: Omit<MemoryEntry, 'id' | 'createdAt'>): Promise<MemoryEntry>;
  recall(organizationId: string, agentId: string, query: string, limit?: number): Promise<MemoryEntry[]>;
  forget(organizationId: string, entryId: string): Promise<void>;
}
