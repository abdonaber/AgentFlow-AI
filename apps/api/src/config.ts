import { createHash, randomBytes } from 'node:crypto';
import {
  DEFAULT_EMBEDDING_MODEL, DEFAULT_MODELS, SUPPORTED_MODELS, isSupportedModel,
  type LlmProvidersConfig, type ProviderName,
} from '@agentflow/ai';
import { z } from 'zod';

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const optionalString = z.preprocess(emptyToUndefined, z.string().trim().min(1).optional());
/** Raw service passwords are NEVER trimmed: MongoDB/Redis receive the
 *  exact value Compose passes, so leading/trailing/internal spaces are
 *  part of the credential. Only a truly absent/empty variable means
 *  "no password"; a whitespace-only value is a real password and must
 *  not be silently converted to absent or to a trimmed variant. */
const rawPassword = z.preprocess(
  (v: unknown) => (v === '' ? undefined : v),
  z.string().min(1).optional(),
);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  MONGODB_URI: optionalString,
  REDIS_URL: optionalString,
  /** Raw passwords injected (percent-encoded) into the URI userinfo by
   *  loadConfig, so reserved characters cannot break the URI. Compose
   *  passes these instead of interpolating secrets into URIs. */
  MONGO_APP_PASSWORD: rawPassword,
  REDIS_PASSWORD: rawPassword,
  JWT_SECRET: optionalString,
  /** Previous JWT secret, retained ONLY as decrypt-only legacy material
   *  for webhook ciphers created when the trigger key was JWT-derived.
   *  It never signs tokens and never encrypts new webhook secrets.
   *  Remove it only after the cipher-status check proves no cipher
   *  still needs it. */
  JWT_SECRET_PREVIOUS: optionalString,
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
   *  Unset = derived from JWT_SECRET (JWT_SECRET then stays in the keyring
   *  as legacy decrypt-only material once a dedicated key is added). */
  TRIGGER_SECRET_ENCRYPTION_KEY: optionalString,
  /** Comma-separated previous trigger key materials (each >= 32 chars),
   *  decrypt-only during rotation. Remove an entry only after the
   *  cipher-status check reports zero ciphers not on the current key. */
  TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS: optionalString,
  /** Next trigger key, decrypt-only during the distribute stage of a
   *  rolling rotation. It must reach every replica before promotion. */
  TRIGGER_SECRET_ENCRYPTION_KEY_NEXT: optionalString,
  /** Rotation gate: stable (no rotation), distribute (NEXT decrypt-only
   *  everywhere, current still encrypts), promote (new current encrypts,
   *  old key retained in PREVIOUS; requires fleet-ready attestation). */
  TRIGGER_SECRET_KEY_ROTATION_STAGE: z.enum(['stable', 'distribute', 'promote']).default('stable'),
  TRIGGER_SECRET_KEY_ROTATION_FLEET_READY: z.enum(['true', 'false']).default('false'),
  /** Cipher format for NEW webhook secret writes. Default v1 keeps writes
   *  readable by pre-keyring replicas during a rolling deploy; set v2
   *  only after every replica runs keyring code (expand/contract). */
  TRIGGER_SECRET_CIPHER_WRITE_VERSION: z.enum(['v1', 'v2']).default('v1'),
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
    previousSecretEncryptionKeys: string[];
    nextSecretEncryptionKey?: string;
    keyRotationStage: 'stable' | 'distribute' | 'promote';
    /** Keyring, current first: [dedicated key or JWT_SECRET, ...previous,
     *  JWT_SECRET as legacy decrypt-only when a dedicated key is set],
     *  de-duplicated. Only the first entry ever encrypts. */
    secretKeyMaterials: string[];
    /** Same keyring with operator-facing roles (materials stay secret;
     *  status output exposes only derived keyIds + roles). */
    secretKeyring: Array<{ material: string; role: string }>;
    cipherWriteVersion: 'v1' | 'v2';
  };
  /** Non-fatal boot warnings (logged by createApp). Never contains a
   *  secret value or a credential-bearing URI. */
  warnings: string[];
}

export class ConfigError extends Error {
  constructor(message: string) { super(message); this.name = 'ConfigError'; }
}

/**
 * Exact placeholder values this repository once shipped in .env.example,
 * docker-compose.yml and scripts/docker-smoke.sh. They are public, so
 * they are rejected as JWT/trigger key material in EVERY environment —
 * a copied example must never boot, even locally. Exported only so the
 * regression test can iterate the same list the loader enforces.
 */
