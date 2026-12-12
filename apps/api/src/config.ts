import { randomBytes } from 'node:crypto';
import {
  DEFAULT_EMBEDDING_MODEL, DEFAULT_MODELS, SUPPORTED_MODELS, isSupportedModel,
  type LlmProvidersConfig, type ProviderName,
} from '@agentflow/ai';
import { z } from 'zod';

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const optionalString = z.preprocess(emptyToUndefined, z.string().trim().min(1).optional());

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  MONGODB_URI: optionalString,
  REDIS_URL: optionalString,
  JWT_SECRET: optionalString,
  JWT_REFRESH_SECRET: optionalString,
  CORS_ALLOWED_ORIGINS: optionalString,
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  JWT_REFRESH_TTL_SECONDS: z.coerce.number().int().min(3600).max(90 * 24 * 3600).default(30 * 24 * 3600),
  // Optional LLM keys — absence simply means that provider is not configured.
  ANTHROPIC_API_KEY: optionalString,
  OPENAI_API_KEY: optionalString,
  GOOGLE_API_KEY: optionalString,
  ANTHROPIC_MODEL: optionalString,
  OPENAI_MODEL: optionalString,
  GOOGLE_MODEL: optionalString,
  OPENAI_EMBEDDING_MODEL: optionalString,
  GOOGLE_EMBEDDING_MODEL: optionalString,
  /** Preferred embeddings provider for memory/RAG: google | openai. */
  EMBEDDING_PROVIDER: z.preprocess(emptyToUndefined, z.enum(['google', 'openai']).optional()),
  /** MongoDB Atlas Vector Search index name; unset = in-app cosine fallback. */
  VECTOR_SEARCH_INDEX: optionalString,
  MAX_UPLOAD_BYTES: z.coerce.number().int().min(1024).max(50 * 1024 * 1024).default(10 * 1024 * 1024),
  MAX_DOCUMENTS_PER_KB: z.coerce.number().int().min(1).max(10000).default(100),
  // --- Tools (Phase 4) ---
  /** Web search provider preference: tavily | brave (key decides by default). */
  SEARCH_PROVIDER: z.preprocess(emptyToUndefined, z.enum(['tavily', 'brave']).optional()),
  TAVILY_API_KEY: optionalString,
  BRAVE_SEARCH_API_KEY: optionalString,
  /** Comma-separated host allow-list for the HTTP tool (exact or *.domain).
   *  Empty = any public host (private/reserved always blocked). */
  HTTP_TOOL_ALLOWED_HOSTS: optionalString,
  /** Per-tool execution deadline, milliseconds. */
  TOOL_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(20000),
  /** Per-run LLM deadline (chat + streaming), milliseconds. */
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300000).default(60000),
  // --- Workflows (Phase 5) ---
  /** Per-step execution deadline, milliseconds (step config may lower it). */
  WORKFLOW_STEP_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600000).default(120000),
  /** Whole-execution deadline, milliseconds (approval waits excluded). */
  WORKFLOW_EXECUTION_TIMEOUT_MS: z.coerce.number().int().min(5000).max(3600000).default(900000),
  /** Human-approval requests expire after this long, milliseconds. */
  WORKFLOW_APPROVAL_TTL_MS: z.coerce.number().int().min(60000).max(7 * 24 * 3600 * 1000).default(24 * 3600 * 1000),
  // --- Triggers & scheduling (Phase 6) ---
  /** Scheduler/worker poll interval, milliseconds. */
  TRIGGER_POLL_MS: z.coerce.number().int().min(250).max(300000).default(15000),
  /** Max trigger jobs dispatched concurrently by one process. */
  TRIGGER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(5),
  /** Base for exponential retry backoff of dispatch failures, milliseconds. */
  TRIGGER_RETRY_BASE_MS: z.coerce.number().int().min(100).max(3600000).default(30000),
  /** Key material (>= 32 chars) encrypting webhook HMAC secrets at rest.
   *  Unset = derived from JWT_SECRET (rotating JWT_SECRET then requires
   *  rotating webhook secrets). */
  TRIGGER_SECRET_ENCRYPTION_KEY: optionalString,
  /** Optional override for the built web app directory (default: apps/web/dist). */
  WEB_DIST_DIR: optionalString,
});

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  isProduction: boolean;
  port: number;
  mongoUri: string;
  redisUrl: string;
  jwtSecret: string;
  jwtRefreshSecret: string;
  /** True when dev/test secrets were generated ephemerally (never in production). */
  ephemeralSecrets: boolean;
  corsAllowedOrigins: string[];
  logLevel: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  llm: LlmProvidersConfig;
  llmTimeoutMs: number;
  embeddingProvider?: 'google' | 'openai';
  vectorSearchIndex?: string;
  maxUploadBytes: number;
  maxDocumentsPerKb: number;
  tools: {
    searchProvider?: 'tavily' | 'brave';
    tavilyApiKey?: string;
    braveSearchApiKey?: string;
    httpAllowedHosts: string[];
    timeoutMs: number;
  };
  webDistDir?: string;
  workflows: {
    stepTimeoutMs: number;
    executionTimeoutMs: number;
    approvalTtlMs: number;
  };
  triggers: {
    pollMs: number;
    concurrency: number;
    retryBaseMs: number;
    secretEncryptionKey?: string;
  };
}

export class ConfigError extends Error {
  constructor(message: string) { super(message); this.name = 'ConfigError'; }
}

