import { Router, type RequestHandler, type Response } from 'express';
import { DEFAULT_MODELS, PROVIDER_NAMES, SUPPORTED_MODELS, listConfiguredProviders } from '@agentflow/ai';
import {
  createAgentSchema, createConversationSchema, listAgentsQuerySchema, listConversationsQuerySchema,
  sendMessageSchema, updateAgentSchema,
  type CreateAgentInput, type CreateConversationInput, type ListAgentsQuery,
  type ListConversationsQuery, type ProviderInfo, type SendMessageInput, type UpdateAgentInput,
} from '@agentflow/shared';
import type { AgentService, ConversationService } from '../agents/service.js';
import { AgentRunError, RunAbortedError, type AgentRuntime } from '../agents/runtime.js';
import type { TokenService } from '../auth/tokens.js';
import type { AppConfig } from '../config.js';
import { asyncHandler, requireAuth, requireTenant } from '../middleware/auth.js';
import { validateBody, validateQuery } from '../middleware/common.js';
import type { MembershipRepository } from '../repositories.js';

export interface AgentRouteDeps {
  tokens: TokenService;
  memberships: MembershipRepository;
  agents: AgentService;
  conversations: ConversationService;
  runtime: AgentRuntime;
  config: AppConfig;
  /** Stricter limiters for creation and for runs/streaming. */
  createLimiter: RequestHandler;
  runLimiter: RequestHandler;
  /** SSE heartbeat interval (comment lines); default 15s. */
  sseHeartbeatMs?: number;
  /** Override for tests; defaults to providers with a key in config.llm. */
  configuredProviders?: string[];
}

const tenantOf = (req: { tenant?: { organizationId: string; role: 'owner' | 'admin' | 'member' } }) => req.tenant!;
const userOf = (req: { auth?: { userId: string } }) => req.auth!.userId;

export function agentsRouter(deps: AgentRouteDeps): Router {
  const router = Router();
  const auth = requireAuth(deps.tokens);
  const tenant = requireTenant(deps.memberships);
  router.use(auth, tenant);

  router.get('/', validateQuery(listAgentsQuerySchema), asyncHandler(async (req, res) => {
    const query = req.query as unknown as ListAgentsQuery;
    res.json({ data: await deps.agents.list(tenantOf(req).organizationId, query) });
  }));

  router.post('/', deps.createLimiter, validateBody(createAgentSchema), asyncHandler(async (req, res) => {
    const agent = await deps.agents.create(
      tenantOf(req).organizationId, userOf(req), req.body as CreateAgentInput,
    );
    res.status(201).json({ data: agent });
  }));

  router.get('/:id', asyncHandler(async (req, res) => {
    res.json({ data: await deps.agents.get(tenantOf(req).organizationId, req.params.id!) });
  }));

  router.patch('/:id', validateBody(updateAgentSchema), asyncHandler(async (req, res) => {
    const t = tenantOf(req);
    const agent = await deps.agents.update(
      t.organizationId, req.params.id!, userOf(req), t.role, req.body as UpdateAgentInput,
    );
    res.json({ data: agent });
  }));

  router.delete('/:id', asyncHandler(async (req, res) => {
    const t = tenantOf(req);
    await deps.agents.delete(t.organizationId, req.params.id!, userOf(req), t.role);
    res.json({ data: { deleted: true } });
  }));

  /* ------------------------------------------------------ conversations */
  router.post('/:agentId/conversations', deps.createLimiter, validateBody(createConversationSchema),
    asyncHandler(async (req, res) => {
      const conversation = await deps.conversations.create(
        tenantOf(req).organizationId, req.params.agentId!, userOf(req),
        (req.body as CreateConversationInput).title,
      );
      res.status(201).json({ data: conversation });
    }));

  router.get('/:agentId/conversations', validateQuery(listConversationsQuerySchema),
    asyncHandler(async (req, res) => {
      const { page, limit } = req.query as unknown as ListConversationsQuery;
      const result = await deps.conversations.listForAgent(
        tenantOf(req).organizationId, req.params.agentId!, userOf(req), page, limit,
      );
      res.json({ data: result });
    }));

  return router;
}

