import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express, { type Express } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { listConfiguredProviders, type ProviderName } from '@agentflow/ai';
import { API_ERROR_CODES } from '@agentflow/shared';
import type { AuthService } from './auth/service.js';
import type { TokenService } from './auth/tokens.js';
import type { AppConfig } from './config.js';
import { ApiError } from './errors.js';
import { createLogger, type Logger } from './logger.js';
import { asyncHandler, requireAuth } from './middleware/auth.js';
import { errorHandler, requestContext } from './middleware/common.js';
import type { MembershipRepository, OrganizationRepository, UserRepository } from './repositories.js';
import { authRouter } from './routes/auth.js';
import { meRouter, organizationsRouter } from './routes/organizations.js';
import './types.js';

export interface ReadinessChecks {
  mongo: () => Promise<boolean> | boolean;
  redis: () => Promise<boolean> | boolean;
}
export interface AppDeps {
  config: AppConfig;
  logger?: Logger;
  users: UserRepository;
  organizations: OrganizationRepository;
  memberships: MembershipRepository;
  authService: AuthService;
  tokenService: TokenService;
  readiness: ReadinessChecks;
  /** Defaults to providers actually configured in config.llm (names only). */
  configuredProviders?: ProviderName[];
}

/**
 * Where the built web app lives. Default resolves to apps/web/dist both from
 * src/app.ts (dev, bun --watch) and from dist/server.js (production bundle),
 * since both sit two levels below apps/. WEB_DIST_DIR overrides it.
 */
export function resolveWebDistDir(config: AppConfig): string {
  if (config.webDistDir) return path.resolve(config.webDistDir);
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');
}

export function createApp(deps: AppDeps): Express {
  const { config } = deps;
  const logger = deps.logger ?? createLogger(config.logLevel);
  const app = express();
  app.disable('x-powered-by');
  if (config.isProduction) app.set('trust proxy', 1);

  app.use(requestContext(logger));
  app.use(helmet());
  app.use(cors({
    credentials: true,
    origin: (origin, callback) => {
      // Non-browser clients (no Origin) are allowed; browsers only from the allow-list.
      if (!origin || config.corsAllowedOrigins.includes(origin)) return callback(null, true);
      callback(new ApiError(403, API_ERROR_CODES.FORBIDDEN, 'Origin not allowed by CORS'));
    },
  }));
  app.use(express.json({ limit: '100kb' }));

  const skipRateLimit = config.nodeEnv === 'test';
  const rateLimitHandler = (_req: express.Request, res: express.Response) => {
    res.status(429).json({ error: { code: API_ERROR_CODES.RATE_LIMITED, message: 'Too many requests' } });
  };
  app.use('/api', rateLimit({
    windowMs: 15 * 60 * 1000, limit: 600, standardHeaders: true, legacyHeaders: false,
    skip: () => skipRateLimit, handler: rateLimitHandler,
  }));
  app.use('/api/v1/auth', rateLimit({
    windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false,
    skip: () => skipRateLimit, handler: rateLimitHandler,
  }));

  /* ---------------------------------------------------------- health */
  app.get('/health', (_req, res) => { res.json({ status: 'ok' }); });
  app.get('/readiness', asyncHandler(async (_req, res) => {
    const [mongo, redis] = await Promise.all([
      Promise.resolve().then(() => deps.readiness.mongo()).catch(() => false),
      Promise.resolve().then(() => deps.readiness.redis()).catch(() => false),
    ]);
    const ready = Boolean(mongo && redis);
    // Production: no internal detail. Non-production: boolean checks only.
    res.status(ready ? 200 : 503).json(
      config.isProduction
        ? { status: ready ? 'ready' : 'not_ready' }
        : { status: ready ? 'ready' : 'not_ready', checks: { mongo: Boolean(mongo), redis: Boolean(redis) } },
    );
  }));

  /* -------------------------------------------------------------- API */
  const routeDeps = {
    auth: deps.authService, tokens: deps.tokenService,
    users: deps.users, organizations: deps.organizations, memberships: deps.memberships,
  };
  app.use('/api/v1/auth', authRouter(deps.authService, deps.tokenService));
  app.use('/api/v1/me', meRouter(routeDeps));
  app.use('/api/v1/organizations', organizationsRouter(routeDeps));
  // Only providers with a real key in the environment — names only, no keys,
  // and no fake AI endpoints in Phase 1.
  app.get('/api/v1/providers', requireAuth(deps.tokenService), (_req, res) => {
    const providers = deps.configuredProviders ?? listConfiguredProviders(config.llm);
    res.json({ data: { providers: providers.map((name) => ({ name, configured: true })) } });
  });
  app.use('/api', (_req, _res, next) => next(ApiError.notFound('API route not found')));

  /* ------------------------------------------- static web app (prod) */
  const webDist = resolveWebDistDir(config);
  const serveWeb = (config.isProduction || Boolean(config.webDistDir)) && existsSync(path.join(webDist, 'index.html'));
  if (serveWeb) {
    app.use(express.static(webDist, {
      index: false,
      fallthrough: true,
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
        else if (filePath.includes(`${path.sep}assets${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      },
    }));
    // SPA fallback for browser routes only — never /api, /health, /readiness.
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path === '/health' || req.path === '/readiness') return next();
      if (path.extname(req.path)) return next(ApiError.notFound('Not found'));
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(webDist, 'index.html'));
    });
    logger.info({ webDist }, 'serving built web app');
  } else if (config.isProduction) {
    logger.warn({ webDist }, 'web dist not found; serving API only');
  }

  app.use((_req, _res, next) => next(ApiError.notFound('Not found')));
  app.use(errorHandler(logger, config.isProduction));
  return app;
}
