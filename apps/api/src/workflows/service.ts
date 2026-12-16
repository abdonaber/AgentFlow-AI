import { randomUUID } from 'node:crypto';
import {
  Command, PersistentCheckpointSaver, compileWorkflowGraph, interruptWorkflow, isWorkflowInterrupt,
  type CheckpointStorage, type WorkflowGraphState,
} from '@agentflow/ai';
import {
  API_ERROR_CODES, hasRoleAtLeast, paginate, validateWorkflowDefinition,
  type CreateWorkflowInput, type Paginated, type Role, type RunWorkflowInput,
  type UpdateWorkflowInput, type Workflow, type WorkflowDefinition,
  type WorkflowExecution, type WorkflowPendingApproval, type WorkflowStep,
  type WorkflowStepRun, type WorkflowValidationIssue,
} from '@agentflow/shared';
import { isSupportedModel, SUPPORTED_MODELS } from '@agentflow/ai';
import type { AgentRuntime, ProviderFactory } from '../agents/runtime.js';
import { mapProviderSetupError } from '../agents/runtime.js';
import { ApiError } from '../errors.js';
import { containsSecret, hitsToSources, type KnowledgeService, type MemoryService } from '../knowledge/service.js';
import type {
  AgentRecord, AgentRepository, ConversationRepository, KnowledgeBaseRepository,
  WorkflowApprovalRecord, WorkflowExecutionRecord, WorkflowExecutionRepository,
  WorkflowRecord, WorkflowRepository,
} from '../repositories.js';
import { redactForLog, ToolError } from '../tools/registry.js';
import { makeTaintSource, type TaintSource, type TaintSourceKind } from '../tools/egress.js';
import type { ToolsService } from '../tools/service.js';

/**
 * Phase 5 workflow automation.
 *
 * A saved definition is compiled into a real LangGraph StateGraph
 * (@agentflow/ai compileWorkflowGraph) whose nodes execute through the
 * existing Agent Runtime, tools registry, RAG and memory services — no
 * parallel runtime. Human approval (and sensitive tool calls) pause the
 * graph with LangGraph interrupt(); the checkpoint is persisted in
 * MongoDB through PersistentCheckpointSaver, so approve/reject resumes
 * from the exact pause point even after a service restart.
 *
 * Bounds: definitions are validated DAGs (<= 50 steps, no cycles), each
 * step has a timeout, each execution has a deadline (approval waits
 * excluded), and LangGraph recursionLimit caps total node visits.
 * Sensitive tools are never auto-retried: a failed/ambiguous sensitive
 * call fails the step and needs a fresh run with fresh approval.
 */

export interface WorkflowServiceDeps {
  workflows: WorkflowRepository;
  executions: WorkflowExecutionRepository;
  checkpoints: CheckpointStorage;
  agents: AgentRepository;
  conversations: ConversationRepository;
  runtime: AgentRuntime;
  providerFactory: ProviderFactory;
  llmTimeoutMs: number;
  tools?: ToolsService;
  memory?: MemoryService;
  knowledge?: KnowledgeService;
  knowledgeBases?: KnowledgeBaseRepository;
  limits: { stepTimeoutMs: number; executionTimeoutMs: number; approvalTtlMs: number };
  /** Phase 6: notified once when an execution reaches a terminal state
   *  (event dispatcher hook; must not throw into the runtime). */
  onExecutionTerminal?: (execution: WorkflowExecutionRecord) => void;
  /** Phase 6: notified after a workflow is deleted (trigger cleanup). */
  onWorkflowDeleted?: (organizationId: string, workflowId: string) => Promise<void> | void;
}

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
/** Drive lease: renewed by heartbeat while a process drives an
 *  execution. Expiry means the driver died — recovery fails the
 *  execution closed (decision preserved, siblings cancelled) rather
 *  than resuming it a second time or leaving it running forever. */
const RUN_LEASE_MS = 30_000;
const RUN_HEARTBEAT_MS = 10_000;
/** Tools that need a real agent context (attached KBs / per-agent memory). */
const AGENT_CONTEXT_TOOLS = new Set(['knowledge_search', 'memory_search']);

export const toWorkflowSummary = (w: WorkflowRecord): Workflow => ({
  id: w.id, organizationId: w.organizationId, ownerId: w.ownerId,
  name: w.name, description: w.description, definition: w.definition,
  createdAt: w.createdAt.toISOString(), updatedAt: w.updatedAt.toISOString(),
});
/** Public view of approvals: whitelisted fields only, so internal
 *  interrupt/checkpoint ids (or any future internal field) never leak.
 *  A pre-PR2 execution has only the single legacy `pendingApproval`
 *  (stored without id/status and without an interrupt binding): surface
 *  it as one pending legacy approval under a synthetic public id so it
 *  is visible and actionable instead of stuck/invisible, while a
 *  decision still fails closed (see decideApproval) — it can never
 *  resume the graph. */
const publicApproval = (a: WorkflowPendingApproval): WorkflowPendingApproval => ({
  id: a.id, stepId: a.stepId, kind: a.kind, message: a.message,
  toolName: a.toolName, args: a.args, requestedAt: a.requestedAt,
  expiresAt: a.expiresAt, status: a.status, decision: a.decision,
  decidedBy: a.decidedBy, decidedAt: a.decidedAt, legacy: a.legacy,
});
const publicApprovals = (e: WorkflowExecutionRecord): WorkflowPendingApproval[] => {
  if (e.approvals?.length) return e.approvals.map(publicApproval);
  if (e.status === 'waiting_approval' && e.pendingApproval) {
    const legacy = e.pendingApproval;
    return [publicApproval({
      id: 'legacy',
      stepId: legacy.stepId ?? '',
      kind: legacy.kind ?? 'human_approval',
      message: legacy.message ?? 'Approval required to continue.',
      toolName: legacy.toolName,
      args: legacy.args,
      requestedAt: legacy.requestedAt ?? e.createdAt.toISOString(),
      expiresAt: legacy.expiresAt ?? legacy.requestedAt ?? e.createdAt.toISOString(),
      status: 'pending',
      legacy: true,
    })];
  }
  return [];
};
export const toExecutionSummary = (e: WorkflowExecutionRecord): WorkflowExecution => ({
  id: e.id, organizationId: e.organizationId, workflowId: e.workflowId,
  workflowName: e.workflowName, ownerId: e.ownerId, status: e.status,
  input: e.input, output: e.output, error: e.error, stepRuns: e.stepRuns,
  pendingApprovals: publicApprovals(e),
  pendingApproval: e.status === 'waiting_approval'
    ? publicApprovals(e).find((a) => a.status === 'pending')
    : undefined,
  rerunOf: e.rerunOf,
  createdAt: e.createdAt.toISOString(), updatedAt: e.updatedAt.toISOString(),
  startedAt: e.startedAt?.toISOString(), finishedAt: e.finishedAt?.toISOString(),
});