function sseWrite(res: Response, event: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function conversationsRouter(deps: AgentRouteDeps): Router {
  const router = Router();
  const auth = requireAuth(deps.tokens);
  const tenant = requireTenant(deps.memberships);
  router.use(auth, tenant);

  router.get('/:id', asyncHandler(async (req, res) => {
    const result = await deps.conversations.getWithMessages(
      tenantOf(req).organizationId, req.params.id!, userOf(req),
    );
    res.json({ data: result });
  }));

  router.delete('/:id', asyncHandler(async (req, res) => {
    await deps.conversations.delete(tenantOf(req).organizationId, req.params.id!, userOf(req));
    res.json({ data: { deleted: true } });
  }));

  router.post('/:id/messages', deps.runLimiter, validateBody(sendMessageSchema),
    asyncHandler(async (req, res) => {
      const t = tenantOf(req);
      const prepared = await deps.runtime.prepare(
        t.organizationId, req.params.id!, userOf(req), t.role,
      );
      const controller = new AbortController();
      res.on('close', () => { if (!res.writableEnded) controller.abort(); });
      try {
        const result = await deps.runtime.execute(
          prepared, (req.body as SendMessageInput).content, { signal: controller.signal },
        );
        if (!res.writableEnded && !res.destroyed) res.json({ data: result });
      } catch (err) {
        if (err instanceof RunAbortedError) { if (!res.writableEnded) res.end(); return; }
        throw err; // AgentRunError -> unified envelope with saved messages in details
      }
    }));

  router.post('/:id/messages/stream', deps.runLimiter, validateBody(sendMessageSchema),
    asyncHandler(async (req, res) => {
      // All pre-run checks happen before SSE headers, so auth/tenant/
      // disabled/unconfigured failures are ordinary JSON errors.
      const t = tenantOf(req);
      const prepared = await deps.runtime.prepare(
        t.organizationId, req.params.id!, userOf(req), t.role,
      );
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      const controller = new AbortController();
      // Client disconnect cancels the in-flight provider request.
      res.on('close', () => { if (!res.writableEnded) controller.abort(); });
      const heartbeat = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) res.write(': heartbeat\n\n');
      }, deps.sseHeartbeatMs ?? 15000);

      try {
        const result = await deps.runtime.execute(
          prepared, (req.body as SendMessageInput).content,
          {
            signal: controller.signal,
            onToken: (delta) => sseWrite(res, 'token', { delta }),
            onToolCall: (toolCall) => sseWrite(res, 'tool_call', { toolCall }),
          },
        );
        if (result.approval) {
          sseWrite(res, 'approval_required', {
            approval: result.approval,
            userMessage: result.userMessage,
            assistantMessage: result.assistantMessage,
          });
        } else {
          sseWrite(res, 'done', result);
        }
      } catch (err) {
        if (err instanceof RunAbortedError) {
          // Client is gone; assistant reply already saved as incomplete.
        } else if (err instanceof AgentRunError) {
          sseWrite(res, 'error', {
            code: err.code, message: err.message, assistantMessage: err.assistantMessage,
          });
        } else {
          sseWrite(res, 'error', { code: 'PROVIDER_UNAVAILABLE', message: 'The LLM provider is currently unavailable.' });
        }
      } finally {
        clearInterval(heartbeat);
        if (!res.writableEnded) res.end();
      }
    }));

  return router;
}

/** All supported providers with configured flag, model allow-list and the
 *  server default model. Names/models only — never keys. */
export function providersRouter(deps: AgentRouteDeps): Router {
  const router = Router();
  router.get('/', requireAuth(deps.tokens), requireTenant(deps.memberships), (_req, res) => {
    const configured = new Set(deps.configuredProviders ?? listConfiguredProviders(deps.config.llm));
    const providers: ProviderInfo[] = PROVIDER_NAMES.map((name) => ({
      name,
      configured: configured.has(name),
      models: [...SUPPORTED_MODELS[name]],
      defaultModel: deps.config.llm[name]?.model?.trim() || DEFAULT_MODELS[name],
    }));
    res.json({ data: { providers } });
  });
  return router;
}
