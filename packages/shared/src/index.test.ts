import { describe, expect, it } from 'vitest';
import { hasRoleAtLeast, paginationQuerySchema, registerSchema } from './index.js';

describe('shared schemas', () => {
  it('normalizes email and rejects short passwords', () => {
    const ok = registerSchema.parse({ name: 'A', email: ' A@Example.COM ', password: 'long-enough-123', organizationName: 'Org' });
    expect(ok.email).toBe('a@example.com');
    expect(() => registerSchema.parse({ name: 'A', email: 'a@example.com', password: 'short', organizationName: 'Org' })).toThrow();
  });
  it('coerces and bounds pagination', () => {
    expect(paginationQuerySchema.parse({ page: '2', limit: '50' })).toEqual({ page: 2, limit: 50 });
    expect(() => paginationQuerySchema.parse({ limit: '500' })).toThrow();
  });
  it('ranks roles', () => {
    expect(hasRoleAtLeast('owner', 'admin')).toBe(true);
    expect(hasRoleAtLeast('member', 'admin')).toBe(false);
  });
});
