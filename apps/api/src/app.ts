import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express, { type Express } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { API_ERROR_CODES } from '@agentflow/shared';
import type { AuthService } from './auth/service.js';
import type { TokenService } from './auth/tokens.js';
import type { AppConfig } from './config.js';
import { ApiError } from './errors.js';
import { createLogger, type Logger } from './logger.js';
import { asyncHandler } from './middleware/auth.js';
import { errorHandler, requestContext } from './middleware/common.js';
import { AgentService, ConversationService } from './agents/service.js';
import { AgentRuntime, createDefaultProviderFactory, type ProviderFactory } from './agents/runtime.js';
import type {
  AgentRepository, ConversationRepository, DocumentChunkRepository, KnowledgeBaseRepository,
  KnowledgeDocumentRepository, MembershipRepository, MemoryRepository, MessageRepository,
  OrganizationRepository, ToolApprovalRepository, ToolSettingRepository,
  TriggerEventRepository, TriggerJobRepository, UserRepository,
  WorkflowExecutionRepository, WorkflowRepository, WorkflowTriggerRepository,
} from './repositories.js';
import { TriggerService } from './triggers/service.js';
import {
  eventsRouter, triggerJobsRouter, triggersRouter, webhooksRouter,
} from './routes/triggers.js';
import type { CheckpointStorage } from '@agentflow/ai';
import { WorkflowService } from './workflows/service.js';
import { workflowExecutionsRouter, workflowsRouter } from './routes/workflows.js';
import { ToolsRegistry, type ToolDependencies } from './tools/registry.js';
import { ToolsService } from './tools/service.js';
import { toolApprovalsRouter, toolsRouter } from './routes/tools.js';
import { agentsRouter, conversationsRouter, providersRouter, type AgentRouteDeps } from './routes/agents.js';
import { createEmbedder, type Embedder } from '@agentflow/ai';
import { KnowledgeService, MemoryService } from './knowledge/service.js';
import { knowledgeBasesRouter, memoriesRouter, type KnowledgeRouteDeps } from './routes/knowledge.js';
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
  agents: AgentRepository;
  conversations: ConversationRepository;
  messages: MessageRepository;
  /** Phase 3 repositories. When omitted, memory/RAG routes are not mounted
   *  and the runtime runs exactly as Phase 2. */
  memories?: MemoryRepository;
  knowledgeBases?: KnowledgeBaseRepository;
  knowledgeDocuments?: KnowledgeDocumentRepository;
  documentChunks?: DocumentChunkRepository;
  /** Phase 4 repositories. When omitted, tools routes are not mounted and
   *  the runtime runs exactly as Phase 3. */
  toolSettings?: ToolSettingRepository;
  toolApprovals?: ToolApprovalRepository;
  /** Phase 5 repositories. When omitted, workflow routes are not mounted
   *  and the app runs exactly as Phase 4. */
  workflows?: WorkflowRepository;
  workflowExecutions?: WorkflowExecutionRepository;
  workflowCheckpoints?: CheckpointStorage;
  /** Phase 6 repositories. When omitted, trigger routes are not mounted
   *  and the app runs exactly as Phase 5. */
  workflowTriggers?: WorkflowTriggerRepository;
  triggerJobs?: TriggerJobRepository;
  triggerEvents?: TriggerEventRepository;
  /** TEST ONLY: do not start the scheduler/worker interval. */
  disableTriggerWorker?: boolean;
  /** TEST ONLY overrides for tool dependencies (fetch/DNS/transport). */
  toolDependencyOverrides?: Partial<ToolDependencies>;
  /** TEST ONLY embedder injection; production builds one from config keys. */
  embedder?: Embedder | null;
  /** Defaults to providers actually configured in config.llm (names only). */
  configuredProviders?: string[];
  /** TEST ONLY injection point for a fake provider; production default
   *  builds real LangChain adapters from config.llm. */
  providerFactory?: ProviderFactory;
  /** SSE heartbeat interval override (tests). */
  sseHeartbeatMs?: number;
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
  for (const warning of config.warnings) logger.warn(warning);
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
  app.use(express.json({
    limit: '100kb',
    // Keep raw bytes for webhook HMAC verification (Phase 6).
    verify: (req, _res, buf) => { (req as { rawBody?: Buffer }).rawBody = Buffer.from(buf); },
  }));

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

  /* ------------------------------------------- agents & runtime (Phase 2) */
  const createLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false,
    skip: () => skipRateLimit, handler: rateLimitHandler,
  });
  const runLimiter = rateLimit({
    windowMs: 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false,
    skip: () => skipRateLimit, handler: rateLimitHandler,
  });
  const embedder = deps.embedder !== undefined
    ? deps.embedder
    : createEmbedder(config.llm, config.embeddingProvider);
  const memoryService = deps.memories ? new MemoryService(deps.memories, embedder) : undefined;
  const knowledgeService = deps.knowledgeBases && deps.knowledgeDocuments && deps.documentChunks
    ? new KnowledgeService(deps.knowledgeBases, deps.knowledgeDocuments, deps.documentChunks, embedder, {
      maxUploadBytes: config.maxUploadBytes,
      maxDocumentsPerKb: config.maxDocumentsPerKb,
      vectorSearchIndex: config.vectorSearchIndex,
    })
    : undefined;

  const toolsService = deps.toolSettings
    ? new ToolsService(new ToolsRegistry({
      memory: memoryService,
      knowledge: knowledgeService,
      agents: deps.agents,
      knowledgeBases: deps.knowledgeBases,
      memories: deps.memories,
      search: {
        provider: config.tools.searchProvider,
        tavilyApiKey: config.tools.tavilyApiKey,
        braveApiKey: config.tools.braveSearchApiKey,
      },
      httpAllowedHosts: config.tools.httpAllowedHosts,
      timeoutMs: config.tools.timeoutMs,
      ...deps.toolDependencyOverrides,
    }), deps.toolSettings)
    : undefined;

  const providerFactory = deps.providerFactory ?? createDefaultProviderFactory(config);
  const agentRouteDeps: AgentRouteDeps = {
    tokens: deps.tokenService,
    memberships: deps.memberships,
    agents: new AgentService(deps.agents, deps.conversations, deps.messages, {
      assertKnowledgeBasesExist: knowledgeService
        ? (orgId, ids) => knowledgeService.assertKnowledgeBasesExist(orgId, ids)
        : undefined,
      deleteMemoriesByAgent: deps.memories
        ? (orgId, agentId) => deps.memories!.deleteByAgent(orgId, agentId)
        : undefined,
      assertToolNamesValid: toolsService
        ? (toolNames) => toolsService.assertToolNamesValid(toolNames)
        : undefined,
      deleteApprovalsByAgent: deps.toolApprovals
        ? (orgId, agentId) => deps.toolApprovals!.deleteByAgent(orgId, agentId)
        : undefined,
    }),
    conversations: new ConversationService(deps.agents, deps.conversations, deps.messages, deps.toolApprovals),
    runtime: new AgentRuntime(
      deps.agents, deps.conversations, deps.messages,
      providerFactory,
      config.llmTimeoutMs,
      memoryService && knowledgeService
        ? { memory: memoryService, knowledge: knowledgeService }
        : undefined,
      toolsService && deps.toolApprovals
        ? { tools: toolsService, approvals: deps.toolApprovals }
        : undefined,
    ),
    config,
    createLimiter,
    runLimiter,
    sseHeartbeatMs: deps.sseHeartbeatMs,
    configuredProviders: deps.configuredProviders,
  };
  app.use('/api/v1/agents', agentsRouter(agentRouteDeps));
  if (memoryService && knowledgeService) {
    const uploadLimiter = rateLimit({
      windowMs: 15 * 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false,
      skip: () => skipRateLimit, handler: rateLimitHandler,
    });
    const knowledgeRouteDeps: KnowledgeRouteDeps = {
      tokens: deps.tokenService, memberships: deps.memberships, agents: deps.agents,
      memory: memoryService, knowledge: knowledgeService,
      createLimiter, uploadLimiter, maxUploadBytes: config.maxUploadBytes,
    };
    app.use('/api/v1/knowledge-bases', knowledgeBasesRouter(knowledgeRouteDeps));
    app.use('/api/v1/agents/:agentId/memories', memoriesRouter(knowledgeRouteDeps));
  }
  app.use('/api/v1/conversations', conversationsRouter(agentRouteDeps));
  if (toolsService) {
    const toolRouteDeps = {
      tokens: deps.tokenService, memberships: deps.memberships,
      tools: toolsService, runtime: agentRouteDeps.runtime, runLimiter,
    };
    app.use('/api/v1/tools', toolsRouter(toolRouteDeps));
    app.use('/api/v1/conversations/:id/tool-approvals', toolApprovalsRouter(toolRouteDeps));
  }
  if (deps.workflows && deps.workflowExecutions && deps.workflowCheckpoints) {
    // Phase 6 trigger service is created after the workflow service;
    // these late-bound hooks connect them without a circular dependency.
    let triggerService: TriggerService | undefined;
    const workflowService = new WorkflowService({
      workflows: deps.workflows,
      executions: deps.workflowExecutions,
      checkpoints: deps.workflowCheckpoints,
      agents: deps.agents,
      conversations: deps.conversations,
      runtime: agentRouteDeps.runtime,
      providerFactory,
      llmTimeoutMs: config.llmTimeoutMs,
      tools: toolsService,
      memory: memoryService,
      knowledge: knowledgeService,
      knowledgeBases: deps.knowledgeBases,
      limits: config.workflows,
      onExecutionTerminal: (execution) => triggerService?.onExecutionTerminal(execution),
      onWorkflowDeleted: async (organizationId, workflowId) => {
        await triggerService?.deleteByWorkflow(organizationId, workflowId);
      },
    });
    const workflowRouteDeps = {
      tokens: deps.tokenService, memberships: deps.memberships,
      workflows: workflowService, createLimiter, runLimiter,
      sseHeartbeatMs: deps.sseHeartbeatMs,
    };
    // Approval expiry + orphan recovery sweepers (fail-closed): cover
    // approvals expired during downtime and executions whose driver
    // died after claiming a decision. Atomic transitions and drive
    // leases make multi-process safe; valid pending approvals and
    // live-leased executions are never touched.
    const sweepApprovals = () => {
      void workflowService.sweepExpiredApprovals().catch((err) =>
        logger.warn({ err }, 'approval expiry sweep failed'));
      void workflowService.recoverOrphanedExecutions().catch((err) =>
        logger.warn({ err }, 'orphan recovery sweep failed'));
    };
    sweepApprovals();
    if (config.nodeEnv !== 'test') {
      const sweep = setInterval(sweepApprovals, 30_000);
      sweep.unref();
    }
    app.locals.workflowService = workflowService;
    app.use('/api/v1/workflows', workflowsRouter(workflowRouteDeps));
    app.use('/api/v1/workflow-executions', workflowExecutionsRouter(workflowRouteDeps));
    if (deps.workflowTriggers && deps.triggerJobs && deps.triggerEvents) {
      triggerService = new TriggerService({
        triggers: deps.workflowTriggers,
        jobs: deps.triggerJobs,
        events: deps.triggerEvents,
        workflows: deps.workflows,
        memberships: deps.memberships,
        executions: deps.workflowExecutions,
        workflowService,
        secretKeyMaterials: config.triggers.secretKeyMaterials,
        secretKeyring: config.triggers.secretKeyring,
        cipherWriteVersion: config.triggers.cipherWriteVersion,
        nextSecretEncryptionKey: config.triggers.nextSecretEncryptionKey,
        keyRotationStage: config.triggers.keyRotationStage,
        logger,
        concurrency: config.triggers.concurrency,
        retryBaseMs: config.triggers.retryBaseMs,
      });
      const webhookLimiter = rateLimit({
        windowMs: 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false,
        skip: () => skipRateLimit, handler: rateLimitHandler,
      });
      const triggerRouteDeps = {
        tokens: deps.tokenService, memberships: deps.memberships,
        triggers: triggerService, createLimiter, runLimiter, webhookLimiter,
      };
      app.use('/api/v1/triggers', triggersRouter(triggerRouteDeps));
      app.use('/api/v1/trigger-jobs', triggerJobsRouter(triggerRouteDeps));
      app.use('/api/v1/events', eventsRouter(triggerRouteDeps));
      app.use('/api/v1/webhooks', webhooksRouter(triggerRouteDeps));
      // Exposed for tests/ops; the interval is unref'd and every claim
      // is atomic, so multiple processes may run it safely.
      app.locals.triggerService = triggerService;
      if (!deps.disableTriggerWorker && config.nodeEnv !== 'test') {
        triggerService.start(config.triggers.pollMs);
      }
    }
  }
  // Supported providers + configured flags + model allow-lists; never keys.
  app.use('/api/v1/providers', providersRouter(agentRouteDeps));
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
