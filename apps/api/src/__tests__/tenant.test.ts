import { describe, expect, it } from 'vitest';
import { getOrganizationForUser, listMembersForUser } from '../auth/service.js';
import { requireMinRole, requireRole } from '../middleware/auth.js';
import { memberListFilter } from '../repositories.js';
import { makeDeps } from './helpers.js';

async function twoTenants() {
  const deps = makeDeps();
  const a = await deps.authService.register({ name: 'A', email: 'a@example.com', password: 'long-enough-123', organizationName: 'Org A' });
  const b = await deps.authService.register({ name: 'B', email: 'b@example.com', password: 'long-enough-123', organizationName: 'Org B' });
  return { deps, a, b };
}

describe('tenant isolation', () => {
  it('member of org A cannot list org B members or read org B', async () => {
    const { deps, a, b } = await twoTenants();
    await expect(listMembersForUser(deps.memberships, b.organization.id, a.user.id, 1, 20))
      .rejects.toMatchObject({ code: 'NOT_MEMBER', status: 403 });
    await expect(getOrganizationForUser(deps.organizations, deps.memberships, b.organization.id, a.user.id))
      .rejects.toMatchObject({ code: 'NOT_MEMBER' });
  });
  it('listing returns only that organization members', async () => {
    const { deps, a } = await twoTenants();
    const result = await listMembersForUser(deps.memberships, a.organization.id, a.user.id, 1, 20);
    expect(result.pagination.total).toBe(1);
    expect(result.items[0]?.user.email).toBe('a@example.com');
    expect(result.items.every((m) => m.organizationId === a.organization.id)).toBe(true);
  });
  it('tenant filter always carries organizationId', () => {
    expect(memberListFilter('org-1')).toEqual({ organizationId: 'org-1' });
    expect(() => memberListFilter('')).toThrow(/organizationId is required/);
  });
});

describe('RBAC middleware', () => {
  const run = (mw: ReturnType<typeof requireRole>, role?: string) => new Promise<unknown>((resolve) => {
    const req = { tenant: role ? { organizationId: 'o', role, membershipId: 'm' } : undefined } as never;
    mw(req, {} as never, (err?: unknown) => resolve(err ?? null));
  });
  it('requireRole enforces allow-list', async () => {
    expect(await run(requireRole('owner', 'admin'), 'admin')).toBeNull();
    expect(await run(requireRole('owner', 'admin'), 'member')).toMatchObject({ status: 403 });
    expect(await run(requireRole('owner'))).toMatchObject({ status: 401 });
  });
  it('requireMinRole enforces hierarchy', async () => {
    expect(await run(requireMinRole('admin'), 'owner')).toBeNull();
    expect(await run(requireMinRole('admin'), 'member')).toMatchObject({ status: 403 });
  });
});
