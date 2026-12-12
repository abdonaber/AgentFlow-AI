/**
 * Production entrypoint.
 *
 * Build choice: esbuild bundles our own code + the @agentflow/* workspace
 * packages into dist/server.js (ESM, node22 target), while npm dependencies
 * stay external and are resolved from node_modules in the Docker image.
 * This avoids tsc emitting bare @agentflow/* imports that point at .ts
 * sources, and avoids bundling native/dynamic-require deps (mongoose/ioredis).
 * Dev runs the TypeScript source directly: bun --watch src/index.ts
 */
import { createApp } from './app.js';
import { AuthService } from './auth/service.js';
import { TokenService } from './auth/tokens.js';
import { loadConfig } from './config.js';
import { connectMongo, disconnectMongo, mongoReady } from './db/mongo.js';
import { closeRedis, createRedis, redisPing, waitRedisReady } from './db/redis.js';
import { createLogger } from './logger.js';
import {
  MongooseAgentRepository, MongooseConversationRepository, MongooseDocumentChunkRepository,
  MongooseKnowledgeBaseRepository, MongooseKnowledgeDocumentRepository,
  MongooseMembershipRepository, MongooseMemoryRepository, MongooseMessageRepository,
  MongooseOrganizationRepository, MongooseRefreshTokenStore, MongooseToolApprovalRepository,
  MongooseCheckpointStorage, MongooseToolSettingRepository,
  MongooseTriggerEventRepository, MongooseTriggerJobRepository, MongooseUserRepository,
  MongooseWorkflowExecutionRepository, MongooseWorkflowRepository,
  MongooseWorkflowTriggerRepository,
} from './repositories.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  if (config.ephemeralSecrets) {
    logger.warn('JWT secrets not set: generated ephemeral dev secrets (sessions reset on restart). Set JWT_SECRET/JWT_REFRESH_SECRET in .env');
  }

  await connectMongo(config.mongoUri, logger);
  const redis = createRedis(config.redisUrl, logger);
  await waitRedisReady(redis);

  const users = new MongooseUserRepository();
  const organizations = new MongooseOrganizationRepository();
  const memberships = new MongooseMembershipRepository();
  const tokenService = new TokenService(new MongooseRefreshTokenStore(), {
    jwtSecret: config.jwtSecret, jwtRefreshSecret: config.jwtRefreshSecret,
    accessTtlSeconds: config.accessTokenTtlSeconds, refreshTtlSeconds: config.refreshTokenTtlSeconds,
  });
  const authService = new AuthService(users, organizations, memberships, tokenService);

  const app = createApp({
    config, logger, users, organizations, memberships, authService, tokenService,
    agents: new MongooseAgentRepository(),
    conversations: new MongooseConversationRepository(),
    messages: new MongooseMessageRepository(),
    memories: new MongooseMemoryRepository(),
    knowledgeBases: new MongooseKnowledgeBaseRepository(),
    knowledgeDocuments: new MongooseKnowledgeDocumentRepository(),
    documentChunks: new MongooseDocumentChunkRepository(),
    toolSettings: new MongooseToolSettingRepository(),
    toolApprovals: new MongooseToolApprovalRepository(),
    workflows: new MongooseWorkflowRepository(),
    workflowExecutions: new MongooseWorkflowExecutionRepository(),
    workflowCheckpoints: new MongooseCheckpointStorage(),
    workflowTriggers: new MongooseWorkflowTriggerRepository(),
    triggerJobs: new MongooseTriggerJobRepository(),
    triggerEvents: new MongooseTriggerEventRepository(),
    readiness: { mongo: mongoReady, redis: () => redisPing(redis) },
  });

  const server = app.listen(config.port, () => {
    logger.info({ port: config.port, env: config.nodeEnv }, 'agentflow api listening');
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    const force = setTimeout(() => process.exit(1), 10000);
    server.close(async () => {
      clearTimeout(force);
      await closeRedis(redis).catch(() => undefined);
      await disconnectMongo().catch(() => undefined);
      logger.info('shutdown complete');
      process.exit(0);
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  // Config/connection failures must fail early and loudly, never serve traffic.
  console.error('Fatal startup error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
