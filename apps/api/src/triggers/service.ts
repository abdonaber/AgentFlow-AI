import {
  createCipheriv, createDecipheriv, createHash, createHmac, randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import {
  API_ERROR_CODES, hasRoleAtLeast, paginate,
  type CreateTriggerInput, type Paginated, type Role, type TriggerEventRecord,
  type TriggerJob, type UpdateTriggerInput, type WebhookSecretOnce,
  type WorkflowTrigger,
} from '@agentflow/shared';
import { ApiError } from '../errors.js';
import type {
  MembershipRepository, TriggerEventRecordInternal, TriggerEventRepository, TriggerJobRecord,
  TriggerJobRepository, WorkflowExecutionRecord, WorkflowExecutionRepository,
  WorkflowRepository, WorkflowTriggerRecord, WorkflowTriggerRepository,
} from '../repositories.js';
import type { WorkflowService } from '../workflows/service.js';
import { CronError, assertValidTimeZone, nextCronOccurrence, parseCron } from './cron.js';

/**
 * Phase 6 triggers & scheduling.
 *
 * One durable MongoDB-backed job queue (no BullMQ in this codebase and
 * Redis is only a readiness check, so no new external service): every
 * firing — schedule, webhook, event, manual — becomes a TriggerJob
 * claimed atomically by a worker tick, then dispatched into the EXISTING
 * WorkflowService.startRun. There is no second execution engine, and an
 * automatically-started run goes through the same human-approval and
 * sensitive-tool gates as a manual one.
 *
 * Idempotency: jobs are unique per (organization, idempotencyKey).
 * Schedule occurrences key on trigger+scheduled instant and the
 * occurrence is claimed by conditional nextRunAt advance, so restarts
 * and concurrent instances cannot double-fire. Retry covers dispatch
 * failures BEFORE an execution exists (exponential backoff, then
 * dead-letter); once an execution is created the job succeeds and the
 * execution record owns the outcome — a failed/sensitive run is never
 * silently re-executed.
 */

export interface TriggerServiceDeps {
  triggers: WorkflowTriggerRepository;
  jobs: TriggerJobRepository;
  events: TriggerEventRepository;
  workflows: WorkflowRepository;
  memberships?: MembershipRepository;
  /** Test seam: runs after job claim, before execution-point revalidation. */
  onBeforeDispatch?: (job: TriggerJobRecord) => Promise<void>;
  executions: WorkflowExecutionRepository;
  workflowService: WorkflowService;
  /** Keyring encrypting webhook secrets at rest, current first. Only
   *  the first material encrypts (v2); the rest are decrypt-only
   *  (previous keys, legacy JWT-derived material) for rotation. */
  secretKeyMaterials: string[];
  /** Keyring with roles for operator status (keyIds only in output). */
  secretKeyring?: Array<{ material: string; role: string }>;
  /** Format for new cipher writes. Default 'v1' (rolling-deploy safe:
   *  pre-keyring replicas can still decrypt); 'v2' only once every
   *  replica runs keyring code. Decryption accepts both always. */
  cipherWriteVersion?: 'v1' | 'v2';
  /** Next key material (decrypt-only, distribute stage). Ciphers on it
   *  are never re-wrapped back to the current key. */
  nextSecretEncryptionKey?: string;
  keyRotationStage?: 'stable' | 'distribute' | 'promote';
  /** Safe structured logger (never receives secrets/ciphers/material). */
  logger?: {
    warn: (obj: Record<string, unknown>, msg: string) => void;
    info?: (obj: Record<string, unknown>, msg: string) => void;
  };
  concurrency: number;
  retryBaseMs: number;
  /** Injectable clock for tests. */
  now?: () => Date;
}

const sha256Hex = (value: string | Buffer): string =>
  createHash('sha256').update(value).digest('hex');

/** Non-secret identifier of a keyring material, embedded in v2 ciphers. */
export const triggerSecretKeyId = (material: string): string =>
  sha256Hex(`agentflow-trigger-key-id:${material}`).slice(0, 16);

const encryptionKeyFor = (material: string): Buffer =>
  createHash('sha256').update(`agentflow-trigger-secrets:${material}`).digest();

function decryptWith(material: string, iv: string, tag: string, data: string): string {
  const decipher = createDecipheriv(
    'aes-256-gcm', encryptionKeyFor(material), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(data, 'base64url')), decipher.final(),
  ]).toString('utf8');
}

/** Decrypt failure carrying only log-safe metadata (version/keyId). */
class SecretDecryptError extends Error {
  constructor(readonly version: string, readonly keyId?: string) {
    super('Webhook secret decryption failed');
    this.name = 'SecretDecryptError';
  }
}

export const toTriggerSummary = (
  t: WorkflowTriggerRecord, canReadSensitive = true,
): WorkflowTrigger => ({
  id: t.id, organizationId: t.organizationId, workflowId: t.workflowId,
  ownerId: t.ownerId, name: t.name, type: t.type, enabled: t.enabled,
  input: canReadSensitive ? t.input : '', concurrencyPolicy: t.concurrencyPolicy,
  maxAttempts: t.maxAttempts, cronExpression: t.cronExpression,
  timeZone: t.timeZone, nextRunAt: t.nextRunAt?.toISOString(),
  lastRunAt: t.lastRunAt?.toISOString(), lastStatus: t.lastStatus,
  lastError: canReadSensitive ? t.lastError : undefined, eventType: t.eventType,
  sourceWorkflowId: t.sourceWorkflowId,
  // The token itself is only known at creation/rotation; afterwards the
  // path cannot be reconstructed from its hash (by design).
  webhookPath: undefined,
  createdAt: t.createdAt.toISOString(), updatedAt: t.updatedAt.toISOString(),
});
export const toJobSummary = (j: TriggerJobRecord): TriggerJob => ({
  id: j.id, organizationId: j.organizationId, triggerId: j.triggerId,
  workflowId: j.workflowId, status: j.status, source: j.source,
  input: j.input, attempts: j.attempts, maxAttempts: j.maxAttempts,
  runAt: j.runAt.toISOString(), executionId: j.executionId, eventId: j.eventId,
  lastError: j.lastError, createdAt: j.createdAt.toISOString(),
  updatedAt: j.updatedAt.toISOString(), finishedAt: j.finishedAt?.toISOString(),
});
export const toEventSummary = (e: TriggerEventRecordInternal): TriggerEventRecord => ({
  id: e.id, organizationId: e.organizationId, type: e.type, payload: e.payload,
  sourceWorkflowId: e.sourceWorkflowId, actorId: e.actorId, status: e.status,
  matchedTriggerIds: e.matchedTriggerIds, jobIds: e.jobIds, error: e.error,
  createdAt: e.createdAt.toISOString(),
});


/** Decrypt one cipher against the keyring. Shared by delivery and the
 *  operator cipher-status check, so status decryptability is proven by
 *  the exact production path, not a prefix heuristic. */
