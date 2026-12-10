import { Router } from 'express';
import { loginSchema, refreshSchema, registerSchema, type LoginInput, type RefreshInput, type RegisterInput } from '@agentflow/shared';
import type { AuthService } from '../auth/service.js';
import type { TokenService } from '../auth/tokens.js';
import { asyncHandler } from '../middleware/auth.js';
import { validateBody } from '../middleware/common.js';

export function authRouter(auth: AuthService, tokens: TokenService): Router {
  const router = Router();
  router.post('/register', validateBody(registerSchema), asyncHandler(async (req, res) => {
    const result = await auth.register(req.body as RegisterInput);
    res.status(201).json({ data: result });
  }));
  router.post('/login', validateBody(loginSchema), asyncHandler(async (req, res) => {
    const result = await auth.login(req.body as LoginInput);
    res.json({ data: result });
  }));
  router.post('/refresh', validateBody(refreshSchema), asyncHandler(async (req, res) => {
    const tokensOut = await tokens.rotate((req.body as RefreshInput).refreshToken);
    res.json({ data: { tokens: tokensOut } });
  }));
  router.post('/logout', validateBody(refreshSchema), asyncHandler(async (req, res) => {
    await tokens.revoke((req.body as RefreshInput).refreshToken);
    res.status(204).send();
  }));
  return router;
}