/**
 * Strict, fail-early config. In production: Mongo/Redis URIs and both JWT
 * secrets (>= 32 chars) are mandatory. Outside production, missing JWT
 * secrets are generated ephemerally (sessions reset on restart) so local
 * dev works without committing secrets; a provided-but-weak secret always fails.
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new ConfigError(`Invalid environment configuration: ${issues}`);
  }
  const e = parsed.data;
  const isProduction = e.NODE_ENV === 'production';

  for (const [name, value] of [['JWT_SECRET', e.JWT_SECRET], ['JWT_REFRESH_SECRET', e.JWT_REFRESH_SECRET]] as const) {
    if (value !== undefined && value.length < 32) {
      throw new ConfigError(`${name} must be at least 32 characters`);
    }
    if (isProduction && value === undefined) {
      throw new ConfigError(`${name} is required in production (at least 32 characters)`);
    }
  }
  if (isProduction && !e.MONGODB_URI) throw new ConfigError('MONGODB_URI is required in production');
  if (isProduction && !e.REDIS_URL) throw new ConfigError('REDIS_URL is required in production');
  if (e.JWT_SECRET && e.JWT_REFRESH_SECRET && e.JWT_SECRET === e.JWT_REFRESH_SECRET) {
    throw new ConfigError('JWT_SECRET and JWT_REFRESH_SECRET must be different');
  }
  if (e.TRIGGER_SECRET_ENCRYPTION_KEY !== undefined
    && e.TRIGGER_SECRET_ENCRYPTION_KEY.length < 32) {
    throw new ConfigError('TRIGGER_SECRET_ENCRYPTION_KEY must be at least 32 characters');
  }

  const modelOverrides: Array<[ProviderName, string | undefined, string]> = [
    ['anthropic', e.ANTHROPIC_MODEL, 'ANTHROPIC_MODEL'],
    ['openai', e.OPENAI_MODEL, 'OPENAI_MODEL'],
    ['google', e.GOOGLE_MODEL, 'GOOGLE_MODEL'],
  ];
  for (const [provider, model, envName] of modelOverrides) {
    if (model !== undefined && !isSupportedModel(provider, model)) {
      throw new ConfigError(`${envName}="${model}" is not a supported ${provider} model. Supported: ${SUPPORTED_MODELS[provider].join(', ')}`);
    }
  }

  const ephemeralSecrets = !e.JWT_SECRET || !e.JWT_REFRESH_SECRET;
  return {
    nodeEnv: e.NODE_ENV,
    isProduction,
    port: e.PORT,
    mongoUri: e.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/agentflow',
    redisUrl: e.REDIS_URL ?? 'redis://127.0.0.1:6379',
    jwtSecret: e.JWT_SECRET ?? randomBytes(48).toString('hex'),
    jwtRefreshSecret: e.JWT_REFRESH_SECRET ?? randomBytes(48).toString('hex'),
    ephemeralSecrets,
    corsAllowedOrigins: (e.CORS_ALLOWED_ORIGINS ?? 'http://localhost:5173')
      .split(',').map((s) => s.trim()).filter(Boolean),
    logLevel: e.LOG_LEVEL,
    accessTokenTtlSeconds: e.JWT_ACCESS_TTL_SECONDS,
    refreshTokenTtlSeconds: e.JWT_REFRESH_TTL_SECONDS,
    llm: {
      anthropic: { apiKey: e.ANTHROPIC_API_KEY, model: e.ANTHROPIC_MODEL ?? DEFAULT_MODELS.anthropic },
      openai: {
        apiKey: e.OPENAI_API_KEY, model: e.OPENAI_MODEL ?? DEFAULT_MODELS.openai,
        embeddingModel: e.OPENAI_EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODEL,
      },
      google: { apiKey: e.GOOGLE_API_KEY, model: e.GOOGLE_MODEL ?? DEFAULT_MODELS.google, embeddingModel: e.GOOGLE_EMBEDDING_MODEL },
    },
    llmTimeoutMs: e.LLM_TIMEOUT_MS,
    embeddingProvider: e.EMBEDDING_PROVIDER,
    vectorSearchIndex: e.VECTOR_SEARCH_INDEX,
    maxUploadBytes: e.MAX_UPLOAD_BYTES,
    maxDocumentsPerKb: e.MAX_DOCUMENTS_PER_KB,
    tools: {
      searchProvider: e.SEARCH_PROVIDER,
      tavilyApiKey: e.TAVILY_API_KEY,
      braveSearchApiKey: e.BRAVE_SEARCH_API_KEY,
      httpAllowedHosts: (e.HTTP_TOOL_ALLOWED_HOSTS ?? '')
        .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
      timeoutMs: e.TOOL_TIMEOUT_MS,
    },
    webDistDir: e.WEB_DIST_DIR,
    workflows: {
      stepTimeoutMs: e.WORKFLOW_STEP_TIMEOUT_MS,
      executionTimeoutMs: e.WORKFLOW_EXECUTION_TIMEOUT_MS,
      approvalTtlMs: e.WORKFLOW_APPROVAL_TTL_MS,
    },
    triggers: {
      pollMs: e.TRIGGER_POLL_MS,
      concurrency: e.TRIGGER_CONCURRENCY,
      retryBaseMs: e.TRIGGER_RETRY_BASE_MS,
      secretEncryptionKey: e.TRIGGER_SECRET_ENCRYPTION_KEY,
    },
  };
}