export function decryptWebhookSecretCipher(
  cipherText: string,
  secretKeyMaterials: string[],
  opts: { currentKeyId: string; nextKeyId?: string; writeVersion: 'v1' | 'v2' },
): { secret: string; needsRewrap: boolean; version: string; keyId?: string } {
  const parts = cipherText.split('.');
  const version = parts[0] ?? '';
  if (version === 'v2') {
    const [, keyId, iv, tag, data] = parts;
    if (!keyId || !iv || !tag || !data || parts.length !== 5) {
      throw new SecretDecryptError(version, keyId);
    }
    const material = secretKeyMaterials.find((m) => triggerSecretKeyId(m) === keyId);
    if (!material) throw new SecretDecryptError(version, keyId);
    try {
      return {
        secret: decryptWith(material, iv, tag, data),
        needsRewrap: keyId !== opts.currentKeyId && keyId !== (opts.nextKeyId ?? ''),
        version, keyId,
      };
    } catch {
      throw new SecretDecryptError(version, keyId);
    }
  }
  if (version === 'v1') {
    const [, iv, tag, data] = parts;
    if (!iv || !tag || !data || parts.length !== 4) {
      throw new SecretDecryptError(version);
    }
    for (const material of secretKeyMaterials) {
      try {
        return {
          secret: decryptWith(material, iv, tag, data),
          needsRewrap: triggerSecretKeyId(material) !== (opts.nextKeyId ?? '')
            && (opts.writeVersion === 'v2'
              || triggerSecretKeyId(material) !== opts.currentKeyId),
          version,
          keyId: triggerSecretKeyId(material),
        };
      } catch { /* GCM tag rejected this material; try the next. */ }
    }
    throw new SecretDecryptError(version);
  }
  throw new SecretDecryptError(version || 'unknown');
}

export interface WebhookSecretCipherStatus {
  currentKeyId: string;
  total: number;
  /** Decryptable ciphers whose key is not the current key, plus every
   *  undecryptable/unknown cipher (conservative: they may need a
   *  previous key, so they block removal). */
  notCurrent: number;
  /** Decryptable ciphers not yet in the target state (v2 on current,
   *  or v1-on-current while v1 writes are still the rolling default). */
  needsRewrap: number;
  undecryptable: number;
  unknownFormat: number;
  byFormat: { v1: number; v2: number; unknown: number };
  /** Counts by keyId (v1 rows attributed to the material that actually
   *  decrypts them; undecryptable rows under "unknown"). */
  byKeyId: Record<string, number>;
  keyring: Array<{ keyId: string; role: string }>;
  /** True ONLY when nothing needs a non-current key and nothing is
   *  undecryptable/unknown: removing previous/JWT-legacy material is
   *  then safe. Any undecryptable row blocks completion. */
  readyToRemovePreviousKeys: boolean;
  migrationComplete: boolean;
  writeVersion: 'v1' | 'v2';
  keyRotationStage: 'stable' | 'distribute' | 'promote';
  nextKeyId?: string;
}

/**
 * Operator cipher-status aggregation. Output contains ONLY counts,
 * formats, derived keyIds and roles — never key material, IVs, tags or
 * cipher data. Every cipher is actually decrypted (secret discarded)
 * so a row whose key is missing from the keyring, or whose format is
 * unknown, is reported undecryptable and blocks key removal instead of
 * being silently counted as migrated.
 */
export function computeWebhookSecretCipherStatus(
  ciphers: string[],
  keyring: Array<{ material: string; role: string }>,
  opts: {
    writeVersion: 'v1' | 'v2';
    keyRotationStage?: 'stable' | 'distribute' | 'promote';
    nextSecretEncryptionKey?: string;
  },
): WebhookSecretCipherStatus {
  const materials = keyring.map((e) => e.material);
  const currentKeyId = triggerSecretKeyId(materials[0] ?? '');
  const nextKeyId = opts.nextSecretEncryptionKey
    ? triggerSecretKeyId(opts.nextSecretEncryptionKey) : undefined;
  const byFormat = { v1: 0, v2: 0, unknown: 0 };
  const byKeyId: Record<string, number> = {};
  let notCurrent = 0; let needsRewrap = 0;
  let undecryptable = 0; let unknownFormat = 0;
  for (const cipher of ciphers) {
    const version = cipher.split('.')[0] ?? '';
    if (version === 'v1' || version === 'v2') byFormat[version] += 1;
    else { byFormat.unknown += 1; unknownFormat += 1; }
    try {
      const d = decryptWebhookSecretCipher(cipher, materials, {
        currentKeyId, nextKeyId, writeVersion: opts.writeVersion,
      });
      const keyId = d.keyId ?? 'unknown';
      byKeyId[keyId] = (byKeyId[keyId] ?? 0) + 1;
      if (keyId !== currentKeyId) notCurrent += 1;
      if (d.needsRewrap) needsRewrap += 1;
    } catch {
      undecryptable += 1;
      notCurrent += 1;
      const declared = version === 'v2' ? (cipher.split('.')[1] ?? 'unknown') : 'unknown';
      byKeyId[declared] = (byKeyId[declared] ?? 0) + 1;
    }
  }
  const ready = notCurrent === 0 && undecryptable === 0 && unknownFormat === 0;
  return {
    currentKeyId,
    total: ciphers.length,
    notCurrent, needsRewrap, undecryptable, unknownFormat,
    byFormat, byKeyId,
    keyring: keyring.map((e) => ({ keyId: triggerSecretKeyId(e.material), role: e.role })),
    readyToRemovePreviousKeys: ready,
    migrationComplete: ready && needsRewrap === 0,
    writeVersion: opts.writeVersion,
    keyRotationStage: opts.keyRotationStage ?? 'stable',
    nextKeyId,
  };
}

