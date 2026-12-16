import { Router, type RequestHandler } from 'express';
import {
  createTriggerSchema, emitEventSchema, fireTriggerSchema, paginationQuerySchema,
  updateTriggerSchema,
  type CreateTriggerInput, type EmitEventInput, type FireTriggerInput,
  type PaginationQuery, type UpdateTriggerInput,
} from '@agentflow/shared';
import { z } from 'zod';
import type { TokenService } from '../auth/tokens.js';
import { ApiError } from '../errors.js';
import { asyncHandler, requireAuth, requireTenant } from '../middleware/auth.js';
import { validateBody, validateQuery } from '../middleware/common.js';
import type { MembershipRepository } from '../repositories.js';
import type { TriggerService } from '../triggers/service.js';

export interface TriggerRouteDeps {
  tokens: TokenService;
  memberships: MembershipRepository;
  triggers: TriggerService;
  createLimiter: RequestHandler;
  runLimiter: RequestHandler;
  webhookLimiter: RequestHandler;
}

const tenantOf = (req: { tenant?: { organizationId: string; role: 'owner' | 'admin' | 'member' } }) => req.tenant!;
const userOf = (req: { auth?: { userId: string } }) => req.auth!.userId;

const listTriggersQuerySchema = paginationQuerySchema.extend({
  workflowId: z.string().trim().min(1).max(64).optional(),
});

/**
 * Triggers & scheduling (Phase 6). Management routes are tenant-scoped
 * with owner-or-admin modification, exactly like workflows. The webhook
 * receiver is unauthenticated by design: the unguessable token locates
 * the trigger and the HMAC signature authenticates the sender.
 */
export function triggersRouter(deps: TriggerRouteDeps): Router {
  const router = Router();
  router.use(requireAuth(deps.tokens), requireTenant(deps.memberships));

  router.get('/', validateQuery(listTriggersQuerySchema), asyncHandler(async (req, res) => {
    const query = req.query as unknown as PaginationQuery & { workflowId?: string };
    res.json({
      data: await deps.triggers.list(
        tenantOf(req).organizationId, query.page, query.limit, query.workflowId,
        userOf(req), tenantOf(req).role),
    });
  }));

  router.post('/', deps.createLimiter, validateBody(createTriggerSchema),
    asyncHandler(async (req, res) => {
      const result = await deps.triggers.create(
        tenantOf(req).organizationId, userOf(req), req.body as CreateTriggerInput,
        tenantOf(req).role);
      res.status(201).json({ data: result });
    }));

  router.get('/:id', asyncHandler(async (req, res) => {
    res.json({ data: await deps.triggers.get(tenantOf(req).organizationId, req.params.id!, userOf(req), tenantOf(req).role) });
  }));

  router.patch('/:id', validateBody(updateTriggerSchema), asyncHandler(async (req, res) => {
    const t = tenantOf(req);
    res.json({
      data: await deps.triggers.update(
        t.organizationId, req.params.id!, userOf(req), t.role,
        req.body as UpdateTriggerInput),
    });
  }));

  router.delete('/:id', asyncHandler(async (req, res) => {
    const t = tenantOf(req);
    await deps.triggers.delete(t.organizationId, req.params.id!, userOf(req), t.role);
    res.json({ data: { deleted: true } });
  }));

  router.post('/:id/fire', deps.runLimiter, validateBody(fireTriggerSchema),
    asyncHandler(async (req, res) => {
      const t = tenantOf(req);
      const job = await deps.triggers.fire(
        t.organizationId, req.params.id!, userOf(req), t.role,
        req.body as FireTriggerInput);
      res.status(202).json({ data: job });
    }));

  router.post('/:id/rotate-webhook-secret', deps.runLimiter,
    asyncHandler(async (req, res) => {
      const t = tenantOf(req);
      const webhook = await deps.triggers.rotateWebhookSecret(
        t.organizationId, req.params.id!, userOf(req), t.role);
      res.json({ data: webhook });
    }));

  router.get('/:id/jobs', validateQuery(paginationQuerySchema),
    asyncHandler(async (req, res) => {
      const query = req.query as unknown as PaginationQuery;
      res.json({
        data: await deps.triggers.listJobs(
          tenantOf(req).organizationId, req.params.id!, query.page, query.limit,
          userOf(req), tenantOf(req).role),
      });
    }));

  return router;
}

export function triggerJobsRouter(deps: TriggerRouteDeps): Router {
  const router = Router();
  router.use(requireAuth(deps.tokens), requireTenant(deps.memberships));

  router.post('/:id/retry', deps.runLimiter, asyncHandler(async (req, res) => {
    const t = tenantOf(req);
    res.status(202).json({
      data: await deps.triggers.retryJob(t.organizationId, req.params.id!, userOf(req), t.role),
    });
  }));

  router.post('/:id/cancel', deps.runLimiter, asyncHandler(async (req, res) => {
    const t = tenantOf(req);
    res.json({
      data: await deps.triggers.cancelJob(t.organizationId, req.params.id!, userOf(req), t.role),
    });
  }));

  return router;
}

/** External integration events enter here (authenticated, tenant-scoped);
 *  internal workflow.* events are dispatched by the runtime callback. */
export function eventsRouter(deps: TriggerRouteDeps): Router {
  const router = Router();
  router.use(requireAuth(deps.tokens), requireTenant(deps.memberships));

  router.post('/', deps.runLimiter, validateBody(emitEventSchema),
    asyncHandler(async (req, res) => {
      const body = req.body as EmitEventInput;
      if (body.type.startsWith('workflow.')) {
        throw ApiError.forbidden('workflow.* events are emitted by the system only');
      }
      // Actor comes only from trusted server auth; any actor/userId in
      // the client payload is ignored (strict schema rejects extras).
      const event = await deps.triggers.dispatchEvent(tenantOf(req).organizationId, {
        type: body.type, payload: body.payload, idempotencyKey: body.idempotencyKey,
        actorId: userOf(req), actorRole: tenantOf(req).role,
      });
      res.status(202).json({ data: event });
    }));

  router.get('/', validateQuery(paginationQuerySchema), asyncHandler(async (req, res) => {
    const query = req.query as unknown as PaginationQuery;
    res.json({
      data: await deps.triggers.listEvents(tenantOf(req).organizationId, query.page, query.limit, userOf(req), tenantOf(req).role),
    });
  }));

  return router;
}

const webhookBodySchema = z.record(z.string(), z.unknown());

export function webhooksRouter(deps: TriggerRouteDeps): Router {
  const router = Router();
  router.post('/:token', deps.webhookLimiter, asyncHandler(async (req, res) => {
    const parsed = webhookBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new ApiError(422, 'VALIDATION_ERROR', 'Webhook body must be a JSON object');
    }
    const rawBody = (req as { rawBody?: Buffer }).rawBody
      ?? Buffer.from(JSON.stringify(req.body ?? {}));
    const { job, duplicate } = await deps.triggers.receiveWebhook(
      req.params.token!, rawBody,
      req.header('x-agentflow-signature'),
      req.header('x-idempotency-key'),
      parsed.data,
    );
    res.status(duplicate ? 200 : 202).json({
      data: { accepted: true, duplicate, jobId: job.id, status: job.status },
    });
  }));
  return router;
}
