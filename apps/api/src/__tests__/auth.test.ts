import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '../auth/password.js';
import { makeDeps } from './helpers.js';

describe('password hashing (scrypt)', () => {
  it('hashes and verifies, rejects wrong password', async () => {
    const hash = await hashPassword('correct horse battery');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('correct horse battery', hash)).toBe(true);
    expect(await verifyPassword('wrong password here', hash)).toBe(false);
    expect(await verifyPassword('x', 'not-a-hash')).toBe(false);
  });
});

describe('refresh token rotation', () => {
  it('rotates, and reuse of the old token revokes the family', async () => {
    const { tokenService } = makeDeps();
    const first = await tokenService.issuePair('user-1', 'org-1');
    const second = await tokenService.rotate(first.refreshToken);
    expect(second.refreshToken).not.toBe(first.refreshToken);
    // Reusing the rotated-out token = reuse detection.
    await expect(tokenService.rotate(first.refreshToken)).rejects.toMatchObject({ code: 'TOKEN_REUSED' });
    // Family revoked: even the newest token is now dead.
    await expect(tokenService.rotate(second.refreshToken)).rejects.toMatchObject({ code: 'TOKEN_REUSED' });
  });
  it('logout revokes the family; access tokens verify with org claim', async () => {
    const { tokenService } = makeDeps();
    const pair = await tokenService.issuePair('user-2', 'org-9');
    await expect(tokenService.verifyAccess(pair.accessToken)).resolves.toEqual({ userId: 'user-2', organizationId: 'org-9' });
    await expect(tokenService.verifyAccess(pair.refreshToken)).rejects.toMatchObject({ status: 401 });
    await tokenService.revoke(pair.refreshToken);
    await expect(tokenService.rotate(pair.refreshToken)).rejects.toMatchObject({ code: 'TOKEN_REUSED' });
  });
  it('stores only hashes, never raw refresh tokens', async () => {
    const deps = makeDeps();
    const pair = await deps.tokenService.issuePair('user-3');
    const stored = [...deps.refreshTokens.rows.keys()];
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(stored[0]).not.toContain(pair.refreshToken);
  });
});