export const KNOWN_SHIPPED_PLACEHOLDER_SECRETS: readonly string[] = [
  "change-me-generate-a-long-random-secret",
  "change-me-generate-another-long-random-secret",
  "dev-only-secret-change-me-32-chars-minimum",
  "dev-only-refresh-secret-32-chars-minimum",
  "ci-only-fake-jwt-secret-32-chars-minimum",
  "ci-only-fake-refresh-secret-32-chars-min",
];
const shippedPlaceholderHashes = new Set(
  KNOWN_SHIPPED_PLACEHOLDER_SECRETS.map(
    (v) => createHash('sha256').update(v).digest('hex')),
);
const isShippedPlaceholder = (value: string): boolean =>
  shippedPlaceholderHashes.has(createHash('sha256').update(value).digest('hex'));

/** Obvious placeholder / human-chosen patterns, rejected in production. */
const WEAK_SECRET_PATTERNS: readonly RegExp[] = [
  /change[-_ ]?me/i, /placeholder/i, /replace[-_ ]?(me|this)/i,
  /your[-_ ]?(secret|key|password|token)/i, /\bexample\b/i, /\bsample\b/i,
  /\bdummy\b/i, /\bfake\b/i, /dev[-_ ]?only/i, /\bdevelopment\b/i,
  /\btest(ing)?[-_ ]?(secret|key|password)\b/i, /password/i, /letmein/i,
  /\bdefault[-_ ]?(secret|key|password)\b/i, /\btodo\b/i, /x{6,}/i,
  /123456/, /qwerty/i, /asdfgh/i, /zxcvbn/i, /^(.)\1+$/,
];

/**
 * Low-entropy check for production secrets. Shannon entropy of the
 * string itself (bits/char x length) plus structural repetition:
 * a random 64-char hex secret scores ~250, a random 32-char hex ~115,
 * while 'a'*40 scores 0 and 'ab'*32 scores 32. The 90-bit floor rejects
 * repeated/short-alphabet human choices without rejecting generated
 * hex/base64/passphrase material of the required length.
 */
function isWeakSecret(value: string): boolean {
  if (WEAK_SECRET_PATTERNS.some((re) => re.test(value))) return true;
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  if (counts.size < 8) return true;
  let bitsPerChar = 0;
  for (const n of counts.values()) {
    const p = n / value.length;
    bitsPerChar -= p * Math.log2(p);
  }
  if (bitsPerChar * value.length < 90) return true;
  // Short repeating period ('abcd1234abcd1234...') regardless of alphabet.
  for (let period = 1; period <= Math.min(8, value.length / 2); period += 1) {
    let repeats = true;
    for (let i = period; i < value.length; i += 1) {
      if (value[i] !== value[i - period]) { repeats = false; break; }
    }
    if (repeats) return true;
  }
  // Mostly sequential characters ('abcdef...', '987654...').
  let sequential = 0;
  for (let i = 1; i < value.length; i += 1) {
    if (Math.abs(value.charCodeAt(i) - value.charCodeAt(i - 1)) === 1) sequential += 1;
  }
  return sequential / (value.length - 1) > 0.5;
}