class WorkflowStepError extends Error {
  constructor(message: string) { super(message); this.name = 'WorkflowStepError'; }
}
class ApprovalRejectedError extends Error {
  constructor(message: string) { super(message); this.name = 'ApprovalRejectedError'; }
}

function stringifyValue(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  const record = value as Record<string, unknown>;
  // Agent/LLM outputs expose their text directly for templating.
  if (typeof record.text === 'string') return record.text;
  try { return JSON.stringify(value); } catch { return String(value); }
}

/** Render {{input}} and {{steps.<id>.output}} templates from graph state. */
export function renderTemplate(template: string, state: WorkflowGraphState): string {
  return template
    .replace(/\{\{\s*input\s*\}\}/g, state.input)
    .replace(/\{\{\s*steps\.([A-Za-z0-9_-]+)\.output\s*\}\}/g,
      (_m, stepId: string) => stringifyValue(state.outputs[stepId]));
}

function renderValue(value: unknown, state: WorkflowGraphState): unknown {
  if (typeof value === 'string') return renderTemplate(value, state);
  if (Array.isArray(value)) return value.map((v) => renderValue(v, state));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, renderValue(v, state)]));
  }
  return value;
}

/** Granular workflow taint: only input/predecessor outputs actually
 *  referenced by this step (template or incoming edge) taint it. */
function configStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(configStrings);
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).flatMap(configStrings);
  }
  return [];
}

function taintForStep(
  ctx: { execution: WorkflowExecutionRecord }, step: WorkflowStep, state: WorkflowGraphState,
): TaintSource[] {
  // Inspect raw config strings, not JSON.stringify output: JSON escapes
  // newlines as literal \n, which would hide multiline templates such as
  // "{{\n input \n}}" that renderTemplate accepts, dropping their taint.
  const configText = configStrings(step.config ?? {}).join('\n');
  const incoming = new Set(ctx.execution.definition.edges.filter((e) => e.to === step.id).map((e) => e.from));
  const sources: TaintSource[] = [];
  if (/\{\{\s*input\s*\}\}/.test(configText)) {
    sources.push(makeTaintSource('workflow_input', state.input, 'workflow_input'));
  }
  for (const [stepId, output] of Object.entries(state.outputs)) {
    if (!incoming.has(stepId) && !configText.includes(`steps.${stepId}.output`)) continue;
    const producer = ctx.execution.definition.steps.find((x) => x.id === stepId);
    const kind: TaintSourceKind = producer?.type === 'knowledge_search' ? 'knowledge'
      : producer?.type === 'memory' ? 'memory'
      : producer?.type === 'llm' || producer?.type === 'agent' ? 'llm_output' : 'tool_output';
    sources.push(makeTaintSource(kind, output, `${kind}:${stepId}`));
  }
  return sources;
}

export function evaluateCondition(step: WorkflowStep, state: WorkflowGraphState): boolean {
  const c = step.config ?? {};
  const leftTemplate = c.conditionLeft?.trim()
    ? c.conditionLeft
    : `{{steps.${lastOutputStepId(state)}.output}}`;
  const left = renderTemplate(leftTemplate, state).trim();
  const right = (c.conditionRight ?? '').trim();
  switch (c.conditionOperator) {
    case 'equals': return left === right;
    case 'not_equals': return left !== right;
    case 'contains': return left.toLowerCase().includes(right.toLowerCase());
    case 'truthy': return left !== '' && left.toLowerCase() !== 'false' && left !== '0';
    case 'falsy': return left === '' || left.toLowerCase() === 'false' || left === '0';
    case 'greater_than': return Number(left) > Number(right);
    case 'greater_or_equal': return Number(left) >= Number(right);
    case 'less_than': return Number(left) < Number(right);
    case 'less_or_equal': return Number(left) <= Number(right);
    default: return false;
  }
}
function lastOutputStepId(state: WorkflowGraphState): string {
  const keys = Object.keys(state.outputs);
  return keys[keys.length - 1] ?? '';
}

/** Bound anything persisted on an execution (inputs/outputs of steps). */
function boundForRecord(value: unknown): unknown {
  const redacted = redactForLog(value);
  const serialized = JSON.stringify(redacted ?? null);
  if (serialized.length <= 16000) return redacted;
  return { truncated: true, preview: serialized.slice(0, 16000) };
}

interface RunContext {
  execution: WorkflowExecutionRecord;
  role: Role;
  ownerId: string;
  leaseLost: boolean;
  controller: AbortController;
  deadline: number;
  /** Serializes execution-record patches: parallel branches must not
   *  overwrite each other's step-run updates from a stale snapshot. */
  patchQueue: Promise<void>;
}

export class WorkflowService {
  /** In-process cancellation handles; cancelRequested in the record also
   *  covers executions owned by another process (checked per step). */
  private readonly active = new Map<string, AbortController>();

  constructor(private readonly deps: WorkflowServiceDeps) {}

  /* ---------------------------------------------------------- CRUD */
  async list(organizationId: string, page: number, limit: number): Promise<Paginated<Workflow>> {
    const { items, total } = await this.deps.workflows.list(organizationId, page, limit);
    return paginate(items.map(toWorkflowSummary), page, limit, total);
  }

  async get(organizationId: string, id: string): Promise<Workflow> {
    return toWorkflowSummary(await this.requireWorkflow(organizationId, id));
  }

  async create(
    organizationId: string, userId: string, input: CreateWorkflowInput,
  ): Promise<Workflow> {
    await this.assertDefinitionValid(organizationId, input.definition);
    const record = await this.deps.workflows.create({
      organizationId, ownerId: userId, name: input.name,
      description: input.description, definition: input.definition,
    });
    return toWorkflowSummary(record);
  }

  async update(
    organizationId: string, id: string, userId: string, role: Role,
    input: UpdateWorkflowInput,
  ): Promise<Workflow> {
    const existing = await this.requireWorkflow(organizationId, id);
    this.assertCanModify(existing, userId, role);
    if (input.definition) await this.assertDefinitionValid(organizationId, input.definition);
    const updated = await this.deps.workflows.update(organizationId, id, input);
    return toWorkflowSummary(updated ?? existing);
  }

  async delete(
    organizationId: string, id: string, userId: string, role: Role,
  ): Promise<void> {
    const existing = await this.requireWorkflow(organizationId, id);
    this.assertCanModify(existing, userId, role);
    // Flag EVERY active execution (no page limit) before deleting records:
    // a run owned by another API process has no local controller here, so
    // cancelRequested — checked at each step — is what stops its side
    // effects; a vanished record is also treated as cancellation there.
    const executionIds = await this.deps.executions
      .requestCancellationForWorkflow(organizationId, id);
    for (const executionId of executionIds) {
      this.active.get(executionId)?.abort();
      await this.deps.checkpoints.deleteThread(executionId).catch(() => undefined);
    }
    await this.deps.executions.deleteByWorkflow(organizationId, id);
    await this.deps.workflows.delete(organizationId, id);
    await this.deps.onWorkflowDeleted?.(organizationId, id);
  }

