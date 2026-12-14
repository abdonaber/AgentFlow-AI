import { Router, type RequestHandler } from 'express';
import {
  createWorkflowSchema, paginationQuerySchema, rerunWorkflowSchema, runWorkflowSchema,
  updateWorkflowSchema, validateWorkflowSchema, workflowApprovalDecisionSchema,
  type CreateWorkflowInput, type PaginationQuery, type RunWorkflowInput,
  type UpdateWorkflowInput, type WorkflowApprovalDecisionInput,
} from '@agentflow/shared';
import type { TokenService } from '../auth/tokens.js';
import { asyncHandler, requireAuth, requireTenant } from '../middleware/auth.js';
import { validateBody, validateQuery } from '../middleware/common.js';
import type { MembershipRepository } from '../repositories.js';
import type { WorkflowService } from '../workflows/service.js';

export interface WorkflowRouteDeps {
  tokens: TokenService;
  memberships: MembershipRepository;
  workflows: WorkflowService;
  createLimiter: RequestHandler;
  runLimiter: RequestHandler;
  sseHeartbeatMs?: number;
}

const tenantOf = (req: { tenant?: { organizationId: string; role: 'owner' | 'admin' | 'member' } }) => req.tenant!;
const userOf = (req: { auth?: { userId: string } }) => req.auth!.userId;

/**
 * Workflow automation (Phase 5). Every route is tenant-scoped; executions
 * are owner-or-admin visible, approvals are decided by owner-or-admin,
 * and run creation is idempotent when the client sends a key.
 */
export function workflowsRouter(deps: WorkflowRouteDeps): Router {
  const router = Router();
  router.use(requireAuth(deps.tokens), requireTenant(deps.memberships));

  router.get('/', validateQuery(paginationQuerySchema), asyncHandler(async (req, res) => {
    const query = req.query as unknown as PaginationQuery;
    res.json({ data: await deps.workflows.list(tenantOf(req).organizationId, query.page, query.limit) });
  }));

  router.post('/', deps.createLimiter, validateBody(createWorkflowSchema),
    asyncHandler(async (req, res) => {
      const workflow = await deps.workflows.create(
        tenantOf(req).organizationId, userOf(req), req.body as CreateWorkflowInput);
      res.status(201).json({ data: workflow });
    }));

  /** Builder validation without saving (structural + tenant references). */
  router.post('/validate', validateBody(validateWorkflowSchema),
    asyncHandler(async (req, res) => {
      const issues = await deps.workflows.validate(
        tenantOf(req).organizationId,
        (req.body as { definition: CreateWorkflowInput['definition'] }).definition);
      res.json({ data: { valid: issues.length === 0, issues } });
    }));

  router.get('/:id', asyncHandler(async (req, res) => {
    res.json({ data: await deps.workflows.get(tenantOf(req).organizationId, req.params.id!) });
  }));

  router.patch('/:id', validateBody(updateWorkflowSchema), asyncHandler(async (req, res) => {
    const t = tenantOf(req);
    res.json({
      data: await deps.workflows.update(
        t.organizationId, req.params.id!, userOf(req), t.role,
        req.body as UpdateWorkflowInput),
    });
  }));

  router.delete('/:id', asyncHandler(async (req, res) => {
    const t = tenantOf(req);
    await deps.workflows.delete(t.organizationId, req.params.id!, userOf(req), t.role);
    res.json({ data: { deleted: true } });
  }));

  router.post('/:id/run', deps.runLimiter, validateBody(runWorkflowSchema),
    asyncHandler(async (req, res) => {
      const t = tenantOf(req);
      const execution = await deps.workflows.startRun(
        t.organizationId, req.params.id!, userOf(req), t.role,
        req.body as RunWorkflowInput);
      res.status(202).json({ data: execution });
    }));

  router.get('/:id/executions', validateQuery(paginationQuerySchema),
    asyncHandler(async (req, res) => {
      const t = tenantOf(req);
      const query = req.query as unknown as PaginationQuery;
      res.json({
        data: await deps.workflows.listExecutions(
          t.organizationId, req.params.id!, userOf(req), t.role, query.page, query.limit),
      });
    }));

  return router;
}

export function workflowExecutionsRouter(deps: WorkflowRouteDeps): Router {
  const router = Router();
  router.use(requireAuth(deps.tokens), requireTenant(deps.memberships));

  router.get('/:id', asyncHandler(async (req, res) => {
    const t = tenantOf(req);
    res.json({
      data: await deps.workflows.getExecution(
        t.organizationId, req.params.id!, userOf(req), t.role),
    });
  }));

  /**
   * Execution monitor over SSE: emits the full execution snapshot whenever
   * it changes (step status/output, approval requests, terminal state),
   * with heartbeat comments. Polls the persisted record, so it also works
   * for executions driven by another process or resumed after restart.
   */
  router.get('/:id/events', asyncHandler(async (req, res) => {
    const t = tenantOf(req);
    // Authorization first: a missing/foreign execution is a JSON 404,
    // never an open stream.
    let execution = await deps.workflows.getExecution(
      t.organizationId, req.params.id!, userOf(req), t.role);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    let closed = false;
    let lastSent = '';
    const send = () => {
      const payload = JSON.stringify(execution);
      if (payload === lastSent || closed) return;
      lastSent = payload;
      res.write(`event: execution\ndata: ${payload}\n\n`);
    };
    send();
    const heartbeat = setInterval(() => {
      if (!closed) res.write(': heartbeat\n\n');
    }, deps.sseHeartbeatMs ?? 15000);
    const poll = setInterval(() => {
      void (async () => {
        try {
          execution = await deps.workflows.getExecution(
            t.organizationId, req.params.id!, userOf(req), t.role);
          send();
          if (['completed', 'failed', 'cancelled'].includes(execution.status)) finish();
        } catch {
          finish();
        }
      })();
    }, 500);
    const finish = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearInterval(poll);
      if (!res.writableEnded) res.end();
    };
    req.on('close', finish);
    if (['completed', 'failed', 'cancelled'].includes(execution.status)) finish();
  }));

  router.post('/:id/cancel', deps.runLimiter, asyncHandler(async (req, res) => {
    const t = tenantOf(req);
    res.json({
      data: await deps.workflows.cancel(t.organizationId, req.params.id!, userOf(req), t.role),
    });
  }));

  router.post('/:id/approval', deps.runLimiter,
    validateBody(workflowApprovalDecisionSchema),
    asyncHandler(async (req, res) => {
      const t = tenantOf(req);
      const body = req.body as WorkflowApprovalDecisionInput;
      const execution = await deps.workflows.decideApproval(
        t.organizationId, req.params.id!, userOf(req), t.role,
        body.approvalId, body.decision);
      res.status(202).json({ data: execution });
    }));

  router.post('/:id/rerun', deps.runLimiter, validateBody(rerunWorkflowSchema),
    asyncHandler(async (req, res) => {
      const t = tenantOf(req);
      const execution = await deps.workflows.rerun(
        t.organizationId, req.params.id!, userOf(req), t.role,
        (req.body as { confirmSensitive: boolean }).confirmSensitive);
      res.status(202).json({ data: execution });
    }));

  return router;
}
