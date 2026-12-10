import { Router } from 'express';
import { z } from 'zod';
import {
  createOrganizationSchema, nameSchema, paginationQuerySchema,
  type CreateOrganizationInput, type PaginationQuery,
} from '@agentflow/shared';
import { getOrganizationForUser, listMembersForUser, toOrganizationSummary, type AuthService } from '../auth/service.js';
import type { TokenService } from '../auth/tokens.js';
import { ApiError } from '../errors.js';
import { asyncHandler, requireAuth, requireMinRole, requireTenantParam } from '../middleware/auth.js';
import { validateBody, validateQuery } from '../middleware/common.js';
import type { MembershipRepository, OrganizationRepository, UserRepository } from '../repositories.js';
import { toUserSummary } from '../auth/service.js';

const updateOrganizationSchema = z.object({ name: nameSchema });

export interface OrganizationRouteDeps {
  auth: AuthService;
  tokens: TokenService;
  users: UserRepository;
  organizations: OrganizationRepository;
  memberships: MembershipRepository;
}

export function organizationsRouter(deps: OrganizationRouteDeps): Router {
  const router = Router();
  const auth = requireAuth(deps.tokens);

  router.post('/', auth, validateBody(createOrganizationSchema), asyncHandler(async (req, res) => {
    const input = req.body as CreateOrganizationInput;
    const { organization, membership } = await deps.auth.createOrganization(req.auth!.userId, input.name, input.slug);
    res.status(201).json({ data: { organization: toOrganizationSummary(organization), role: membership.role } });
  }));

  router.get('/', auth, asyncHandler(async (req, res) => {
    const mine = await deps.organizations.listForUser(req.auth!.userId);
    res.json({ data: mine.map((m) => ({ organization: toOrganizationSummary(m.organization), role: m.role })) });
  }));

  router.get('/:organizationId', auth, requireTenantParam(deps.memberships), asyncHandler(async (req, res) => {
    const { organization, membership } = await getOrganizationForUser(
      deps.organizations, deps.memberships, req.tenant!.organizationId, req.auth!.userId,
    );
    res.json({ data: { organization: toOrganizationSummary(organization), role: membership.role } });
  }));

  // Renaming an organization requires admin or owner (RBAC).
  router.patch('/:organizationId', auth, requireTenantParam(deps.memberships), requireMinRole('admin'),
    validateBody(updateOrganizationSchema), asyncHandler(async (req, res) => {
      const updated = await deps.organizations.updateName(req.tenant!.organizationId, (req.body as { name: string }).name);
      if (!updated) throw ApiError.notFound('Organization not found');
      res.json({ data: { organization: toOrganizationSummary(updated), role: req.tenant!.role } });
    }));

  router.get('/:organizationId/members', auth, requireTenantParam(deps.memberships),
    validateQuery(paginationQuerySchema), asyncHandler(async (req, res) => {
      const { page, limit } = req.query as unknown as PaginationQuery;
      const result = await listMembersForUser(deps.memberships, req.tenant!.organizationId, req.auth!.userId, page, limit);
      res.json({ data: result });
    }));

  return router;
}

export function meRouter(deps: OrganizationRouteDeps): Router {
  const router = Router();
  router.get('/', requireAuth(deps.tokens), asyncHandler(async (req, res) => {
    const user = await deps.users.findById(req.auth!.userId);
    if (!user) throw ApiError.unauthorized('User no longer exists');
    const mine = await deps.organizations.listForUser(user.id);
    res.json({
      data: {
        user: toUserSummary(user),
        organizations: mine.map((m) => ({ organization: toOrganizationSummary(m.organization), role: m.role })),
      },
    });
  }));
  return router;
}