  /** Structural + tenant-reference validation, also exposed for the builder. */
  async validate(
    organizationId: string, definition: WorkflowDefinition,
  ): Promise<WorkflowValidationIssue[]> {
    const issues = validateWorkflowDefinition(definition);
    issues.push(...await this.referenceIssues(organizationId, definition));
    return issues;
  }

  private async requireWorkflow(organizationId: string, id: string): Promise<WorkflowRecord> {
    const workflow = await this.deps.workflows.findById(organizationId, id);
    if (!workflow) throw ApiError.notFound('Workflow not found');
    return workflow;
  }

  private assertCanModify(workflow: WorkflowRecord, userId: string, role: Role): void {
    if (workflow.ownerId !== userId && !hasRoleAtLeast(role, 'admin')) {
      throw ApiError.forbidden('Only the workflow owner or an organization admin can modify it');
    }
  }

  private async assertDefinitionValid(
    organizationId: string, definition: WorkflowDefinition,
  ): Promise<void> {
    const issues = await this.validate(organizationId, definition);
    if (issues.length > 0) {
      throw new ApiError(422, API_ERROR_CODES.VALIDATION_ERROR,
        `Invalid workflow: ${issues.map((i) => i.message).join(' ')}`, { issues });
    }
  }

  /** Referenced agents/KBs/tools must exist in this tenant; no secrets may
   *  be embedded in a definition. */
  private async referenceIssues(
    organizationId: string, definition: WorkflowDefinition,
  ): Promise<WorkflowValidationIssue[]> {
    const issues: WorkflowValidationIssue[] = [];
    const serialized = JSON.stringify(definition);
    if (containsSecret(serialized)) {
      issues.push({
        code: 'secret_in_definition',
        message: 'Workflow definitions must not contain API keys or secrets; keys live in the server environment.',
      });
    }
    for (const step of definition.steps) {
      const c = step.config ?? {};
      if ((step.type === 'agent' || step.type === 'memory' || c.agentId) && c.agentId) {
        const agent = await this.deps.agents.findById(organizationId, c.agentId);
        if (!agent) {
          issues.push({
            code: 'agent_not_found', stepId: step.id,
            message: `Step "${step.name}" references an agent that does not exist in this organization.`,
          });
        }
      }
      if (step.type === 'llm' && c.provider && c.model && !isSupportedModel(c.provider, c.model)) {
        issues.push({
          code: 'unsupported_model', stepId: step.id,
          message: `Model "${c.model}" is not supported for ${c.provider}. Supported: ${SUPPORTED_MODELS[c.provider].join(', ')}`,
        });
      }
      if (step.type === 'tool' && c.toolName) {
        if (!this.deps.tools || !this.deps.tools.registry.has(c.toolName)) {
          issues.push({
            code: 'tool_unknown', stepId: step.id,
            message: `Step "${step.name}" references unknown tool "${c.toolName}".`,
          });
        } else if (AGENT_CONTEXT_TOOLS.has(c.toolName) && !c.agentId) {
          issues.push({
            code: 'tool_agent_required', stepId: step.id,
            message: `Tool step "${step.name}" (${c.toolName}) needs an agent for its knowledge/memory context.`,
          });
        }
      }
      if (step.type === 'knowledge_search' && c.knowledgeBaseIds?.length) {
        for (const kbId of c.knowledgeBaseIds) {
          const kb = this.deps.knowledgeBases
            ? await this.deps.knowledgeBases.findById(organizationId, kbId)
            : null;
          if (!kb) {
            issues.push({
              code: 'knowledge_base_not_found', stepId: step.id,
              message: `Step "${step.name}" references a knowledge base that does not exist in this organization.`,
            });
          }
        }
      }
    }
    return issues;
  }

  /* ------------------------------------------------------ executions */
  async listExecutions(
    organizationId: string, workflowId: string, userId: string, role: Role,
    page: number, limit: number,
  ): Promise<Paginated<WorkflowExecution>> {
    await this.requireWorkflow(organizationId, workflowId);
    // Non-admins see only their own runs; the owner filter must apply in
    // the repository before skip/limit and counting, or a member's runs
    // fall off an org-wide page filled by other members' executions.
    const { items, total } = await this.deps.executions.listForWorkflow(
      organizationId, workflowId, page, limit,
      hasRoleAtLeast(role, 'admin') ? undefined : userId,
    );
    return paginate(items.map(toExecutionSummary), page, limit, total);
  }

  async getExecution(
    organizationId: string, executionId: string, userId: string, role: Role,
  ): Promise<WorkflowExecution> {
    return toExecutionSummary(await this.requireExecution(organizationId, executionId, userId, role));
  }

  private async requireExecution(
    organizationId: string, executionId: string, userId: string, role: Role,
  ): Promise<WorkflowExecutionRecord> {
    const execution = await this.deps.executions.findById(organizationId, executionId);
    // Owner or org admin only; other tenants/users read as missing.
    if (!execution || (execution.ownerId !== userId && !hasRoleAtLeast(role, 'admin'))) {
      throw ApiError.notFound('Workflow execution not found');
    }
    return execution;
  }

  /**
   * Create an execution and start it in the background (the monitor/SSE
   * follows progress). Idempotency: the same key returns the existing
   * execution instead of starting a duplicate run.
   */
  async startRun(
    organizationId: string, workflowId: string, userId: string, role: Role,
    input: RunWorkflowInput,
  ): Promise<WorkflowExecution> {
    const workflow = await this.requireWorkflow(organizationId, workflowId);
    await this.assertDefinitionValid(organizationId, workflow.definition);
    if (input.idempotencyKey) {
      const existing = await this.deps.executions
        .findByIdempotencyKey(organizationId, workflowId, input.idempotencyKey);
      if (existing) {
        // Same owner-or-admin rule as reading an execution: another
        // member reusing the key must not receive its input/output.
        if (existing.ownerId !== userId && !hasRoleAtLeast(role, 'admin')) {
          throw ApiError.notFound('Workflow execution not found');
        }
        return toExecutionSummary(existing);
      }
    }
    const execution = await this.deps.executions.create({
      organizationId, workflowId, ownerId: userId,
      workflowName: workflow.name, definition: workflow.definition,
      status: 'queued', input: input.input,
      stepRuns: workflow.definition.steps.map((s) => ({
        stepId: s.id, type: s.type, name: s.name, status: 'pending' as const,
      })),
      cancelRequested: false, idempotencyKey: input.idempotencyKey,
      runLeaseUntil: new Date(Date.now() + RUN_LEASE_MS),
    });
    void this.drive(execution, role, { kind: 'start' }).catch(() => undefined);
    return toExecutionSummary(execution);
  }

