import { Router, type RequestHandler } from 'express';
import {
  toolApprovalDecisionSchema, updateToolSettingSchema,
  type ToolApprovalDecisionInput, type UpdateToolSettingInput,
} from '@agentflow/shared';
import type { AgentRuntime } from '../agents/runtime.js';
import type { TokenService } from '../auth/tokens.js';
import { asyncHandler, requireAuth, requireTenant } from '../middleware/auth.js';
import { validateBody } from '../middleware/common.js';
import type { MembershipRepository } from '../repositories.js';
import type { ToolsService } from '../tools/service.js';

export interface ToolRouteDeps {
  tokens: TokenService;
  memberships: MembershipRepository;
  tools: ToolsService;
  runtime: AgentRuntime;
  runLimiter: RequestHandler;
}

const tenantOf = (req: { tenant?: { organizationId: string; role: 'owner' | 'admin' | 'member' } }) => req.tenant!;
const userOf = (req: { auth?: { userId: string } }) => req.auth!.userId;

/** Tools catalog + organization switches. Any member may view; only an
 *  org admin may enable/disable a tool for the tenant. */
export function toolsRouter(deps: ToolRouteDeps): Router {
  const router = Router();
  router.use(requireAuth(deps.tokens), requireTenant(deps.memberships));

  router.get('/', asyncHandler(async (req, res) => {
    res.json({ data: { items: await deps.tools.listForOrganization(tenantOf(req).organizationId) } });
  }));

  router.patch('/:name', validateBody(updateToolSettingSchema), asyncHandler(async (req, res) => {
    const t = tenantOf(req);
    const tool = await deps.tools.setOrgEnabled(
      t.organizationId, req.params.name!,
      (req.body as UpdateToolSettingInput).enabled, userOf(req), t.role);
    res.json({ data: tool });
  }));

  return router;
}

/**
 * Approve/reject a pending sensitive tool call and resume the paused run.
 * Mounted under /conversations/:id/tool-approvals/:approvalId. Only the
 * conversation owner who was asked can decide (enforced in the runtime
 * via owner-scoped approval + conversation lookups).
 */
export function toolApprovalsRouter(deps: ToolRouteDeps): Router {
  const router = Router({ mergeParams: true });
  router.use(requireAuth(deps.tokens), requireTenant(deps.memberships));

  router.post('/:approvalId', deps.runLimiter, validateBody(toolApprovalDecisionSchema),
    asyncHandler(async (req, res) => {
      const t = tenantOf(req);
      const controller = new AbortController();
      res.on('close', () => { if (!res.writableEnded) controller.abort(); });
      const result = await deps.runtime.decideApproval(
        t.organizationId, req.params.id!, req.params.approvalId!, userOf(req), t.role,
        (req.body as ToolApprovalDecisionInput).decision,
        { signal: controller.signal },
      );
      if (!res.writableEnded && !res.destroyed) res.json({ data: result });
    }));

  return router;
}
