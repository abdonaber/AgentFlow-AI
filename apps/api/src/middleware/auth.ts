import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { hasRoleAtLeast, type Role } from '@agentflow/shared';
import type { TokenService } from '../auth/tokens.js';
import { ApiError } from '../errors.js';
import type { MembershipRepository } from '../repositories.js';

export const asyncHandler = (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => { fn(req, res, next).catch(next); };

export function requireAuth(tokens: TokenService): RequestHandler {
  return asyncHandler(async (req, _res, next) => {
    const header = req.header('authorization') ?? '';
    const [scheme, token] = header.split(' ');
    if (scheme?.toLowerCase() !== 'bearer' || !token) throw ApiError.unauthorized('Bearer access token required');
    req.auth = await tokens.verifyAccess(token);
    next();
  });
}

/**
 * Tenant resolution: organization id from X-Organization-Id header, falling
 * back to the access-token claim — but membership is ALWAYS verified against
 * the database/repository; the claim alone is never trusted.
 */
export function requireTenant(memberships: MembershipRepository): RequestHandler {
  return asyncHandler(async (req, _res, next) => {
    if (!req.auth) throw ApiError.unauthorized();
    const organizationId = req.header('x-organization-id') ?? req.auth.organizationId;
    if (!organizationId) throw ApiError.validation('X-Organization-Id header is required');
    const membership = await memberships.find(organizationId, req.auth.userId);
    if (!membership) throw ApiError.notMember();
    req.tenant = { organizationId, role: membership.role, membershipId: membership.id };
    next();
  });
}

/** Same as requireTenant, but the organization id comes from a route param. */
export function requireTenantParam(memberships: MembershipRepository, param = 'organizationId'): RequestHandler {
  return asyncHandler(async (req, _res, next) => {
    if (!req.auth) throw ApiError.unauthorized();
    const organizationId = req.params[param];
    if (!organizationId) throw ApiError.validation(`${param} is required`);
    const membership = await memberships.find(organizationId, req.auth.userId);
    if (!membership) throw ApiError.notMember();
    req.tenant = { organizationId, role: membership.role, membershipId: membership.id };
    next();
  });
}

/** RBAC: exact role allow-list. Must run after requireTenant*. */
export function requireRole(...roles: Role[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.tenant) return next(ApiError.unauthorized('Tenant context required'));
    if (!roles.includes(req.tenant.role)) return next(ApiError.forbidden('Insufficient role for this operation'));
    next();
  };
}

/** RBAC: role hierarchy (owner > admin > member). */
export function requireMinRole(minimum: Role): RequestHandler {
  return (req, _res, next) => {
    if (!req.tenant) return next(ApiError.unauthorized('Tenant context required'));
    if (!hasRoleAtLeast(req.tenant.role, minimum)) return next(ApiError.forbidden('Insufficient role for this operation'));
    next();
  };
}