  /** Re-run a previous execution with the same input. Workflows that may
   *  perform sensitive/external actions need explicit confirmation, and
   *  sensitive tool calls still require fresh approval in the new run. */
  async rerun(
    organizationId: string, executionId: string, userId: string, role: Role,
    confirmSensitive: boolean,
  ): Promise<WorkflowExecution> {
    const previous = await this.requireExecution(organizationId, executionId, userId, role);
    if (!TERMINAL.has(previous.status)) {
      throw new ApiError(409, API_ERROR_CODES.CONFLICT,
        'Only a finished execution can be re-run.');
    }
    const mayBeSensitive = previous.definition.steps.some((s) =>
      s.type === 'agent' || (s.type === 'tool' && s.config?.toolName === 'http_request'));
    if (mayBeSensitive && !confirmSensitive) {
      throw new ApiError(409, API_ERROR_CODES.TOOL_APPROVAL_REQUIRED,
        'This workflow may perform sensitive or external actions. Re-running needs explicit confirmation; sensitive tool calls will still ask for approval.');
    }
    const workflow = await this.requireWorkflow(organizationId, previous.workflowId);
    const execution = await this.deps.executions.create({
      organizationId, workflowId: workflow.id, ownerId: userId,
      workflowName: workflow.name, definition: workflow.definition,
      status: 'queued', input: previous.input,
      stepRuns: workflow.definition.steps.map((s) => ({
        stepId: s.id, type: s.type, name: s.name, status: 'pending' as const,
      })),
      cancelRequested: false, rerunOf: previous.id,
      runLeaseUntil: new Date(Date.now() + RUN_LEASE_MS),
    });
    void this.drive(execution, role, { kind: 'start' }).catch(() => undefined);
    return toExecutionSummary(execution);
  }

  async cancel(
    organizationId: string, executionId: string, userId: string, role: Role,
  ): Promise<WorkflowExecution> {
    const execution = await this.requireExecution(organizationId, executionId, userId, role);
    if (TERMINAL.has(execution.status)) return toExecutionSummary(execution);
    const controller = this.active.get(execution.id);
    if (controller) {
      // Running in this process: abort for real; drive() records cancelled.
      await this.deps.executions.update(organizationId, execution.id, { cancelRequested: true });
      controller.abort();
      const after = await this.deps.executions.findById(organizationId, execution.id);
      return toExecutionSummary(after ?? execution);
    }
    // Waiting for approval (or owned by another process): mark cancelled;
    // a later approval decision finds no waiting execution to claim.
    const updated = await this.deps.executions.update(organizationId, execution.id, {
      status: 'cancelled', cancelRequested: true, pendingApproval: undefined,
      agentApproval: undefined, agentApprovals: undefined,
      runOwnerId: undefined, runLeaseUntil: undefined,
      approvals: (execution.approvals ?? []).map((a) =>
        a.status === 'pending' ? { ...a, status: 'cancelled' as const } : a),
      finishedAt: new Date(),
      stepRuns: execution.stepRuns.map((r) =>
        r.status === 'pending' || r.status === 'running' || r.status === 'waiting_approval'
          ? { ...r, status: 'cancelled' as const } : r),
    });
    return toExecutionSummary(updated ?? execution);
  }

  /**
   * Decide ONE pending approval (by its public id) and resume only that
   * interrupt: the LangGraph resume value is keyed by the internal
   * interrupt id, so parallel interrupts stay paused until each gets its
   * own decision. Single-use and atomic via claimApproval; expiry of the
   * named approval fails the execution (never an implicit decision).
   * Legacy executions (pre-PR2 single pendingApproval without an
   * interrupt binding) cannot be resumed safely and fail closed with a
   * re-run instruction instead of guessing an interrupt identity.
   */
  async decideApproval(
    organizationId: string, executionId: string, userId: string, role: Role,
    approvalId: string, decision: 'approve' | 'reject',
  ): Promise<WorkflowExecution> {
    const execution = await this.requireExecution(organizationId, executionId, userId, role);
    if (execution.status !== 'waiting_approval') {
      throw new ApiError(409, API_ERROR_CODES.CONFLICT,
        'This execution is not waiting for approval.');
    }
    const approval = (execution.approvals ?? []).find((a) => a.id === approvalId);
    if (!approval) {
      if (execution.pendingApproval && !(execution.approvals?.length)) {
        const done = await this.deps.executions.update(organizationId, execution.id, {
          status: 'failed', pendingApproval: undefined, finishedAt: new Date(),
          error: 'This approval predates independent approval tracking and cannot be '
            + 'bound safely to its interrupt. Re-run the workflow.',
        });
        if (done) {
          try { this.deps.onExecutionTerminal?.(done); } catch { /* ignore */ }
        }
        throw new ApiError(409, API_ERROR_CODES.CONFLICT,
          'Legacy approval cannot be resumed safely; re-run the workflow.');
      }
      throw new ApiError(404, API_ERROR_CODES.NOT_FOUND, 'Approval not found.');
    }
    if (approval.status !== 'pending') {
      throw new ApiError(409, API_ERROR_CODES.CONFLICT,
        'Approval was already decided.');
    }
    const now = new Date();
    if (new Date(approval.expiresAt).getTime() <= now.getTime()) {
      const done = await this.deps.executions.expireApproval(
        organizationId, execution.id, approvalId, now);
      // expireApproval is atomic: only the caller that wins the
      // transition gets a record back, so this notifies exactly once
      // (firing workflow.failed) and never duplicates the sweeper.
      if (done) {
        try { this.deps.onExecutionTerminal?.(done); } catch { /* ignore */ }
      }
      throw new ApiError(409, API_ERROR_CODES.CONFLICT, 'Approval request has expired.');
    }
    // Bind to the checkpoint the interrupt was raised on: a decision for
    // a stale checkpoint must not resume a different pause point.
    if (approval.checkpointId) {
      const latest = await this.deps.checkpoints.get(execution.id, '');
      if (!latest || latest.checkpointId !== approval.checkpointId) {
        throw new ApiError(409, API_ERROR_CODES.CONFLICT,
          'Approval checkpoint is stale; refresh and decide the current approval.');
      }
    }
    const claimed = await this.deps.executions.claimApproval(
      organizationId, execution.id, approvalId, decision, userId, now,
      new Date(now.getTime() + RUN_LEASE_MS));
    if (!claimed) {
      throw new ApiError(409, API_ERROR_CODES.CONFLICT,
        'Approval was already decided or the execution was cancelled.');
    }
    void this.drive(claimed, role, {
      kind: 'resume', interruptId: approval.interruptId, approvalId: approval.id, decision,
    }).catch(() => undefined);
    const after = await this.deps.executions.findById(organizationId, execution.id);
    return toExecutionSummary(after ?? claimed);
  }

