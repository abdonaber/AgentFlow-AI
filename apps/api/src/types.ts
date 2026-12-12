import type { Role } from '@agentflow/shared';

export interface AuthContext { userId: string; organizationId?: string }
export interface TenantContext { organizationId: string; role: Role; membershipId: string }

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      requestId: string;
      auth?: AuthContext;
      tenant?: TenantContext;
      /** Raw JSON body bytes (webhook HMAC verification). */
      rawBody?: Buffer;
    }
  }
}