interface ParsedUri { hosts: string[]; hasCredentials: boolean; tls: boolean }
function parseServiceUri(uri: string): ParsedUri | null {
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)(?:[/?#]|$)/i.exec(uri.trim());
  if (!match) return null;
  const scheme = match[1]!.toLowerCase();
  const authority = match[2]!;
  const at = authority.lastIndexOf('@');
  const hasCredentials = at > 0;
  const hostList = at >= 0 ? authority.slice(at + 1) : authority;
  const hosts = hostList.split(',').map((h) => {
    const host = h.trim();
    if (host.startsWith('[')) return host.slice(1, host.indexOf(']')).toLowerCase();
    return host.split(':')[0]!.toLowerCase();
  }).filter(Boolean);
  if (hosts.length === 0) return null;
  const query = uri.includes('?') ? uri.slice(uri.indexOf('?') + 1) : '';
  const params = new URLSearchParams(query.split('#')[0]);
  const tlsParam = params.get('tls') ?? params.get('ssl');
  const tls = scheme === 'mongodb+srv' || scheme === 'rediss'
    || (tlsParam !== null && tlsParam.toLowerCase() === 'true');
  return { hosts, hasCredentials, tls };
}
const isLocalHost = (host: string): boolean =>
  host === 'localhost' || host.endsWith('.localhost')
  || host === '127.0.0.1' || host === '::1';

/**
 * Warn (never reject) on a non-localhost service URI without credentials
 * or without TLS: a private-network deployment without either can be
 * legitimate, and rejecting it would break existing installs. Managed
 * production services should use authenticated TLS URIs.
 */
const encodeUserinfo = (value: string): string =>
  [...new TextEncoder().encode(value)].map((b) => {
    const c = String.fromCharCode(b);
    return /[A-Za-z0-9._~-]/.test(c) ? c : `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
  }).join('');

/**
 * Inject a RAW password (separate env var) into URI userinfo, encoding
 * the complete component exactly once. The URL password setter is not
 * sufficient: it leaves literal escapes such as %40 and reserved $ in
 * place, so parsers decode %40 to @ and MongoDB rejects $. Building
 * userinfo manually also preserves multi-host MongoDB URIs that the
 * URL constructor cannot represent. A password already embedded in the
 * URI (no separate env var) is left untouched, never double-encoded.
 */
function withPassword(uri: string, password: string | undefined, username?: string): string {
  if (!password) return uri;
  const match = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)([\s\S]*)$/i.exec(uri.trim());
  if (!match) throw new ConfigError('Service URI could not be parsed for credential injection');
  const [, prefix, authority, rest] = match as unknown as [string, string, string, string];
  const at = authority.lastIndexOf('@');
  const hosts = at >= 0 ? authority.slice(at + 1) : authority;
  const existingUser = at > 0 ? authority.slice(0, at).split(':')[0] : undefined;
  const user = existingUser || (username ? encodeUserinfo(username) : '');
  const userinfo = user ? `${user}:${encodeUserinfo(password)}@` : `:${encodeUserinfo(password)}@`;
  return `${prefix}${userinfo}${hosts}${rest}`;
}

function uriWarnings(name: string, uri: string | undefined): string[] {
  if (!uri) return [];
  const parsed = parseServiceUri(uri);
  if (!parsed) return [`${name} could not be parsed as a service URI; verify it before relying on this deployment.`];
  if (parsed.hosts.every(isLocalHost)) return [];
  const warnings: string[] = [];
  if (!parsed.hasCredentials) {
    warnings.push(`${name} points at a non-localhost host without credentials; use an authenticated URI (least-privilege user) for production.`);
  }
  if (!parsed.tls) {
    warnings.push(`${name} points at a non-localhost host without TLS; use a TLS URI (mongodb+srv / tls=true / rediss://) for production.`);
  }
  return warnings;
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

  // Previous trigger keys: comma-separated, each >= 32 chars, no empty
  // entries and no duplicates (a duplicate would silently shrink the
  // keyring an operator believes they configured).
  const previousTriggerKeys: string[] = [];
  if (e.TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS !== undefined) {
    for (const entry of e.TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS.split(',')) {
      const value = entry.trim();
      if (!value) {
        throw new ConfigError('TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS must not contain empty entries');
      }
      if (previousTriggerKeys.includes(value)) {
        throw new ConfigError('TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS must not contain duplicates');
      }
      previousTriggerKeys.push(value);
    }
  }

  const namedSecrets: Array<[string, string | undefined]> = [
    ['JWT_SECRET', e.JWT_SECRET],
    ['JWT_SECRET_PREVIOUS', e.JWT_SECRET_PREVIOUS],
    ['JWT_REFRESH_SECRET', e.JWT_REFRESH_SECRET],
    ['TRIGGER_SECRET_ENCRYPTION_KEY', e.TRIGGER_SECRET_ENCRYPTION_KEY],
    ...previousTriggerKeys.map((v, i): [string, string] =>
      [`TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS[${i}]`, v]),
    ['TRIGGER_SECRET_ENCRYPTION_KEY_NEXT', e.TRIGGER_SECRET_ENCRYPTION_KEY_NEXT],
  ];
  for (const [name, value] of namedSecrets) {
    if (value === undefined) continue;
    if (isShippedPlaceholder(value)) {
      throw new ConfigError(
        `${name} is a known placeholder shipped with this repository; generate a unique random secret instead`);
    }
    if (value.length < 32) {
      throw new ConfigError(`${name} must be at least 32 characters`);
    }
    if (isProduction && isWeakSecret(value)) {
      throw new ConfigError(
        `${name} looks like a placeholder or low-entropy secret; generate a unique random secret (e.g. 32 random bytes, hex-encoded)`);
    }
  }
  if (isProduction && !e.JWT_SECRET) {
    throw new ConfigError('JWT_SECRET is required in production (at least 32 characters)');
  }
  if (isProduction && !e.JWT_REFRESH_SECRET) {
    throw new ConfigError('JWT_REFRESH_SECRET is required in production (at least 32 characters)');
  }
  if (isProduction && !e.MONGODB_URI) throw new ConfigError('MONGODB_URI is required in production');
  if (isProduction && !e.REDIS_URL) throw new ConfigError('REDIS_URL is required in production');
  if (e.JWT_SECRET && e.JWT_REFRESH_SECRET && e.JWT_SECRET === e.JWT_REFRESH_SECRET) {
    throw new ConfigError('JWT_SECRET and JWT_REFRESH_SECRET must be different');
  }
  // Pairwise distinctness across JWT / refresh / trigger current+previous
  // in production: one leaked or rotated value must not silently be
  // another purpose's key. Outside production equality is tolerated
  // (tests/dev) and the keyring de-duplicates.
  if (isProduction) {
    const seen = new Map<string, string>();
    for (const [name, value] of namedSecrets) {
      if (value === undefined) continue;
      const other = seen.get(value);
      if (other) throw new ConfigError(`${name} and ${other} must be different`);
      seen.set(value, name);
    }
  }

  // Safe rolling rotation gate. NEXT is decrypt-only while distributed;
  // promotion (new current + old in PREVIOUS) is refused unless the
  // operator explicitly attests every replica already decrypts NEXT.
  // Legacy PREVIOUS-only configs must declare promote+ready too, so a
  // one-step promotion cannot silently bypass distribution.
  const rotationStage = e.TRIGGER_SECRET_KEY_ROTATION_STAGE;
  const fleetReady = e.TRIGGER_SECRET_KEY_ROTATION_FLEET_READY === 'true';
  if (rotationStage === 'distribute') {
    if (!e.TRIGGER_SECRET_ENCRYPTION_KEY) throw new ConfigError('TRIGGER_SECRET_KEY_ROTATION_STAGE=distribute requires a dedicated current TRIGGER_SECRET_ENCRYPTION_KEY');
    if (!e.TRIGGER_SECRET_ENCRYPTION_KEY_NEXT) throw new ConfigError('TRIGGER_SECRET_KEY_ROTATION_STAGE=distribute requires TRIGGER_SECRET_ENCRYPTION_KEY_NEXT (decrypt-only)');
    if (fleetReady) throw new ConfigError('TRIGGER_SECRET_KEY_ROTATION_FLEET_READY must stay false during distribute; set stage=promote only after every replica decrypts NEXT');
  } else if (rotationStage === 'promote') {
    if (!e.TRIGGER_SECRET_ENCRYPTION_KEY) throw new ConfigError('TRIGGER_SECRET_KEY_ROTATION_STAGE=promote requires the new dedicated TRIGGER_SECRET_ENCRYPTION_KEY');
    if (e.TRIGGER_SECRET_ENCRYPTION_KEY_NEXT) throw new ConfigError('TRIGGER_SECRET_ENCRYPTION_KEY_NEXT must be removed at promote (move it to TRIGGER_SECRET_ENCRYPTION_KEY and the old key to PREVIOUS)');
    if (previousTriggerKeys.length === 0) throw new ConfigError('TRIGGER_SECRET_KEY_ROTATION_STAGE=promote requires the old key in TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS');
    if (!fleetReady) throw new ConfigError('Refusing trigger key promotion: set TRIGGER_SECRET_KEY_ROTATION_FLEET_READY=true only after every replica runs stage=distribute with this key as NEXT');
  } else {
    if (e.TRIGGER_SECRET_ENCRYPTION_KEY_NEXT) throw new ConfigError('TRIGGER_SECRET_ENCRYPTION_KEY_NEXT requires TRIGGER_SECRET_KEY_ROTATION_STAGE=distribute');
    if (previousTriggerKeys.length > 0) throw new ConfigError('TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS requires TRIGGER_SECRET_KEY_ROTATION_STAGE=promote and fleet-ready attestation; distribute the new key as NEXT first');
    if (fleetReady) throw new ConfigError('TRIGGER_SECRET_KEY_ROTATION_FLEET_READY is only valid with stage=promote');
  }
  if (e.TRIGGER_SECRET_ENCRYPTION_KEY_NEXT
    && (e.TRIGGER_SECRET_ENCRYPTION_KEY_NEXT === e.TRIGGER_SECRET_ENCRYPTION_KEY
      || previousTriggerKeys.includes(e.TRIGGER_SECRET_ENCRYPTION_KEY_NEXT))) {
    throw new ConfigError('TRIGGER_SECRET_ENCRYPTION_KEY_NEXT must differ from current and previous trigger keys');
  }

  const corsAllowedOrigins = (e.CORS_ALLOWED_ORIGINS ?? 'http://localhost:5173')
    .split(',').map((s) => s.trim()).filter(Boolean);
  if (isProduction && corsAllowedOrigins.includes('*')) {
    throw new ConfigError(
      'CORS_ALLOWED_ORIGINS must list explicit origins in production; "*" is not allowed with credentialed requests');
  }

  const warnings: string[] = [];
  if (isProduction && !e.TRIGGER_SECRET_ENCRYPTION_KEY) {
    // Warning, not rejection: existing deployments derive the trigger
    // key from JWT_SECRET, and refusing to boot would break them. The
    // keyring keeps JWT_SECRET as legacy decrypt-only material once a
    // dedicated key is added, so migrating loses no webhook secret.
    warnings.push(
      'TRIGGER_SECRET_ENCRYPTION_KEY is not set in production: webhook secrets are encrypted with material derived from JWT_SECRET. Set a dedicated key; existing webhook secrets keep decrypting via the legacy keyring entry and are re-wrapped on use; when rotating JWT_SECRET, retain the old value in JWT_SECRET_PREVIOUS (decrypt-only) until the cipher-status check proves no cipher needs it.');
  }
  warnings.push(...uriWarnings('MONGODB_URI', e.MONGODB_URI ? withPassword(e.MONGODB_URI, e.MONGO_APP_PASSWORD, 'agentflow') : undefined));
  warnings.push(...uriWarnings('REDIS_URL', e.REDIS_URL ? withPassword(e.REDIS_URL, e.REDIS_PASSWORD) : undefined));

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
  const jwtSecret = e.JWT_SECRET ?? randomBytes(48).toString('hex');
  if (ephemeralSecrets && !e.TRIGGER_SECRET_ENCRYPTION_KEY) {
    warnings.push(
      'JWT secrets are ephemeral and no dedicated TRIGGER_SECRET_ENCRYPTION_KEY is set: webhook secrets encrypted in this run will not decrypt after a restart. Set stable secrets before creating webhook triggers.');
  }
  // Keyring composition: current first (the only encrypting material),
  // then NEXT/previous keys decrypt-only, then JWT material as legacy
  // decrypt-only: the CURRENT JWT secret (when a dedicated key exists,
  // pre-dedicated-key ciphers were JWT-derived) and JWT_SECRET_PREVIOUS
  // (the pre-rotation JWT secret). Retaining the previous JWT value is
  // what makes JWT rotation safe before dormant JWT-derived webhooks
  // have lazily re-wrapped: without it, rotating JWT_SECRET dropped
  // the old material and those webhooks answered 404. Neither JWT
  // entry ever encrypts once a dedicated key is current, and the
  // previous entry never encrypts at all.
  const keyringEntries: Array<{ material: string; role: string }> = [
    { material: e.TRIGGER_SECRET_ENCRYPTION_KEY ?? jwtSecret, role: 'current' },
    ...(e.TRIGGER_SECRET_ENCRYPTION_KEY_NEXT
      ? [{ material: e.TRIGGER_SECRET_ENCRYPTION_KEY_NEXT, role: 'next' }] : []),
    ...previousTriggerKeys.map((material) => ({ material, role: 'previous' })),
    ...(e.TRIGGER_SECRET_ENCRYPTION_KEY
      ? [{ material: jwtSecret, role: 'jwt-legacy' }] : []),
    ...(e.JWT_SECRET_PREVIOUS
      ? [{ material: e.JWT_SECRET_PREVIOUS, role: 'jwt-previous-legacy' }] : []),
  ];
  const secretKeyring = keyringEntries.filter(
    (entry, i) => keyringEntries.findIndex((x) => x.material === entry.material) === i);
  const secretKeyMaterials = secretKeyring.map((entry) => entry.material);
  return {
    nodeEnv: e.NODE_ENV,
    isProduction,
    port: e.PORT,
    mongoUri: withPassword(e.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/agentflow', e.MONGO_APP_PASSWORD, 'agentflow'),
    redisUrl: withPassword(e.REDIS_URL ?? 'redis://127.0.0.1:6379', e.REDIS_PASSWORD),
    jwtSecret,
    jwtRefreshSecret: e.JWT_REFRESH_SECRET ?? randomBytes(48).toString('hex'),
    ephemeralSecrets,
    corsAllowedOrigins,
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
      previousSecretEncryptionKeys: previousTriggerKeys,
      nextSecretEncryptionKey: e.TRIGGER_SECRET_ENCRYPTION_KEY_NEXT,
      keyRotationStage: rotationStage,
      secretKeyMaterials,
      secretKeyring,
      cipherWriteVersion: e.TRIGGER_SECRET_CIPHER_WRITE_VERSION,
    },
    warnings,
  };
}