  /**
   * Expiry sweeper: any pending approval past its TTL fails its execution
   * (fail-closed, never an implicit approve/reject), including legacy
   * approvals and approvals orphaned by a process restart. Safe to run
   * from several processes: expireApproval is an atomic conditional.
   */
  async sweepExpiredApprovals(now = new Date()): Promise<number> {
    const waiting = await this.deps.executions.listWaitingApprovals(100);
    let failed = 0;
    for (const execution of waiting) {
      const expired = (execution.approvals ?? []).find((a) =>
        a.status === 'pending' && new Date(a.expiresAt).getTime() <= now.getTime());
      if (expired) {
        const done = await this.deps.executions.expireApproval(
          execution.organizationId, execution.id, expired.id, now);
        if (done) {
          failed += 1;
          try { this.deps.onExecutionTerminal?.(done); } catch { /* ignore */ }
        }
      } else if (execution.pendingApproval && !(execution.approvals?.length)
        && new Date(execution.pendingApproval.expiresAt).getTime() <= now.getTime()) {
        const done = await this.deps.executions.update(
          execution.organizationId, execution.id, {
            status: 'failed', pendingApproval: undefined, finishedAt: now,
            error: 'Approval request expired before a decision was made.',
          });
        if (done) {
          failed += 1;
          // Same terminal notification as the tracked-approval path, so
          // workflow.failed event triggers fire for legacy expiries too.
          try { this.deps.onExecutionTerminal?.(done); } catch { /* ignore */ }
        }
      }
    }
    return failed;
  }

  /**
   * Orphan recovery (startup + periodic, multi-process safe): a
   * queued/running execution whose drive lease expired belonged to a
   * process that died — possibly after claiming an approval but
   * before/during the LangGraph resume, where re-resuming could
   * duplicate side effects. Fail it closed in one atomic transition:
   * the recorded decision is preserved, pending siblings are
   * cancelled, and the error tells the operator to re-run. A live
   * lease (another API instance still driving) is never touched.
   * Legacy lease-less executions are only recovered once untouched
   * for longer than the whole-execution deadline, so a rolling
   * deploy's old process is not failed under it.
   */
  async recoverOrphanedExecutions(now = new Date()): Promise<number> {
    const legacyBefore = new Date(
      now.getTime() - this.deps.limits.executionTimeoutMs - 60_000);
    const orphans = await this.deps.executions
      .listOrphanedExecutions(now, legacyBefore, 100);
    let recovered = 0;
    for (const execution of orphans) {
      if (this.active.has(execution.id)) continue;
      const done = await this.deps.executions.failOrphanedExecution(
        execution.organizationId, execution.id, now, legacyBefore);
      if (done) {
        recovered += 1;
        try { this.deps.onExecutionTerminal?.(done); } catch { /* ignore */ }
      }
    }
    return recovered;
  }

  /* --------------------------------------------------------- driving */
  private async drive(
    execution: WorkflowExecutionRecord, role: Role,
    mode: { kind: 'start' }
      | { kind: 'resume'; interruptId: string; approvalId: string; decision: 'approve' | 'reject' },
  ): Promise<void> {
    const controller = new AbortController();
    const ownerId = randomUUID();
    const ctx: RunContext = {
      execution, role, ownerId, leaseLost: false, controller,
      deadline: Date.now() + this.deps.limits.executionTimeoutMs,
      patchQueue: Promise.resolve(),
    };
    // Exactly one process drives an execution: a live lease held by
    // another process (or recovery already failing it) stops this
    // drive before any step or resume side effect.
    const acquired = await this.deps.executions.acquireRunLease(
      execution.organizationId, execution.id, ownerId, new Date(),
      new Date(Date.now() + RUN_LEASE_MS)).catch(() => null);
    if (!acquired) return;
    ctx.execution = acquired;
    this.active.set(execution.id, controller);
    const heartbeat = setInterval(() => {
      void this.deps.executions.acquireRunLease(
        execution.organizationId, execution.id, ownerId, new Date(),
        new Date(Date.now() + RUN_LEASE_MS),
      ).then((renewed) => {
        if (!renewed) { ctx.leaseLost = true; controller.abort(); }
      }).catch(() => undefined);
    }, RUN_HEARTBEAT_MS);
    heartbeat.unref();
    try {
      await this.patch(ctx, {
        status: 'running',
        startedAt: execution.startedAt ?? new Date(),
        pendingApproval: undefined,
      });
      const graph = compileWorkflowGraph({
        steps: execution.definition.steps,
        edges: execution.definition.edges,
        executeStep: (stepId, state) => this.executeStep(ctx, stepId, state),
        routeCondition: (stepId, state) => {
          const output = state.outputs[stepId] as { result?: boolean } | undefined;
          return output?.result === true;
        },
        checkpointer: new PersistentCheckpointSaver(this.deps.checkpoints),
      });
      const config = {
        configurable: { thread_id: execution.id },
        recursionLimit: execution.definition.steps.length * 2 + 10,
        signal: controller.signal,
      };
      const result = mode.kind === 'start'
        ? await graph.invoke({ input: execution.input, outputs: {} }, config)
        : await graph.invoke(
          // Keyed resume: only the decided interrupt resumes; parallel
          // interrupts remain paused for their own decisions.
          new Command({
            resume: {
              [mode.interruptId]: { decision: mode.decision, approvalId: mode.approvalId },
            },
          }),
          config);

      const interrupts = (result as {
        __interrupt__?: Array<{ id?: string; value?: unknown }>;
      }).__interrupt__;
      if (interrupts?.length) {
        const now = new Date();
        const checkpoint = await this.deps.checkpoints.get(execution.id, '');
        const existing = ctx.execution.approvals ?? [];
        const seen = new Set<string>();
        const approvals: WorkflowApprovalRecord[] = interrupts.map((entry) => {
          const pending = (entry.value ?? {}) as Partial<WorkflowPendingApproval>;
          const interruptId = entry.id ?? '';
          // A still-pending approval for the same interrupt keeps its
          // public id and original expiry; only its checkpoint rebinds.
          const prior = existing.find((a) =>
            a.interruptId === interruptId && a.status === 'pending' && !seen.has(a.id));
          if (prior) {
            seen.add(prior.id);
            return { ...prior, checkpointId: checkpoint?.checkpointId };
          }
          return {
            id: randomUUID(),
            interruptId,
            checkpointId: checkpoint?.checkpointId,
            stepId: pending.stepId ?? '',
            kind: pending.kind ?? 'human_approval',
            message: pending.message ?? 'Approval required to continue.',
            toolName: pending.toolName,
            args: pending.args,
            requestedAt: now.toISOString(),
            expiresAt: new Date(now.getTime() + this.deps.limits.approvalTtlMs).toISOString(),
            status: 'pending' as const,
          };
        });
        // History (decided) is retained; a pending approval whose
        // interrupt vanished without a decision is cancelled, never
        // silently resumed or left to expire the execution later.
        const history = existing
          .filter((a) => !seen.has(a.id))
          .map((a) => a.status === 'pending' ? { ...a, status: 'cancelled' as const } : a);
        const all = [...history, ...approvals];
        await this.patch(ctx, {
          status: 'waiting_approval',
          runOwnerId: undefined, runLeaseUntil: undefined,
          approvals: all,
          pendingApproval: all.find((a) => a.status === 'pending'),
        });
        return;
      }
      // Definitions may have several End steps (one per branch); the
      // execution output is the End that actually ran, not the first
      // declared. If parallel branches ran several, the last to finish
      // (outputs insertion order) wins.
      const executedEnds = execution.definition.steps
        .filter((s) => s.type === 'end' && s.id in result.outputs);
      const endStep = executedEnds[executedEnds.length - 1];
      const output = endStep ? result.outputs[endStep.id] : result.outputs;
      await this.patch(ctx, {
        status: 'completed', output: boundForRecord(output),
        pendingApproval: undefined, agentApproval: undefined, agentApprovals: undefined,
        runOwnerId: undefined, runLeaseUntil: undefined,
        finishedAt: new Date(),
        approvals: (ctx.execution.approvals ?? []).map((a) =>
          a.status === 'pending' ? { ...a, status: 'cancelled' as const } : a),
      });
      await this.patch(ctx, (execution) => ({
        stepRuns: execution.stepRuns.map((r) =>
          r.status === 'pending' ? { ...r, status: 'skipped' as const } : r),
      }));
    } catch (err) {
      const cancelled = controller.signal.aborted
        || (err instanceof Error && err.name === 'AbortError')
        || ctx.execution.cancelRequested;
      if (cancelled) {
        await this.patch(ctx, {
          status: 'cancelled', pendingApproval: undefined, finishedAt: new Date(),
          agentApproval: undefined, agentApprovals: undefined,
          runOwnerId: undefined, runLeaseUntil: undefined,
          approvals: (ctx.execution.approvals ?? []).map((a) =>
            a.status === 'pending' ? { ...a, status: 'cancelled' as const } : a),
          stepRuns: ctx.execution.stepRuns.map((r) =>
            ['pending', 'running', 'waiting_approval'].includes(r.status)
              ? { ...r, status: 'cancelled' as const } : r),
        }).catch(() => undefined);
      } else {
        const message = err instanceof ApprovalRejectedError || err instanceof WorkflowStepError
          ? err.message
          : 'Workflow execution failed.';
        await this.patch(ctx, {
          status: 'failed', error: message, pendingApproval: undefined,
          agentApproval: undefined, agentApprovals: undefined, finishedAt: new Date(),
          runOwnerId: undefined, runLeaseUntil: undefined,
          approvals: (ctx.execution.approvals ?? []).map((a) =>
            a.status === 'pending' ? { ...a, status: 'cancelled' as const } : a),
          stepRuns: ctx.execution.stepRuns.map((r) =>
            r.status === 'pending' ? { ...r, status: 'skipped' as const } : r),
        }).catch(() => undefined);
      }
    } finally {
      clearInterval(heartbeat);
      this.active.delete(execution.id);
      if (TERMINAL.has(ctx.execution.status)) {
        try { this.deps.onExecutionTerminal?.(ctx.execution); } catch { /* dispatcher must not break runs */ }
      }
    }
  }