export class TriggerService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(private readonly deps: TriggerServiceDeps) {}

  private now(): Date { return this.deps.now?.() ?? new Date(); }

  /* ------------------------------------------------------ secret box */
  /**
   * Webhook secret ciphers. Write format is gated (see encryptSecret);
   * v2 format:
   *   v2.<keyId>.iv.tag.data   (AES-256-GCM, base64url parts)
   * keyId is the first 16 hex chars of
   * SHA256("agentflow-trigger-key-id:" + material) — deterministic and
   * non-secret, so decrypt can pick the right keyring entry and the
   * operator can count ciphers still on an old key. Legacy format
   * v1.iv.tag.data has no keyId; every keyring material is tried and
   * the GCM tag decides. Key derivation is unchanged from v1, so old
   * ciphers decrypt under their original material wherever it now sits
   * in the keyring (previous list, or JWT legacy entry).
   */
  private currentKeyMaterial(): string {
    const material = this.deps.secretKeyMaterials[0];
    if (!material) throw new Error('Trigger secret keyring is empty');
    return material;
  }
  private currentKeyId(): string {
    return triggerSecretKeyId(this.currentKeyMaterial());
  }
  private writeVersion(): 'v1' | 'v2' {
    return this.deps.cipherWriteVersion ?? 'v1';
  }
  private encryptSecret(secret: string): string {
    const material = this.currentKeyMaterial();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKeyFor(material), iv);
    const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    const parts = [iv.toString('base64url'),
      cipher.getAuthTag().toString('base64url'), data.toString('base64url')];
    // Expand/contract: during a rolling deploy new replicas must not
    // write v2 ciphers old replicas cannot parse. Default writes stay
    // v1 (same key derivation, old code decrypts); the operator flips
    // TRIGGER_SECRET_CIPHER_WRITE_VERSION=v2 after the rollout completes
    // and lazy re-wrap then upgrades ciphers on delivery.
    return this.writeVersion() === 'v2'
      ? ['v2', triggerSecretKeyId(material), ...parts].join('.')
      : ['v1', ...parts].join('.');
  }
  private decryptSecret(cipherText: string): {
    secret: string; needsRewrap: boolean; version: string; keyId?: string;
  } {
    return decryptWebhookSecretCipher(cipherText, this.deps.secretKeyMaterials, {
      currentKeyId: this.currentKeyId(),
      nextKeyId: this.deps.nextSecretEncryptionKey
        ? triggerSecretKeyId(this.deps.nextSecretEncryptionKey) : undefined,
      writeVersion: this.writeVersion(),
    });
  }

  /**
   * Operator rotation check: aggregated cipher status (see
   * computeWebhookSecretCipherStatus). Exposed to operators via the
   * cipher-status CLI (apps/api/src/cipher-status.ts), never HTTP.
   * Safe rolling rotation: (1) distribute the new key decrypt-only as
   * TRIGGER_SECRET_ENCRYPTION_KEY_NEXT with stage=distribute to EVERY
   * replica; (2) verify every replica runs it; (3) promote with
   * FLEET_READY attestation, old key retained in PREVIOUS; ciphers
   * re-wrap lazily (CAS) on delivery. JWT rotation: retain the old
   * JWT_SECRET in JWT_SECRET_PREVIOUS (decrypt-only) the same way.
   * Remove ANY previous/legacy material ONLY when
   * readyToRemovePreviousKeys is true — undecryptable or unknown rows
   * keep it false, because removing their key would strand them.
   */
  async webhookSecretCipherStatus(): Promise<WebhookSecretCipherStatus> {
    const ciphers = await this.deps.triggers.listWebhookSecretCiphers();
    const keyring = this.deps.secretKeyring
      ?? this.deps.secretKeyMaterials.map((material, i) => ({
        material, role: i === 0 ? 'current' : 'previous',
      }));
    return computeWebhookSecretCipherStatus(ciphers, keyring, {
      writeVersion: this.writeVersion(),
      keyRotationStage: this.deps.keyRotationStage,
      nextSecretEncryptionKey: this.deps.nextSecretEncryptionKey,
    });
  }

  /* ------------------------------------------------------------ CRUD */
  async list(
    organizationId: string, page: number, limit: number, workflowId?: string,
    userId?: string, role?: Role,
  ): Promise<Paginated<WorkflowTrigger>> {
    const { items, total } = await this.deps.triggers.list(organizationId, page, limit, workflowId);
    return paginate(
      items.map((t) => toTriggerSummary(t, this.canReadSensitive(t, userId, role))),
      page, limit, total);
  }

  async get(
    organizationId: string, id: string, userId?: string, role?: Role,
  ): Promise<WorkflowTrigger> {
    const t = await this.requireTrigger(organizationId, id);
    return toTriggerSummary(t, this.canReadSensitive(t, userId, role));
  }

  async create(
    organizationId: string, userId: string, input: CreateTriggerInput,
    role: Role = 'member',
  ): Promise<{ trigger: WorkflowTrigger; webhook?: WebhookSecretOnce }> {
    const workflow = await this.deps.workflows.findById(organizationId, input.workflowId);
    if (!workflow) throw ApiError.notFound('Workflow not found');
    // A source filter only matches internal workflow.* events; external
    // events carry no source, so keeping one would never match.
    const sourceWorkflowId = input.type === 'event'
      && input.eventType?.startsWith('workflow.') ? input.sourceWorkflowId : undefined;
    let source: Awaited<ReturnType<WorkflowRepository['findById']>> = null;
    if (sourceWorkflowId) {
      source = await this.deps.workflows.findById(organizationId, sourceWorkflowId);
      if (!source) throw ApiError.notFound('Source workflow not found');
    }
    if (input.type === 'event' && input.eventType?.startsWith('workflow.')
      && !sourceWorkflowId) {
      throw new ApiError(422, API_ERROR_CODES.VALIDATION_ERROR,
        'workflow.* event triggers require an explicit sourceWorkflowId');
    }
    // Fan-out skips a trigger whose target is the event source (self-
    // loop guard), so source === target could never fire: reject the
    // dead configuration instead of storing it.
    if (sourceWorkflowId && sourceWorkflowId === input.workflowId) {
      throw new ApiError(422, API_ERROR_CODES.VALIDATION_ERROR,
        'workflow.* event trigger source must differ from its target workflow');
    }
    // Precise ownership rule: a regular user creates only on a target
    // they own, and must own the source too when one is named. Owning
    // the source alone never grants a trigger on another's target;
    // cross-owner links require explicit admin intervention.
    if (!hasRoleAtLeast(role, 'admin')) {
      if (workflow.ownerId !== userId) {
        throw ApiError.forbidden('Only the target workflow owner or an admin can create this trigger');
      }
      if (source && source.ownerId !== userId) {
        throw ApiError.forbidden('Only the source workflow owner or an admin can subscribe to it');
      }
    }
    let nextRunAt: Date | undefined;
    if (input.type === 'schedule') {
      nextRunAt = this.computeNextRun(input.cronExpression!, input.timeZone!, this.now());
    }
    let webhook: WebhookSecretOnce | undefined;
    let webhookTokenHash: string | undefined;
    let webhookSecretCipher: string | undefined;
    if (input.type === 'webhook') {
      const issued = this.issueWebhookCredentials();
      webhook = issued.once;
      webhookTokenHash = issued.tokenHash;
      webhookSecretCipher = issued.secretCipher;
    }
    const record = await this.deps.triggers.create({
      organizationId, workflowId: input.workflowId, ownerId: userId,
      name: input.name, type: input.type, enabled: input.enabled,
      input: input.input, concurrencyPolicy: input.concurrencyPolicy,
      maxAttempts: input.maxAttempts,
      cronExpression: input.type === 'schedule' ? input.cronExpression : undefined,
      timeZone: input.type === 'schedule' ? input.timeZone : undefined,
      nextRunAt: input.enabled ? nextRunAt : undefined,
      eventType: input.type === 'event' ? input.eventType : undefined,
      sourceWorkflowId,
      webhookTokenHash, webhookSecretCipher,
    });
    const summary = toTriggerSummary(record);
    if (webhook) summary.webhookPath = webhook.webhookPath;
    return { trigger: summary, webhook };
  }

  async update(
    organizationId: string, id: string, userId: string, role: Role,
    input: UpdateTriggerInput,
  ): Promise<WorkflowTrigger> {
    const existing = await this.requireTrigger(organizationId, id);
    const target = await this.deps.workflows.findById(organizationId, existing.workflowId);
    const existingSource = existing.sourceWorkflowId
      ? await this.deps.workflows.findById(organizationId, existing.sourceWorkflowId) : null;
    const fullModify = existing.ownerId === userId || hasRoleAtLeast(role, 'admin');
    const disableOnly = input.enabled === false
      && Object.keys(input).every((k) => k === 'enabled');
    if (!fullModify) {
      const mayDisable = disableOnly
        && (target?.ownerId === userId || existingSource?.ownerId === userId);
      if (!mayDisable) {
        throw ApiError.forbidden(
          'Only the trigger owner or an admin can modify it; target/source owners may only disable it');
      }
    }
    if (input.enabled === true) await this.assertCompliant(existing);
    // Validate the effective type/source after the patch, so an update
    // cannot convert a source-less trigger into workflow.* (which would
    // be treated as legacy unfiltered) or clear the source of one.
    // A pure disable is exempt: a legacy source-less workflow.* trigger
    // must remain disable-able ({ enabled: false } only) even though it
    // could not be created or otherwise modified in that state.
    const effectiveEventType = input.eventType ?? existing.eventType;
    const effectiveSourceId = input.sourceWorkflowId === undefined
      ? existing.sourceWorkflowId : input.sourceWorkflowId ?? undefined;
    const isWorkflowEvent = existing.type === 'event'
      && !!effectiveEventType?.startsWith('workflow.');
    if (!disableOnly && isWorkflowEvent && !effectiveSourceId) {
      throw new ApiError(422, API_ERROR_CODES.VALIDATION_ERROR,
        'workflow.* event triggers require an explicit sourceWorkflowId');
    }
    // Same dead configuration as at creation (source === target never
    // matches fan-out); a pure disable of a legacy self-sourced row
    // stays exempt so it can always be switched off.
    if (!disableOnly && isWorkflowEvent
      && effectiveSourceId === existing.workflowId) {
      throw new ApiError(422, API_ERROR_CODES.VALIDATION_ERROR,
        'workflow.* event trigger source must differ from its target workflow');
    }
    if (input.sourceWorkflowId && isWorkflowEvent) {
      const source = await this.deps.workflows.findById(organizationId, input.sourceWorkflowId);
      if (!source) throw ApiError.notFound('Source workflow not found');
      if (!hasRoleAtLeast(role, 'admin')
        && (target?.ownerId !== userId || source.ownerId !== userId)) {
        throw ApiError.forbidden('Changing the source requires owning target and source, or admin');
      }
    }
    const patch: Record<string, unknown> = { ...input };
    if (input.sourceWorkflowId === null) patch.sourceWorkflowId = undefined;
    // External events have no source; drop any filter so it can match.
    if (existing.type === 'event' && !isWorkflowEvent) patch.sourceWorkflowId = undefined;
    const cronExpression = input.cronExpression ?? existing.cronExpression;
    const timeZone = input.timeZone ?? existing.timeZone;
    const enabled = input.enabled ?? existing.enabled;
    if (existing.type === 'schedule') {
      if (enabled) {
        patch.nextRunAt = this.computeNextRun(cronExpression!, timeZone!, this.now());
      } else {
        // Still validate the expression so re-enabling cannot fail later.
        this.computeNextRun(cronExpression!, timeZone!, this.now());
        patch.nextRunAt = undefined;
      }
    }
    const updated = await this.deps.triggers.update(organizationId, id, patch);
    // Same masking as GET/list: a target/source owner doing a
    // disable-only PATCH is neither trigger owner nor admin, so the
    // response must not leak input/lastError.
    const result = updated ?? existing;
    return toTriggerSummary(result, this.canReadSensitive(result, userId, role));
  }

  async delete(
    organizationId: string, id: string, userId: string, role: Role,
  ): Promise<void> {
    const existing = await this.requireTrigger(organizationId, id);
    const target = await this.deps.workflows.findById(organizationId, existing.workflowId);
    if (existing.ownerId !== userId && target?.ownerId !== userId
      && !hasRoleAtLeast(role, 'admin')) {
      throw ApiError.forbidden('Only the trigger owner, target owner or an admin can delete it');
    }
    await this.deps.jobs.deleteByTrigger(organizationId, id);
    await this.deps.triggers.delete(organizationId, id);
  }

  /** Rotate webhook token+secret; the new secret is shown exactly once
   *  and the old credentials stop working immediately. */
  async rotateWebhookSecret(
    organizationId: string, id: string, userId: string, role: Role,
  ): Promise<WebhookSecretOnce> {
    const existing = await this.requireTrigger(organizationId, id);
    this.assertCanModify(existing, userId, role);
    await this.assertCompliant(existing);
    if (existing.type !== 'webhook') {
      throw new ApiError(409, API_ERROR_CODES.CONFLICT, 'Only webhook triggers have a secret to rotate.');
    }
    const issued = this.issueWebhookCredentials();
    await this.deps.triggers.update(organizationId, id, {
      webhookTokenHash: issued.tokenHash, webhookSecretCipher: issued.secretCipher,
    });
    return issued.once;
  }

  private issueWebhookCredentials(): {
    once: WebhookSecretOnce; tokenHash: string; secretCipher: string;
  } {
    const token = randomBytes(24).toString('base64url');
    const secret = `whsec_${randomBytes(32).toString('base64url')}`;
    return {
      once: {
        webhookPath: `/api/v1/webhooks/${token}`,
        secret,
        signatureHeader: 'x-agentflow-signature',
        signatureScheme: 'sha256=<hex HMAC-SHA256 of the raw request body, keyed with the secret>',
      },
      tokenHash: sha256Hex(token),
      secretCipher: this.encryptSecret(secret),
    };
  }

  private computeNextRun(cronExpression: string, timeZone: string, after: Date): Date {
    try {
      assertValidTimeZone(timeZone);
      return nextCronOccurrence(parseCron(cronExpression), timeZone, after);
    } catch (err) {
      if (err instanceof CronError) {
        throw new ApiError(422, API_ERROR_CODES.VALIDATION_ERROR, err.message);
      }
      throw err;
    }
  }

  private async requireTrigger(
    organizationId: string, id: string,
  ): Promise<WorkflowTriggerRecord> {
    const trigger = await this.deps.triggers.findById(organizationId, id);
    if (!trigger) throw ApiError.notFound('Trigger not found');
    return trigger;
  }
  private assertCanModify(trigger: WorkflowTriggerRecord, userId: string, role: Role): void {
    if (trigger.ownerId !== userId && !hasRoleAtLeast(role, 'admin')) {
      throw ApiError.forbidden('Only the trigger owner or an organization admin can modify it');
    }
  }
  private canReadSensitive(t: WorkflowTriggerRecord, userId?: string, role?: Role): boolean {
    return !userId || t.ownerId === userId || (role ? hasRoleAtLeast(role, 'admin') : false);
  }
  /** Current membership of a user; absent repo (unit construction) = member. */
  private async membershipOf(orgId: string, userId: string) {
    if (!this.deps.memberships) return { role: 'member' as Role };
    return this.deps.memberships.find(orgId, userId);
  }
  /** A trigger is compliant when its owner is still a member and either
   *  an admin (explicit cross-owner intermediary) or owner of target
   *  and of source when set. Legacy triggers failing this are disabled,
   *  never executed. */
  private async compliance(trigger: WorkflowTriggerRecord): Promise<
    { ok: true; ownerRole: Role } | { ok: false; reason: string }> {
    // Legacy self-sourced workflow.* row: fan-out can never match it,
    // so it is non-compliant for every owner (admin included) and is
    // disabled instead of executed through any other path.
    if (trigger.sourceWorkflowId
      && trigger.sourceWorkflowId === trigger.workflowId) {
      return { ok: false, reason: 'Trigger source is its own target workflow' };
    }
    const membership = await this.membershipOf(trigger.organizationId, trigger.ownerId);
    if (!membership) return { ok: false, reason: 'Trigger owner is no longer a member' };
    if (hasRoleAtLeast(membership.role, 'admin')) return { ok: true, ownerRole: membership.role };
    const target = await this.deps.workflows.findById(trigger.organizationId, trigger.workflowId);
    if (!target) return { ok: false, reason: 'Target workflow no longer exists' };
    if (target.ownerId !== trigger.ownerId) {
      return { ok: false, reason: 'Trigger owner does not own the target workflow' };
    }
    if (trigger.sourceWorkflowId) {
      const source = await this.deps.workflows.findById(
        trigger.organizationId, trigger.sourceWorkflowId);
      if (!source || source.ownerId !== trigger.ownerId) {
        return { ok: false, reason: 'Trigger owner does not own the source workflow' };
      }
    }
    return { ok: true, ownerRole: membership.role };
  }
  private async disableNonCompliant(trigger: WorkflowTriggerRecord, reason: string) {
    await this.deps.triggers.update(trigger.organizationId, trigger.id, {
      enabled: false, nextRunAt: undefined, lastStatus: 'dead_letter', lastError: reason,
    }).catch(() => undefined);
  }
  private async assertCompliant(trigger: WorkflowTriggerRecord): Promise<Role> {
    const c = await this.compliance(trigger);
    if (!c.ok) {
      await this.disableNonCompliant(trigger, c.reason);
      throw new ApiError(409, API_ERROR_CODES.CONFLICT,
        `Trigger disabled: ${c.reason}. Recreate it under current ownership.`);
    }
    return c.ownerRole;
  }

  /* --------------------------------------------------------- firing */
  /** Manual fire (any trigger type may be test-fired by its owner/admin). */
  async fire(
    organizationId: string, id: string, userId: string, role: Role,
    input: { input?: string; idempotencyKey?: string },
  ): Promise<TriggerJob> {
    const trigger = await this.requireTrigger(organizationId, id);
    this.assertCanModify(trigger, userId, role);
    // Reject before enqueueing: a queued manual job on a disabled
    // trigger would only dead-letter at claim time, so a 202 would
    // promise a run that can never happen. (Jobs enqueued while
    // enabled and claimed after a disable still dead-letter there.)
    if (!trigger.enabled) {
      throw new ApiError(409, API_ERROR_CODES.CONFLICT,
        'Trigger is disabled; enable it before firing.');
    }
    await this.assertCompliant(trigger);
    const { job } = await this.enqueue(trigger, {
      source: 'manual', actorId: userId,
      input: input.input ?? trigger.input,
      idempotencyKey: input.idempotencyKey
        ? `manual:${trigger.id}:${input.idempotencyKey}`
        : `manual:${trigger.id}:${randomBytes(12).toString('base64url')}`,
    });
    return toJobSummary(job);
  }

  private async enqueue(
    trigger: WorkflowTriggerRecord,
    opts: { source: TriggerJobRecord['source']; input: string; idempotencyKey: string; eventId?: string; actorId?: string },
  ): Promise<{ job: TriggerJobRecord; created: boolean }> {
    return this.deps.jobs.createIdempotent({
      organizationId: trigger.organizationId, triggerId: trigger.id,
      workflowId: trigger.workflowId, ownerId: trigger.ownerId, actorId: opts.actorId,
      status: 'queued', source: opts.source,
      input: opts.input.slice(0, 8000),
      attempts: 0, maxAttempts: trigger.maxAttempts,
      runAt: this.now(), eventId: opts.eventId,
      idempotencyKey: opts.idempotencyKey,
    });
  }

  /**
   * Webhook receive path. The token locates the trigger; the HMAC
   * signature over the RAW body authenticates the sender. No outbound
   * request is ever made from webhook input (no SSRF surface), and the
   * run is owned by the trigger owner inside its organization — a
   * webhook can never act as another tenant or user.
   */
  async receiveWebhook(
    token: string, rawBody: Buffer, signatureHeader: string | undefined,
    idempotencyHeader: string | undefined, body: unknown,
  ): Promise<{ job: TriggerJob; duplicate: boolean }> {
    const trigger = await this.deps.triggers.findByWebhookTokenHash(sha256Hex(token));
    // Unknown token and bad signature look identical from outside.
    if (!trigger || trigger.type !== 'webhook' || !trigger.webhookSecretCipher) {
      throw ApiError.notFound('Webhook not found');
    }
    let decrypted: ReturnType<TriggerService['decryptSecret']>;
    try {
      decrypted = this.decryptSecret(trigger.webhookSecretCipher);
    } catch (err) {
      // Same 404 as an unknown token outside; inside, a safe warning
      // (version/keyId only — never the cipher, secret or key material)
      // so a missing previous key is diagnosable during rotation.
      this.deps.logger?.warn({
        triggerId: trigger.id, organizationId: trigger.organizationId,
        cipherVersion: err instanceof SecretDecryptError ? err.version : 'unknown',
        keyId: err instanceof SecretDecryptError ? err.keyId : undefined,
      }, 'webhook secret decryption failed; a keyring entry may be missing');
      throw ApiError.notFound('Webhook not found');
    }
    const expected = `sha256=${createHmac('sha256', decrypted.secret).update(rawBody).digest('hex')}`;
    const provided = signatureHeader ?? '';
    const a = Buffer.from(expected);
    const b = Buffer.from(provided);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new ApiError(401, API_ERROR_CODES.UNAUTHORIZED, 'Invalid webhook signature');
    }
    if (decrypted.needsRewrap) {
      // Lazy re-wrap onto the current key, only after the signature
      // proved the sender knows the secret (an unauthenticated caller
      // must not cause writes). CAS on the old cipher: if a secret
      // rotation landed concurrently, the re-wrap loses silently
      // instead of resurrecting the old secret. Any failure is logged
      // and swallowed — it must never fail a valid delivery; the next
      // delivery retries the re-wrap.
      try {
        const replaced = await this.deps.triggers.replaceWebhookSecretCipher(
          trigger.organizationId, trigger.id, trigger.webhookSecretCipher,
          this.encryptSecret(decrypted.secret));
        if (!replaced) {
          this.deps.logger?.info?.({
            triggerId: trigger.id, organizationId: trigger.organizationId,
            cipherVersion: decrypted.version, keyId: decrypted.keyId,
          }, 'webhook secret re-wrap skipped: cipher changed concurrently');
        }
      } catch {
        this.deps.logger?.warn({
          triggerId: trigger.id, organizationId: trigger.organizationId,
          cipherVersion: decrypted.version, keyId: decrypted.keyId,
        }, 'webhook secret re-wrap failed; delivery continues, will retry on next delivery');
      }
    }
    if (!trigger.enabled) {
      throw new ApiError(409, API_ERROR_CODES.CONFLICT, 'Webhook trigger is disabled');
    }
    const webhookCompliance = await this.compliance(trigger);
    if (!webhookCompliance.ok) {
      await this.disableNonCompliant(trigger, webhookCompliance.reason);
      throw new ApiError(409, API_ERROR_CODES.CONFLICT, 'Webhook trigger is disabled');
    }
    const record = (body && typeof body === 'object' && !Array.isArray(body))
      ? body as Record<string, unknown> : {};
    const input = typeof record.input === 'string'
      ? record.input
      : JSON.stringify(record).slice(0, 8000);
    const key = idempotencyHeader?.trim()
      || (typeof record.idempotencyKey === 'string' ? record.idempotencyKey : '')
      || sha256Hex(rawBody);
    const { job, created } = await this.enqueue(trigger, {
      source: 'webhook', input,
      idempotencyKey: `webhook:${trigger.id}:${key.slice(0, 128)}`,
    });
    return { job: toJobSummary(job), duplicate: !created };
  }

  /* ---------------------------------------------------- event system */
  /**
   * Event dispatcher: records the event in its organization, matches
   * enabled event triggers of that organization only, and enqueues one
   * idempotent job per matched trigger. Internal workflow.* events and
   * external integration events (POST /events) share this path; there is
   * no dependency back into the workflow runtime beyond startRun.
   */
  async dispatchEvent(
    organizationId: string,
    input: {
      type: string; payload: Record<string, unknown>;
      sourceWorkflowId?: string; idempotencyKey?: string;
      /** Trusted actor from server auth ('system' internal only); never
       *  taken from a client payload. */
      actorId?: string; actorRole?: Role;
    },
  ): Promise<TriggerEventRecord> {
    const actorId = input.actorId ?? 'system';
    // Pre-PR3 events were keyed `event:<key>` (org-scoped, no actor in
    // the key). Honour such a row only for its original actor: returning
    // or resuming it for anyone else would leak its payload/job ids and
    // could fan it out as 'system' to other users' triggers. Rows from
    // before actorId existed are unverifiable for external events, so
    // they are neither returned nor resumed — the caller proceeds as a
    // fresh actor-scoped event under their own authorization. The one
    // exception is an actorless workflow.* row with a source workflow:
    // external callers can never create those, so its original actor
    // can only be the internal system actor.
    if (input.idempotencyKey) {
      const legacy = await this.deps.events.findByIdempotencyKey(
        organizationId, `event:${input.idempotencyKey}`);
      const legacyActorMatches = legacy !== null && (
        legacy.actorId === actorId
        || (legacy.actorId === undefined && actorId === 'system'
          && legacy.type.startsWith('workflow.')
          && legacy.sourceWorkflowId !== undefined));
      if (legacy && legacyActorMatches) {
        if (legacy.status !== 'pending' && legacy.status !== 'failed') {
          return toEventSummary(legacy);
        }
        return this.fanOutEvent(legacy, input.actorRole);
      }
    }
    // The actor-scoped key can still collide with a pre-PR3 row: a
    // legacy client key of `<userId>:<key>` was stored as
    // `event:<userId>:<key>`, exactly the actor-scoped form for that
    // user. Never return or resume a row whose recorded actor is not
    // the caller (actorless rows included) — that would leak its
    // payload/job ids. On such a collision, fall through to a
    // versioned namespace; planted legacy rows persist, so retries
    // deterministically reach the same namespace.
    for (let version = 1; ; version += 1) {
      const { event, created } = await this.deps.events.createIdempotent({
        organizationId, type: input.type,
        payload: boundPayload(input.payload),
        sourceWorkflowId: input.sourceWorkflowId, actorId,
        // Pending until fan-out completes: if the process dies or the
        // fan-out fails partway, an idempotent retry resumes it instead
        // of returning a half-dispatched event as final.
        status: 'pending', matchedTriggerIds: [], jobIds: [],
        idempotencyKey: input.idempotencyKey
          ? (version === 1
            ? `event:${actorId}:${input.idempotencyKey}`
            : `event:v${version}:${actorId}:${input.idempotencyKey}`)
          : undefined,
      });
      if (!created && event.actorId !== actorId) {
        if (version >= 9) {
          throw new ApiError(409, API_ERROR_CODES.CONFLICT,
            'Idempotency key collides with existing events; use a new key');
        }
        continue;
      }
      if (!created && event.status !== 'pending' && event.status !== 'failed') {
        return toEventSummary(event);
      }
      return this.fanOutEvent(event, input.actorRole);
    }
  }

  /**
   * Fan an event out to its matched triggers, resumably. The matched
   * trigger set is persisted before any job is enqueued and each job id
   * is unioned into the record as it is created, so a crash/failure at
   * any point leaves recoverable state: a retry claims the event again
   * (claim lease), re-enqueues per trigger under the same idempotency
   * key (existing jobs return as-is, never duplicated) and completes
   * the remainder. The stored event — not the retry's payload — is
   * authoritative for type/source/payload.
   */
  private async fanOutEvent(
    event: TriggerEventRecordInternal, actorRole?: Role,
  ): Promise<TriggerEventRecord> {
    const organizationId = event.organizationId;
    const token = randomBytes(16).toString('base64url');
    const now = this.now();
    const claimed = await this.deps.events.claimFanout(
      organizationId, event.id, token, now, new Date(now.getTime() + 2 * 60_000));
    // Another worker is fanning this event out right now; report the
    // current durable state rather than racing it.
    if (!claimed) return toEventSummary(event);
    // Never treat an actorless row as 'system' unless it is an internal
    // workflow.* event (the only kind external callers cannot create).
    // An unverifiable legacy external event fails closed: no matching,
    // no jobs, and it is not resumable into other users' triggers.
    if (claimed.actorId === undefined
      && !(claimed.type.startsWith('workflow.')
        && claimed.sourceWorkflowId !== undefined)) {
      const done = await this.deps.events.finishFanout(
        organizationId, event.id, token, 'failed',
        'Legacy event has no verifiable actor; not dispatched');
      return toEventSummary(done ?? claimed);
    }
    try {
      let matchedIds = claimed.matchedTriggerIds;
      if (matchedIds.length === 0) {
        const candidates = await this.deps.triggers
          .listEventTriggers(organizationId, claimed.type);
        const actorId = claimed.actorId ?? 'system';
        const matched: WorkflowTriggerRecord[] = [];
        for (const t of candidates) {
          if (t.workflowId === claimed.sourceWorkflowId) continue;
          if (t.sourceWorkflowId && t.sourceWorkflowId !== claimed.sourceWorkflowId) continue;
          // External actors only fire triggers they own (or any, as
          // admin). An unauthorized event simply does not match — it
          // never disables the valid trigger (remote-disable guard).
          if (actorId !== 'system' && t.ownerId !== actorId
            && !(actorRole && hasRoleAtLeast(actorRole, 'admin'))) continue;
          if (actorId === 'system' && claimed.sourceWorkflowId) {
            const source = await this.deps.workflows.findById(
              organizationId, claimed.sourceWorkflowId);
            const target = await this.deps.workflows.findById(organizationId, t.workflowId);
            const ownerMembership = await this.membershipOf(organizationId, t.ownerId);
            const ownerIsAdmin = ownerMembership
              ? hasRoleAtLeast(ownerMembership.role, 'admin') : false;
            // Legacy unfiltered: narrow to sources the trigger owner
            // owns (or all, for an admin-owned trigger).
            if (!t.sourceWorkflowId && !ownerIsAdmin
              && source?.ownerId !== t.ownerId) continue;
            // Cross-owner chain needs an admin intermediary trigger.
            if (source && target && source.ownerId !== target.ownerId
              && !ownerIsAdmin) continue;
          }
          matched.push(t);
        }
        matchedIds = matched.map((t) => t.id);
        if (matchedIds.length > 0) {
          await this.deps.events.addFanoutProgress(
            organizationId, event.id, matchedIds, []);
        }
      }
      if (matchedIds.length === 0) {
        const done = await this.deps.events.finishFanout(
          organizationId, event.id, token, 'no_matching_triggers');
        return toEventSummary(done ?? claimed);
      }
      for (const triggerId of matchedIds) {
        // A trigger deleted since matching takes its jobs with it; there
        // is nothing left to enqueue for it.
        const trigger = await this.deps.triggers.findById(organizationId, triggerId);
        if (!trigger) continue;
        const payloadInput = typeof claimed.payload.input === 'string'
          ? claimed.payload.input
          : trigger.input || JSON.stringify(claimed.payload).slice(0, 8000);
        const { job } = await this.enqueue(trigger, {
          source: 'event', input: payloadInput, eventId: event.id,
          actorId: claimed.actorId ?? 'system',
          idempotencyKey: `event:${event.id}:${trigger.id}`,
        });
        await this.deps.events.addFanoutProgress(
          organizationId, event.id, [], [job.id]);
      }
      const done = await this.deps.events.finishFanout(
        organizationId, event.id, token, 'processed');
      return toEventSummary(done ?? claimed);
    } catch (err) {
      const message = (err instanceof Error ? err.message : 'Event dispatch failed')
        .slice(0, 1000);
      // finishFanout clears the claim, so the next idempotent retry
      // resumes from the persisted matched/job progress.
      const updated = await this.deps.events.finishFanout(
        organizationId, event.id, token, 'failed', message).catch(() => null);
      return toEventSummary(updated ?? { ...claimed, status: 'failed', error: message });
    }
  }

  /** Internal events from the workflow runtime (no circular dependency:
   *  the runtime only calls this callback). Self-trigger loops are
   *  prevented by source-workflow matching plus skip_if_running. */
  onExecutionTerminal(execution: WorkflowExecutionRecord): void {
    const type = execution.status === 'completed'
      ? 'workflow.completed'
      : execution.status === 'failed' ? 'workflow.failed' : 'workflow.cancelled';
    void this.dispatchEvent(execution.organizationId, {
      actorId: 'system',
      type,
      sourceWorkflowId: execution.workflowId,
      idempotencyKey: `execution:${execution.id}:${execution.status}`,
      payload: {
        executionId: execution.id, workflowId: execution.workflowId,
        status: execution.status,
        input: typeof execution.output === 'string'
          ? execution.output.slice(0, 8000) : '',
      },
    }).catch(() => undefined);
  }

  async listEvents(
    organizationId: string, page: number, limit: number,
    userId?: string, role?: Role,
  ): Promise<Paginated<TriggerEventRecord>> {
    const { items, total } = await this.deps.events.list(organizationId, page, limit);
    const isAdmin = role ? hasRoleAtLeast(role, 'admin') : false;
    const out: TriggerEventRecord[] = [];
    for (const e of items) {
      const summary = toEventSummary(e);
      if (userId && !isAdmin) {
        const ownedMatched: string[] = [];
        for (const tid of e.matchedTriggerIds) {
          const t = await this.deps.triggers.findById(organizationId, tid);
          if (t?.ownerId === userId) ownedMatched.push(tid);
        }
        summary.matchedTriggerIds = ownedMatched;
        if (e.actorId !== userId && ownedMatched.length === 0) {
          summary.payload = {};
          summary.jobIds = [];
        }
      }
      out.push(summary);
    }
    return paginate(out, page, limit, total);
  }

  /* ------------------------------------------------------------ jobs */
  async listJobs(
    organizationId: string, triggerId: string, page: number, limit: number,
    userId?: string, role?: Role,
  ): Promise<Paginated<TriggerJob>> {
    const trigger = await this.requireTrigger(organizationId, triggerId);
    if (userId) this.assertCanModify(trigger, userId, role ?? 'member');
    const { items, total } = await this.deps.jobs
      .listForTrigger(organizationId, triggerId, page, limit);
    return paginate(items.map(toJobSummary), page, limit, total);
  }

  /** Re-queue a dead-letter/failed/skipped/cancelled job (owner/admin).
   *  Sensitive steps in the new run still require fresh approval. */
  async retryJob(
    organizationId: string, jobId: string, userId: string, role: Role,
  ): Promise<TriggerJob> {
    const job = await this.deps.jobs.findById(organizationId, jobId);
    if (!job) throw ApiError.notFound('Trigger job not found');
    const trigger = await this.requireTrigger(organizationId, job.triggerId);
    this.assertCanModify(trigger, userId, role);
    // Reject before re-queueing, like manual fire: a retried job on a
    // disabled trigger would only dead-letter at claim time, so a 202
    // would promise a run that can never happen. The job stays in its
    // finished state and can be retried once the trigger is enabled.
    if (!trigger.enabled) {
      throw new ApiError(409, API_ERROR_CODES.CONFLICT,
        'Trigger is disabled; enable it before retrying.');
    }
    await this.assertCompliant(trigger);
    if (!['dead_letter', 'failed', 'skipped', 'cancelled'].includes(job.status)) {
      throw new ApiError(409, API_ERROR_CODES.CONFLICT,
        'Only a finished unsuccessful job can be retried.');
    }
    // A pre-PR3 event job has no verifiable actor; an authorized retry
    // must not adopt it into dispatchability. Reject before re-queueing
    // instead of returning success for a job that would dead-letter.
    if (job.source === 'event' && !job.actorId) {
      throw new ApiError(409, API_ERROR_CODES.CONFLICT,
        'Legacy event job has no verifiable actor and cannot be retried.');
    }
    const updated = await this.deps.jobs.update(organizationId, jobId, {
      status: 'queued', attempts: 0, runAt: this.now(),
      leaseUntil: undefined, lastError: undefined, finishedAt: undefined,
      // An authorized retry (trigger owner/admin, checked above) adopts
      // an event job whose original actor may since have lost the
      // permission that made it dispatchable. Without this the retry
      // would return success and then dead-letter at the execution
      // point on the stale actor. The new actor is still revalidated
      // at dispatch, so a later revocation still fails closed. System
      // (internal workflow.*) jobs keep their system actor.
      ...(job.source === 'event' && job.actorId !== 'system'
        ? { actorId: userId } : {}),
    });
    return toJobSummary(updated ?? job);
  }

  async cancelJob(
    organizationId: string, jobId: string, userId: string, role: Role,
  ): Promise<TriggerJob> {
    const job = await this.deps.jobs.findById(organizationId, jobId);
    if (!job) throw ApiError.notFound('Trigger job not found');
    const trigger = await this.requireTrigger(organizationId, job.triggerId);
    this.assertCanModify(trigger, userId, role);
    if (job.status !== 'queued') {
      throw new ApiError(409, API_ERROR_CODES.CONFLICT,
        'Only a queued job can be cancelled; cancel the execution itself once running.');
    }
    // Conditional on still-queued: if a worker claimed the job after the
    // read above, cancellation loses the race and must say so instead of
    // reporting success while the execution runs.
    const updated = await this.deps.jobs.cancelIfQueued(
      organizationId, jobId, this.now());
    if (!updated) {
      throw new ApiError(409, API_ERROR_CODES.CONFLICT,
        'Job was claimed by a worker and is no longer queued; cancel the execution itself.');
    }
    return toJobSummary(updated);
  }

  /* ------------------------------------------- scheduler + worker */
  start(pollMs: number): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined);
    }, pollMs);
    this.timer.unref?.();
    void this.tick().catch(() => undefined);
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * One scheduler+worker pass. Safe to run concurrently from several
   * processes: schedule occurrences are claimed by conditional advance
   * and jobs by atomic lease claim. A tick failure (e.g. Mongo briefly
   * unavailable) leaves durable state untouched; the next tick recovers.
   */
  async tick(): Promise<{ schedulesFired: number; jobsProcessed: number }> {
    if (this.ticking) return { schedulesFired: 0, jobsProcessed: 0 };
    this.ticking = true;
    try {
      const schedulesFired = await this.fireDueSchedules();
      let jobsProcessed = 0;
      // Bounded concurrency per process; each claim is atomic globally.
      for (;;) {
        const batch: TriggerJobRecord[] = [];
        for (let i = 0; i < this.deps.concurrency; i += 1) {
          const now = this.now();
          const job = await this.deps.jobs.claimNextDue(
            now, new Date(now.getTime() + 5 * 60_000));
          if (!job) break;
          batch.push(job);
        }
        if (batch.length === 0) break;
        await Promise.all(batch.map((job) => this.processJob(job)));
        jobsProcessed += batch.length;
      }
      return { schedulesFired, jobsProcessed };
    } finally {
      this.ticking = false;
    }
  }

  private async fireDueSchedules(): Promise<number> {
    const now = this.now();
    const due = await this.deps.triggers.listDueSchedules(now, 100);
    let fired = 0;
    for (const trigger of due) {
      if (!trigger.nextRunAt || !trigger.cronExpression || !trigger.timeZone) continue;
      const scheduledFor = trigger.nextRunAt;
      // Enqueue first (idempotent on the occurrence), then claim-advance.
      // Crash between the two: next tick re-enqueues the same key (no
      // duplicate) and advances. Concurrent instance: same key, one job.
      const { created } = await this.enqueue(trigger, {
        source: 'schedule', input: trigger.input,
        idempotencyKey: `schedule:${trigger.id}:${scheduledFor.toISOString()}`,
      });
      let nextRunAt: Date;
      try {
        nextRunAt = nextCronOccurrence(
          parseCron(trigger.cronExpression), trigger.timeZone, now);
      } catch {
        nextRunAt = new Date(now.getTime() + 3600_000);
      }
      const claimed = await this.deps.triggers.claimScheduleOccurrence(
        trigger.organizationId, trigger.id, scheduledFor,
        { nextRunAt, lastRunAt: scheduledFor });
      if (claimed && created) fired += 1;
    }
    return fired;
  }

  private async processJob(job: TriggerJobRecord): Promise<void> {
    const now = this.now();
    let reservationToken: string | undefined;
    try {
      const trigger = await this.deps.triggers.findById(job.organizationId, job.triggerId);
      if (!trigger) throw new Error('Trigger no longer exists');
      if (job.workflowId !== trigger.workflowId || job.ownerId !== trigger.ownerId) {
        await this.finishJob(job, 'dead_letter', 'Job does not match its trigger');
        return;
      }
      if (!trigger.enabled) {
        await this.finishJob(job, 'dead_letter', 'Trigger is disabled');
        return;
      }
      // A pre-PR3 event job carries no actorId, so the sender who caused
      // it can no longer be verified against this trigger. Dead-letter
      // it instead of dispatching as the trigger owner. Schedule and
      // webhook jobs legitimately have no actor (their authority is the
      // trigger itself / its signed secret) and are unaffected; the
      // valid trigger is never disabled by this.
      if (job.source === 'event' && !job.actorId) {
        await this.finishJob(job, 'dead_letter',
          'Legacy event job has no verifiable actor; not dispatched');
        return;
      }
      await this.deps.onBeforeDispatch?.(job);
      // Execution-point revalidation (race guard): membership, role and
      // ownership are re-read immediately before dispatch, so a
      // revocation after enqueue/claim cannot execute. Trigger-own
      // non-compliance dead-letters AND disables; an unauthorized actor
      // dead-letters only the job, never the valid trigger.
      const compliance = await this.compliance(trigger);
      if (!compliance.ok) {
        await this.disableNonCompliant(trigger, compliance.reason);
        await this.finishJob(job, 'dead_letter', compliance.reason);
        return;
      }
      if (job.actorId && job.actorId !== 'system' && job.actorId !== trigger.ownerId) {
        const actorMembership = await this.membershipOf(job.organizationId, job.actorId);
        if (!actorMembership || !hasRoleAtLeast(actorMembership.role, 'admin')) {
          await this.finishJob(job, 'dead_letter', 'Event actor is not authorized for this trigger');
          return;
        }
      }
      const ownerRole = compliance.ownerRole;
      if (trigger.concurrencyPolicy === 'skip_if_running') {
        // Atomic per-workflow reservation across workers: without it, a
        // batch of jobs for one workflow would all count zero active
        // executions before any of them creates one, and all would
        // start. The reservation serializes check + start; it is
        // released in finally (success, skip or failure) and its lease
        // (matching the job lease) makes a dead holder reclaimable.
        // Once startRun returns, the queued execution itself is the
        // active record later jobs observe.
        reservationToken = randomBytes(16).toString('base64url');
        const reservation = await this.deps.workflows.tryAcquireRunReservation(
          job.organizationId, job.workflowId, reservationToken,
          now, new Date(now.getTime() + 5 * 60_000));
        if (reservation === 'missing') {
          reservationToken = undefined;
          throw new Error('Workflow no longer exists');
        }
        if (reservation === 'held') {
          reservationToken = undefined;
          await this.finishJob(job, 'skipped',
            'Skipped: another dispatch of this workflow is already starting.');
          return;
        }
        const active = await this.deps.executions
          .countActiveForWorkflow(job.organizationId, job.workflowId);
        if (active > 0) {
          await this.finishJob(job, 'skipped',
            'Skipped: a previous execution of this workflow is still active.');
          return;
        }
      }
      // Dispatch into the existing runtime as the trigger owner. Human
      // approval and sensitive-tool approval apply unchanged.
      const execution = await this.deps.workflowService.startRun(
        job.organizationId, job.workflowId, job.ownerId, ownerRole,
        { input: job.input, idempotencyKey: `trigger-job:${job.id}`.slice(0, 128) });
      await this.deps.jobs.update(job.organizationId, job.id, {
        status: 'succeeded', executionId: execution.id,
        leaseUntil: undefined, lastError: undefined, finishedAt: this.now(),
      });
      await this.deps.triggers.update(job.organizationId, job.triggerId, {
        lastRunAt: now, lastStatus: 'succeeded', lastError: undefined,
      }).catch(() => undefined);
    } catch (err) {
      const message = (err instanceof Error ? err.message : 'Dispatch failed').slice(0, 1000);
      if (job.attempts >= job.maxAttempts) {
        await this.finishJob(job, 'dead_letter', message);
      } else {
        const backoff = Math.min(
          this.deps.retryBaseMs * 2 ** (job.attempts - 1), 3600_000);
        await this.deps.jobs.update(job.organizationId, job.id, {
          status: 'queued', runAt: new Date(this.now().getTime() + backoff),
          leaseUntil: undefined, lastError: message,
        }).catch(() => undefined);
        await this.deps.triggers.update(job.organizationId, job.triggerId, {
          lastStatus: 'failed', lastError: message,
        }).catch(() => undefined);
      }
    } finally {
      if (reservationToken) {
        await this.deps.workflows.releaseRunReservation(
          job.organizationId, job.workflowId, reservationToken).catch(() => undefined);
      }
    }
  }

  private async finishJob(
    job: TriggerJobRecord, status: 'skipped' | 'dead_letter', message: string,
  ): Promise<void> {
    await this.deps.jobs.update(job.organizationId, job.id, {
      status, leaseUntil: undefined, lastError: message, finishedAt: this.now(),
    }).catch(() => undefined);
    await this.deps.triggers.update(job.organizationId, job.triggerId, {
      lastRunAt: this.now(), lastStatus: status, lastError: message,
    }).catch(() => undefined);
  }

  /** Workflow deleted: ALL its triggers and jobs go with it, with no
   *  page limit — a leftover enabled schedule would otherwise keep
   *  enqueueing jobs for a deleted workflow forever. Jobs are swept
   *  again after the triggers so a firing that raced the deletion is
   *  removed too. */
  async deleteByWorkflow(organizationId: string, workflowId: string): Promise<void> {
    await this.deps.jobs.deleteByWorkflow(organizationId, workflowId);
    await this.deps.triggers.deleteByWorkflow(organizationId, workflowId);
    await this.deps.jobs.deleteByWorkflow(organizationId, workflowId);
  }
}

function boundPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const serialized = JSON.stringify(payload);
  if (serialized.length <= 16000) return payload;
  return { truncated: true, preview: serialized.slice(0, 16000) };
}
