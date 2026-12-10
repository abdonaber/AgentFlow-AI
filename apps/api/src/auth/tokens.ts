import { createHash, randomUUID } from 'node:crypto';
import { API_ERROR_CODES, type AuthTokens } from '@agentflow/shared';
import { SignJWT, errors as joseErrors, jwtVerify } from 'jose';
import { ApiError } from '../errors.js';
import type { RefreshTokenRecord, RefreshTokenStore } from '../repositories.js';

export interface AccessClaims { userId: string; organizationId?: string }
interface MintedPair { tokens: AuthTokens; refreshRecord: RefreshTokenRecord }

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/**
 * Short-lived JWT access tokens + rotating JWT refresh tokens.
 * Only the SHA-256 hash of each refresh token is stored. Rotation marks the
 * old token replaced atomically; presenting an already-rotated/revoked token
 * is treated as reuse (possible theft) and revokes the whole token family.
 */
export class TokenService {
  private readonly accessSecret: Uint8Array;
  private readonly refreshSecret: Uint8Array;
  constructor(
    private readonly store: RefreshTokenStore,
    options: { jwtSecret: string; jwtRefreshSecret: string; accessTtlSeconds: number; refreshTtlSeconds: number },
  ) {
    this.accessSecret = new TextEncoder().encode(options.jwtSecret);
    this.refreshSecret = new TextEncoder().encode(options.jwtRefreshSecret);
    this.accessTtl = options.accessTtlSeconds;
    this.refreshTtl = options.refreshTtlSeconds;
  }
  private readonly accessTtl: number;
  private readonly refreshTtl: number;

  private async mintPair(userId: string, organizationId: string | undefined, familyId: string): Promise<MintedPair> {
    const accessToken = await new SignJWT({ type: 'access', org: organizationId })
      .setProtectedHeader({ alg: 'HS256' }).setSubject(userId).setJti(randomUUID())
      .setIssuedAt().setExpirationTime(`${this.accessTtl}s`).sign(this.accessSecret);
    const refreshToken = await new SignJWT({ type: 'refresh', org: organizationId, family: familyId })
      .setProtectedHeader({ alg: 'HS256' }).setSubject(userId).setJti(randomUUID())
      .setIssuedAt().setExpirationTime(`${this.refreshTtl}s`).sign(this.refreshSecret);
    return {
      tokens: { accessToken, refreshToken, tokenType: 'Bearer', expiresIn: this.accessTtl },
      refreshRecord: {
        userId, organizationId, tokenHash: hashToken(refreshToken), familyId,
        expiresAt: new Date(Date.now() + this.refreshTtl * 1000),
      },
    };
  }

  async issuePair(userId: string, organizationId?: string): Promise<AuthTokens> {
    const minted = await this.mintPair(userId, organizationId, randomUUID());
    await this.store.create(minted.refreshRecord);
    return minted.tokens;
  }

  async verifyAccess(token: string): Promise<AccessClaims> {
    try {
      const { payload } = await jwtVerify(token, this.accessSecret, { algorithms: ['HS256'] });
      if (payload.type !== 'access' || !payload.sub) throw ApiError.unauthorized('Invalid access token');
      return { userId: payload.sub, organizationId: typeof payload.org === 'string' ? payload.org : undefined };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (err instanceof joseErrors.JWTExpired) {
        throw new ApiError(401, API_ERROR_CODES.TOKEN_EXPIRED, 'Access token expired');
      }
      throw ApiError.unauthorized('Invalid access token');
    }
  }

  async rotate(refreshToken: string): Promise<AuthTokens> {
    let payload;
    try {
      ({ payload } = await jwtVerify(refreshToken, this.refreshSecret, { algorithms: ['HS256'] }));
    } catch (err) {
      if (err instanceof joseErrors.JWTExpired) {
        throw new ApiError(401, API_ERROR_CODES.TOKEN_EXPIRED, 'Refresh token expired');
      }
      throw ApiError.unauthorized('Invalid refresh token');
    }
    if (payload.type !== 'refresh' || !payload.sub) throw ApiError.unauthorized('Invalid refresh token');

    const tokenHash = hashToken(refreshToken);
    const record = await this.store.findByHash(tokenHash);
    if (!record) throw ApiError.unauthorized('Refresh token not recognized');
    if (record.revokedAt) {
      // Reuse of an already-rotated/revoked token: revoke the whole family.
      await this.store.revokeFamily(record.familyId);
      throw new ApiError(401, API_ERROR_CODES.TOKEN_REUSED, 'Refresh token reuse detected; session revoked');
    }
    if (record.expiresAt.getTime() <= Date.now()) {
      throw new ApiError(401, API_ERROR_CODES.TOKEN_EXPIRED, 'Refresh token expired');
    }
    const minted = await this.mintPair(record.userId, record.organizationId, record.familyId);
    const marked = await this.store.markRotated(tokenHash, minted.refreshRecord.tokenHash);
    if (!marked) {
      // Lost a concurrent-rotation race: the other rotation wins, this is reuse.
      await this.store.revokeFamily(record.familyId);
      throw new ApiError(401, API_ERROR_CODES.TOKEN_REUSED, 'Refresh token reuse detected; session revoked');
    }
    await this.store.create(minted.refreshRecord);
    return minted.tokens;
  }

  /** Logout: revoke the presented refresh token's family (possession = proof). */
  async revoke(refreshToken: string): Promise<void> {
    const record = await this.store.findByHash(hashToken(refreshToken));
    if (record) await this.store.revokeFamily(record.familyId);
  }
}