  private patch(
    ctx: RunContext,
    patch: Parameters<WorkflowExecutionRepository['update']>[2]
      | ((execution: WorkflowExecutionRecord) => Parameters<WorkflowExecutionRepository['update']>[2]),
  ): Promise<void> {
    const run = async () => {
      if (ctx.leaseLost) return;
      // Recovery (or another owner) already terminated this execution:
      // never resurrect it with a late patch from the dead drive.
      if (!TERMINAL.has(ctx.execution.status)) {
        const fresh = await this.deps.executions
          .findById(ctx.execution.organizationId, ctx.execution.id)
          .catch(() => null);
        if (fresh && TERMINAL.has(fresh.status)
          && fresh.runOwnerId !== ctx.ownerId) {
          ctx.leaseLost = true;
          ctx.controller.abort();
          ctx.execution = fresh;
          return;
        }
      }
      const resolved = typeof patch === 'function' ? patch(ctx.execution) : patch;
      const updated = await this.deps.executions
        .update(ctx.execution.organizationId, ctx.execution.id, resolved);
      if (updated) ctx.execution = updated;
      else Object.assign(ctx.execution, resolved);
    };
    ctx.patchQueue = ctx.patchQueue.then(run, run);
    return ctx.patchQueue;
  }

  private async recordStep(
    ctx: RunContext, stepId: string, patch: Partial<WorkflowStepRun>,
  ): Promise<void> {
    await this.patch(ctx, (execution) => ({
      stepRuns: execution.stepRuns.map((r) =>
        r.stepId === stepId ? { ...r, ...patch } : r),
    }));
  }

