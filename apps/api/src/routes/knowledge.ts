import express, { Router, type RequestHandler } from 'express';
import {
  createKnowledgeBaseSchema, createMemorySchema, paginationQuerySchema,
  updateKnowledgeBaseSchema,
  type CreateKnowledgeBaseInput, type CreateMemoryInput, type PaginationQuery,
  type UpdateKnowledgeBaseInput,
} from '@agentflow/shared';
import { ApiError } from '../errors.js';
import type { KnowledgeService, MemoryService } from '../knowledge/service.js';
import { asyncHandler, requireAuth, requireTenant } from '../middleware/auth.js';
import { validateBody, validateQuery } from '../middleware/common.js';
import type { AgentRepository, MembershipRepository } from '../repositories.js';
import type { TokenService } from '../auth/tokens.js';

export interface KnowledgeRouteDeps {
  tokens: TokenService;
  memberships: MembershipRepository;
  agents: AgentRepository;
  memory: MemoryService;
  knowledge: KnowledgeService;
  createLimiter: RequestHandler;
  uploadLimiter: RequestHandler;
  maxUploadBytes: number;
}

const tenantOf = (req: { tenant?: { organizationId: string; role: 'owner' | 'admin' | 'member' } }) => req.tenant!;
const userOf = (req: { auth?: { userId: string } }) => req.auth!.userId;

/** Knowledge bases + documents. Any org member may view/use a knowledge
 *  base; only its owner or an org admin may modify/delete it or its
 *  documents. Other organizations' resources read as 404. */
export function knowledgeBasesRouter(deps: KnowledgeRouteDeps): Router {
  const router = Router();
  router.use(requireAuth(deps.tokens), requireTenant(deps.memberships));

  router.get('/', validateQuery(paginationQuerySchema), asyncHandler(async (req, res) => {
    const { page, limit } = req.query as unknown as PaginationQuery;
    res.json({ data: await deps.knowledge.listKnowledgeBases(tenantOf(req).organizationId, page, limit) });
  }));

  router.post('/', deps.createLimiter, validateBody(createKnowledgeBaseSchema),
    asyncHandler(async (req, res) => {
      const kb = await deps.knowledge.createKnowledgeBase(
        tenantOf(req).organizationId, userOf(req), req.body as CreateKnowledgeBaseInput);
      res.status(201).json({ data: kb });
    }));

  router.get('/:id', asyncHandler(async (req, res) => {
    res.json({ data: await deps.knowledge.getKnowledgeBase(tenantOf(req).organizationId, req.params.id!) });
  }));

  router.patch('/:id', validateBody(updateKnowledgeBaseSchema), asyncHandler(async (req, res) => {
    const t = tenantOf(req);
    const kb = await deps.knowledge.updateKnowledgeBase(
      t.organizationId, req.params.id!, userOf(req), t.role, req.body as UpdateKnowledgeBaseInput);
    res.json({ data: kb });
  }));

  router.delete('/:id', asyncHandler(async (req, res) => {
    const t = tenantOf(req);
    await deps.knowledge.deleteKnowledgeBase(t.organizationId, req.params.id!, userOf(req), t.role);
    res.json({ data: { deleted: true } });
  }));

  router.get('/:id/documents', validateQuery(paginationQuerySchema), asyncHandler(async (req, res) => {
    const { page, limit } = req.query as unknown as PaginationQuery;
    res.json({
      data: await deps.knowledge.listDocuments(tenantOf(req).organizationId, req.params.id!, page, limit),
    });
  }));

  // Raw-body upload: file bytes as the body, name in X-File-Name. Avoids a
  // multipart dependency; size is capped by the raw parser + service check.
  router.post('/:id/documents', deps.uploadLimiter,
    express.raw({ type: () => true, limit: deps.maxUploadBytes }),
    asyncHandler(async (req, res) => {
      const filename = req.header('x-file-name');
      if (!filename) throw ApiError.validation('X-File-Name header is required');
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const t = tenantOf(req);
      const document = await deps.knowledge.uploadDocument(
        t.organizationId, req.params.id!, userOf(req), t.role,
        decodeURIComponent(filename), body);
      res.status(202).json({ data: document });
    }));

  router.post('/:id/documents/:documentId/reprocess', deps.uploadLimiter,
    asyncHandler(async (req, res) => {
      const t = tenantOf(req);
      const document = await deps.knowledge.reprocessDocument(
        t.organizationId, req.params.id!, req.params.documentId!, userOf(req), t.role);
      res.status(202).json({ data: document });
    }));

  router.delete('/:id/documents/:documentId', asyncHandler(async (req, res) => {
    const t = tenantOf(req);
    await deps.knowledge.deleteDocument(
      t.organizationId, req.params.id!, req.params.documentId!, userOf(req), t.role);
    res.json({ data: { deleted: true } });
  }));

  return router;
}

/** Long-term memory for one agent, private to the calling user. Mounted
 *  under /agents/:agentId/memories. */
export function memoriesRouter(deps: KnowledgeRouteDeps): Router {
  const router = Router({ mergeParams: true });
  router.use(requireAuth(deps.tokens), requireTenant(deps.memberships));

  const assertAgent = async (organizationId: string, agentId: string) => {
    const agent = await deps.agents.findById(organizationId, agentId);
    if (!agent) throw ApiError.notFound('Agent not found');
  };

  router.get('/', asyncHandler(async (req, res) => {
    const organizationId = tenantOf(req).organizationId;
    await assertAgent(organizationId, req.params.agentId!);
    res.json({ data: { items: await deps.memory.list(organizationId, req.params.agentId!, userOf(req)) } });
  }));

  router.post('/', deps.createLimiter, validateBody(createMemorySchema), asyncHandler(async (req, res) => {
    const organizationId = tenantOf(req).organizationId;
    await assertAgent(organizationId, req.params.agentId!);
    const memory = await deps.memory.create(
      organizationId, req.params.agentId!, userOf(req), (req.body as CreateMemoryInput).content);
    res.status(201).json({ data: memory });
  }));

  router.delete('/:memoryId', asyncHandler(async (req, res) => {
    await deps.memory.delete(tenantOf(req).organizationId, req.params.memoryId!, userOf(req));
    res.json({ data: { deleted: true } });
  }));

  return router;
}