  /* ----------------------------------------------------- step runners */
  private async executeStep(
    ctx: RunContext, stepId: string, state: WorkflowGraphState,
  ): Promise<unknown> {
    const step = ctx.execution.definition.steps.find((s) => s.id === stepId)!;
    // Cross-process cancellation + execution deadline, checked per step.
    const fresh = await this.deps.executions
      .findById(ctx.execution.organizationId, ctx.execution.id);
    // A missing record means the workflow was deleted under this run
    // (possibly by another process): treat it as cancellation so no
    // further side effects happen after its records are gone.
    if (!fresh || fresh.cancelRequested || ctx.controller.signal.aborted
      || TERMINAL.has(fresh.status)
      || (fresh.runOwnerId && fresh.runOwnerId !== ctx.ownerId)) {
      const err = new Error('aborted'); err.name = 'AbortError'; throw err;
    }
    if (Date.now() > ctx.deadline) {
      throw new WorkflowStepError(
        `Workflow execution exceeded its ${this.deps.limits.executionTimeoutMs}ms deadline.`);
    }
    const startedAt = new Date();
    await this.recordStep(ctx, stepId, {
      status: 'running', startedAt: startedAt.toISOString(), error: undefined,
    });
    const timeoutMs = Math.min(
      step.config?.timeoutMs ?? this.deps.limits.stepTimeoutMs,
      this.deps.limits.stepTimeoutMs,
    );
    const stepController = new AbortController();
    const onAbort = () => stepController.abort();
    ctx.controller.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => stepController.abort(), timeoutMs);
    try {
      const output = await Promise.race([
        this.runStep(ctx, step, state, stepController.signal),
        new Promise<never>((_resolve, reject) => {
          stepController.signal.addEventListener('abort', () => {
            if (ctx.controller.signal.aborted) {
              const err = new Error('aborted'); err.name = 'AbortError'; reject(err);
            } else {
              reject(new WorkflowStepError(
                `Step "${step.name}" exceeded its ${timeoutMs}ms timeout.`));
            }
          }, { once: true });
        }),
      ]);
      const finishedAt = new Date();
      await this.recordStep(ctx, stepId, {
        status: 'completed', output: boundForRecord(output),
        finishedAt: finishedAt.toISOString(),
        durationMs: finishedAt.getTime() - startedAt.getTime(),
      });
      return output;
    } catch (err) {
      const finishedAt = new Date();
      const aborted = ctx.controller.signal.aborted
        || (err instanceof Error && err.name === 'AbortError');
      await this.recordStep(ctx, stepId, {
        status: isWorkflowInterrupt(err) ? 'waiting_approval' : aborted ? 'cancelled' : 'failed',
        error: err instanceof Error ? err.message.slice(0, 500) : 'Step failed.',
        finishedAt: finishedAt.toISOString(),
        durationMs: finishedAt.getTime() - startedAt.getTime(),
      }).catch(() => undefined);
      throw err;
    } finally {
      clearTimeout(timer);
      ctx.controller.signal.removeEventListener('abort', onAbort);
    }
  }

  private async runStep(
    ctx: RunContext, step: WorkflowStep, state: WorkflowGraphState, signal: AbortSignal,
  ): Promise<unknown> {
    const { organizationId, ownerId } = ctx.execution;
    const c = step.config ?? {};
    switch (step.type) {
      case 'start':
        return { input: state.input };
      case 'end': {
        const incoming = ctx.execution.definition.edges
          .filter((e) => e.to === step.id).map((e) => e.from);
        // Only predecessors that actually executed contribute; when
        // conditional branches converge here the skipped branch must not
        // shadow the taken one just because its edge was declared last.
        const executed = incoming.filter((id) => id in state.outputs);
        const outputs = Object.fromEntries(
          executed.map((id) => [id, boundForRecord(state.outputs[id])]));
        const last = executed[executed.length - 1];
        return { outputs, text: last ? stringifyValue(state.outputs[last]) : state.input };
      }
      case 'condition': {
        const result = evaluateCondition(step, state);
        return { result, left: renderTemplate(c.conditionLeft ?? '', state) };
      }
      case 'human_approval': {
        const decision = interruptWorkflow<{ decision: 'approve' | 'reject' }>({
          stepId: step.id, kind: 'human_approval',
          message: c.approvalMessage?.trim() || `Approve continuing past "${step.name}"?`,
        });
        if (decision.decision !== 'approve') {
          throw new ApprovalRejectedError(`Approval rejected at step "${step.name}".`);
        }
        return { decision: 'approve' };
      }
      case 'llm': {
        let provider;
        try {
          provider = this.deps.providerFactory(c.provider!, c.model!, {
            temperature: c.temperature, maxTokens: c.maxOutputTokens,
          });
        } catch (err) {
          throw new WorkflowStepError(mapProviderSetupError(err, c.provider!).message);
        }
        const prompt = renderTemplate(c.prompt ?? '', state);
        const result = await provider.chat(
          [{ role: 'user', content: prompt }],
          { signal, timeoutMs: this.deps.llmTimeoutMs },
        );
        return {
          text: result.content, provider: result.provider,
          model: result.model, usage: result.usage,
        };
      }
      case 'agent':
        return this.runAgentStep(ctx, step, state, signal);
      case 'tool':
        return this.runToolStep(ctx, step, state, signal);
      case 'knowledge_search': {
        if (!this.deps.knowledge) {
          throw new WorkflowStepError('Knowledge search is not available on this server.');
        }
        const query = renderTemplate(c.query ?? '', state);
        const outcome = await this.deps.knowledge.search(
          organizationId, c.knowledgeBaseIds ?? [], query, c.topK ?? 5);
        return {
          query, warnings: outcome.warnings,
          excerpts: outcome.items.map(({ chunk, score }) => ({
            filename: chunk.filename, chunkIndex: chunk.chunkIndex,
            score: Math.round(score * 1000) / 1000, content: chunk.content.slice(0, 2000),
          })),
          sources: hitsToSources(outcome.items),
          text: outcome.items.map(({ chunk }) => chunk.content).join('\n\n'),
        };
      }
      case 'memory': {
        if (!this.deps.memory) {
          throw new WorkflowStepError('Memory is not available on this server.');
        }
        if (c.memoryAction === 'write') {
          const content = renderTemplate(c.memoryContent ?? '', state);
          const entry = await this.deps.memory.create(
            organizationId, c.agentId!, ownerId, content, 'manual');
          return { action: 'write', memory: entry, text: entry.content };
        }
        const query = renderTemplate(c.query ?? '', state);
        const outcome = await this.deps.memory.recall(
          organizationId, c.agentId!, ownerId, query, c.topK ?? 5);
        return {
          action: 'read', query, warnings: outcome.warnings,
          memories: outcome.items.map((m) => ({
            content: m.content, source: m.source, createdAt: m.createdAt.toISOString(),
          })),
          text: outcome.items.map((m) => m.content).join('\n'),
        };
      }
      default:
        throw new WorkflowStepError(`Unsupported step type "${step.type}".`);
    }
  }

  /** Bind an agent tool approval to exactly one step/interrupt. The
   *  functional patch merges against the latest serialized snapshot,
   *  so parallel agent steps never overwrite each other's binding. */
  private setAgentApproval(
    ctx: RunContext, stepId: string, conversationId: string, approvalId: string,
  ): Promise<void> {
    return this.patch(ctx, (execution) => ({
      agentApprovals: [
        ...(execution.agentApprovals ?? []).filter((b) => b.stepId !== stepId),
        { stepId, conversationId, approvalId },
      ],
    }));
  }
  /** Consume only this step's binding; siblings keep theirs. */
  private clearAgentApproval(ctx: RunContext, stepId: string): Promise<void> {
    return this.patch(ctx, (execution) => ({
      agentApprovals: (execution.agentApprovals ?? []).filter((b) => b.stepId !== stepId),
      agentApproval: undefined,
    }));
  }
  /** The resume decision must name a workflow approval raised by this
   *  very step; a sibling's decision can never drive this interrupt. */
  private assertDecisionBindsStep(
    ctx: RunContext, stepId: string, approvalId: string | undefined,
  ): void {
    if (!approvalId) return;
    const record = (ctx.execution.approvals ?? []).find((a) => a.id === approvalId);
    if (!record || record.stepId !== stepId || record.kind !== 'agent_tool_approval') {
      throw new WorkflowStepError(
        'Approval decision does not bind to this step; refusing to resume.');
    }
  }

  /**
   * Agent step through the real Agent Runtime (memory/RAG/tools included).
   * The run lives in a dedicated conversation owned by the execution owner.
   * If the agent pauses for a sensitive tool approval, the workflow graph
   * interrupts too; the pending agent approval is persisted on the
   * execution first, so the node re-run on resume decides that exact
   * approval instead of starting a duplicate agent run (idempotent).
   */
  private async runAgentStep(
    ctx: RunContext, step: WorkflowStep, state: WorkflowGraphState, signal: AbortSignal,
  ): Promise<unknown> {
    const { organizationId, ownerId } = ctx.execution;
    const prompt = renderTemplate(step.config.prompt ?? '', state);
    // Per-interrupt binding: this step resumes only its OWN agent
    // approval/conversation. A parallel sibling step has its own entry
    // and can neither consume nor overwrite this one.
    let prior = (ctx.execution.agentApprovals ?? []).find((b) => b.stepId === step.id);
    if (!prior && ctx.execution.agentApproval) {
      // Legacy execution-wide binding: usable only when exactly one
      // agent step exists (unambiguous); otherwise fail closed rather
      // than let one step consume a sibling's approval.
      const agentSteps = ctx.execution.definition.steps.filter((s) => s.type === 'agent');
      if (agentSteps.length !== 1) {
        throw new WorkflowStepError(
          'Legacy agent approval cannot be bound safely to one step; re-run the workflow.');
      }
      prior = { stepId: step.id, ...ctx.execution.agentApproval };
    }
    if (prior) {
      const decision = interruptWorkflow<{ decision: 'approve' | 'reject'; approvalId?: string }>({
        stepId: step.id, kind: 'agent_tool_approval',
        message: 'The agent requested a sensitive tool call. Approve it to continue?',
      });
      this.assertDecisionBindsStep(ctx, step.id, decision.approvalId);
      await this.clearAgentApproval(ctx, step.id);
      const result = await this.deps.runtime.decideApproval(
        organizationId, prior.conversationId, prior.approvalId, ownerId, ctx.role,
        decision.decision, { signal });
      if (result.approval) {
        // Another sensitive call: pause again with the new approval,
        // still bound to this step only.
        await this.setAgentApproval(ctx, step.id, prior.conversationId, result.approval.id);
        return this.runAgentStep(ctx, step, state, signal);
      }
      return {
        text: result.assistantMessage.content,
        conversationId: prior.conversationId,
        sources: result.assistantMessage.sources,
        toolCalls: result.assistantMessage.toolCalls,
      };
    }
    const conversation = await this.deps.conversations.create({
      organizationId, agentId: step.config.agentId!, ownerId,
      title: `Workflow: ${ctx.execution.workflowName} / ${step.name}`.slice(0, 200),
    });
    const prepared = await this.deps.runtime.prepare(
      organizationId, conversation.id, ownerId, ctx.role);
    const result = await this.deps.runtime.execute(prepared, prompt,
      { signal, taint: taintForStep(ctx, step, state) });
    if (result.approval) {
      await this.setAgentApproval(ctx, step.id, conversation.id, result.approval.id);
      const decision = interruptWorkflow<{ decision: 'approve' | 'reject'; approvalId?: string }>({
        stepId: step.id, kind: 'agent_tool_approval',
        message: `The agent wants to run sensitive tool "${result.approval.toolName}". Approve it to continue?`,
        toolName: result.approval.toolName, args: result.approval.args,
      });
      this.assertDecisionBindsStep(ctx, step.id, decision.approvalId);
      await this.clearAgentApproval(ctx, step.id);
      const resumed = await this.deps.runtime.decideApproval(
        organizationId, conversation.id, result.approval.id, ownerId, ctx.role,
        decision.decision, { signal });
      if (resumed.approval) {
        await this.setAgentApproval(ctx, step.id, conversation.id, resumed.approval.id);
        return this.runAgentStep(ctx, step, state, signal);
      }
      return {
        text: resumed.assistantMessage.content, conversationId: conversation.id,
        sources: resumed.assistantMessage.sources,
        toolCalls: resumed.assistantMessage.toolCalls,
      };
    }
    return {
      text: result.assistantMessage.content, conversationId: conversation.id,
      sources: result.assistantMessage.sources,
      toolCalls: result.assistantMessage.toolCalls,
    };
  }

  /**
   * Tool step through the Phase 4 registry with the same policy as agent
   * tool calling: org-enabled + configured + role, and attached to the
   * step's agent when one is set. Sensitive calls interrupt for human
   * approval before executing — workflow definitions cannot bypass it.
   */
  private async runToolStep(
    ctx: RunContext, step: WorkflowStep, state: WorkflowGraphState, signal: AbortSignal,
  ): Promise<unknown> {
    const { organizationId, ownerId } = ctx.execution;
    if (!this.deps.tools) {
      throw new WorkflowStepError('Tools are not available on this server.');
    }
    const toolName = step.config.toolName!;
    const catalog = await this.deps.tools.listForOrganization(organizationId);
    const info = catalog.find((t) => t.name === toolName);
    if (!info) throw new WorkflowStepError(`Unknown tool "${toolName}".`);
    if (!info.orgEnabled) {
      throw new WorkflowStepError(`Tool "${toolName}" is disabled for this organization.`);
    }
    if (!info.configured) {
      throw new WorkflowStepError(info.configurationHint
        ?? `Tool "${toolName}" is not configured on this server.`);
    }
    if (!hasRoleAtLeast(ctx.role, info.minRole)) {
      throw new WorkflowStepError(`Tool "${toolName}" requires the ${info.minRole} role.`);
    }
    let agent: AgentRecord;
    if (step.config.agentId) {
      const found = await this.deps.agents.findById(organizationId, step.config.agentId);
      if (!found) throw new WorkflowStepError('Tool step agent not found in this organization.');
      agent = found;
      const allowed = await this.deps.tools.resolveForAgent(organizationId, agent, ctx.role);
      if (!allowed.includes(toolName as never)) {
        throw new WorkflowStepError(
          `Tool "${toolName}" is not attached to agent "${agent.name}" or not permitted for it.`);
      }
    } else {
      // Context-free tools (calculator/date/http/web/mongodb agents+KBs)
      // run with an inert agent context; agent-scoped tools were rejected
      // at validation time.
      const now = new Date();
      agent = {
        id: '', organizationId, ownerId, name: 'workflow', description: '',
        instructions: '', provider: 'google', model: '', temperature: 0,
        maxOutputTokens: 1, status: 'active', metadata: {},
        memoryEnabled: false, knowledgeBaseIds: [], toolNames: [toolName],
        createdAt: now, updatedAt: now,
      };
    }
    const args = renderValue(step.config.toolArgs ?? {}, state) as Record<string, unknown>;
    const toolCtx = {
      organizationId, userId: ownerId, role: ctx.role, agent, signal,
      egress: { taint: taintForStep(ctx, step, state) },
    };
    let prepared;
    try {
      prepared = this.deps.tools.registry.prepare(toolName, args, toolCtx);
    } catch (err) {
      throw new WorkflowStepError(err instanceof ToolError ? err.message : 'Invalid tool arguments.');
    }
    if (prepared.sensitive) {
      const decision = interruptWorkflow<{ decision: 'approve' | 'reject' }>({
        stepId: step.id, kind: 'tool_approval',
        message: prepared.egress
          ? `Approve outbound request in step "${step.name}": ${prepared.egress.summary}?`
          : `Approve sensitive tool "${toolName}" in step "${step.name}"?`,
        toolName, args: redactForLog(prepared.args) as Record<string, unknown>,
      });
      if (decision.decision !== 'approve') {
        return { tool: toolName, denied: true, text: `Tool "${toolName}" was denied by the approver.` };
      }
    }
    try {
      const result = await this.deps.tools.registry.execute(prepared, {
        ...toolCtx,
        egress: {
          ...toolCtx.egress,
          approvedEnvelopeHash: prepared.sensitive ? prepared.egress?.envelopeHash : undefined,
        },
      });
      return { tool: toolName, result, text: stringifyValue(result) };
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      throw new WorkflowStepError(err instanceof ToolError
        ? err.message : `Tool "${toolName}" failed to execute.`);
    }
  }
}
