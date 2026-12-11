import {
  Annotation, BaseCheckpointSaver, Command, END, START, StateGraph, interrupt,
  type Checkpoint, type CheckpointMetadata, type CheckpointTuple,
} from '@langchain/langgraph';
import type { RunnableConfig } from '@langchain/core/runnables';

/**
 * Phase 5: LangGraph is the actual workflow orchestration engine.
 *
 * This module is deliberately storage- and domain-agnostic (like the rest
 * of @agentflow/ai): apps/api supplies a step executor (agent runtime,
 * tools, RAG, memory, approvals) and a durable checkpoint storage
 * (MongoDB in production); this module compiles a saved workflow
 * definition into a real LangGraph StateGraph and provides a
 * BaseCheckpointSaver over the injected storage so interrupt/resume
 * (human approval) survives process restarts.
 */

export { Command };

/** True for LangGraph's interrupt control-flow exception (approval pause),
 *  which step wrappers must rethrow untouched. */
export function isWorkflowInterrupt(err: unknown): boolean {
  return err instanceof Error && err.name === 'GraphInterrupt';
}

/** Pause the graph at the current node until a human decision resumes it.
 *  Must be called from inside a step executor (i.e. inside a graph node).
 *  On resume the node function re-runs from its start and this call
 *  returns the resume value — executors must keep side effects after it
 *  or make them idempotent. */
export function interruptWorkflow<T>(payload: unknown): T {
  return interrupt(payload) as T;
}

export interface WorkflowGraphStep {
  id: string;
  type: string;
}
export interface WorkflowGraphEdge {
  from: string;
  to: string;
  label?: string;
}
export interface WorkflowGraphState {
  input: string;
  outputs: Record<string, unknown>;
}

const WorkflowState = Annotation.Root({
  input: Annotation<string>({ reducer: (_prev, next) => next, default: () => '' }),
  outputs: Annotation<Record<string, unknown>>({
    reducer: (prev, next) => ({ ...prev, ...next }),
    default: () => ({}),
  }),
});

export interface CompileWorkflowGraphOptions {
  steps: WorkflowGraphStep[];
  edges: WorkflowGraphEdge[];
  /** Executes one step against the shared state and returns its output,
   *  which is merged into state.outputs[stepId] for downstream steps. */
  executeStep: (stepId: string, state: WorkflowGraphState) => Promise<unknown>;
  /** Evaluates a condition step's already-computed output for routing. */
  routeCondition: (stepId: string, state: WorkflowGraphState) => boolean;
  checkpointer?: BaseCheckpointSaver;
}

/**
 * Compile a validated workflow definition (bounded DAG, one start, at
 * least one end, condition steps with true/false edges) into a LangGraph
 * graph. Non-condition steps with several outgoing edges fan out in
 * parallel; steps with several incoming edges defer until every taken
 * branch has arrived (join), verified against the installed LangGraph.
 */
export function compileWorkflowGraph(options: CompileWorkflowGraphOptions) {
  const { steps, edges } = options;
  const incomingCount = new Map<string, number>();
  for (const edge of edges) incomingCount.set(edge.to, (incomingCount.get(edge.to) ?? 0) + 1);

  // StateGraph's generics are intentionally erased here: node names are
  // data-driven (user-defined step ids), so the builder is used through a
  // narrow structural type instead of compile-time node-name unions.
  interface GraphBuilder {
    addNode(name: string, fn: (state: WorkflowGraphState) => Promise<Partial<WorkflowGraphState>>, opts?: { defer?: boolean }): GraphBuilder;
    addEdge(from: string, to: string): GraphBuilder;
    addConditionalEdges(from: string, router: (state: WorkflowGraphState) => string): GraphBuilder;
    compile(opts?: { checkpointer?: BaseCheckpointSaver }): {
      invoke(input: unknown, config?: RunnableConfig): Promise<WorkflowGraphState & { __interrupt__?: unknown }>;
      getState(config: RunnableConfig): Promise<{ next: string[]; values: WorkflowGraphState }>;
    };
  }
  let graph = new StateGraph(WorkflowState) as unknown as GraphBuilder;
  for (const step of steps) {
    graph = graph.addNode(step.id, async (state) => {
      const output = await options.executeStep(step.id, state);
      return { outputs: { [step.id]: output } };
    }, (incomingCount.get(step.id) ?? 0) > 1 ? { defer: true } : undefined);
  }
  const start = steps.find((s) => s.type === 'start');
  if (!start) throw new Error('Workflow definition has no start step');
  graph = graph.addEdge(START, start.id);
  for (const step of steps) {
    const out = edges.filter((e) => e.from === step.id);
    if (step.type === 'end') {
      graph = graph.addEdge(step.id, END);
    } else if (step.type === 'condition') {
      const trueEdge = out.find((e) => e.label === 'true');
      const falseEdge = out.find((e) => e.label === 'false');
      if (!trueEdge || !falseEdge) {
        throw new Error(`Condition step "${step.id}" needs true and false edges`);
      }
      graph = graph.addConditionalEdges(step.id, (state) =>
        options.routeCondition(step.id, state) ? trueEdge.to : falseEdge.to);
    } else {
      for (const edge of out) graph = graph.addEdge(edge.from, edge.to);
    }
  }
  return graph.compile(options.checkpointer ? { checkpointer: options.checkpointer } : undefined);
}

/* ------------------------------------------- durable checkpoint storage */
export interface StoredCheckpoint {
  threadId: string;
  checkpointNs: string;
  checkpointId: string;
  parentCheckpointId?: string;
  /** Serialized checkpoint: [serde type, base64 payload]. */
  checkpointType: string;
  checkpointData: string;
  metadataType: string;
  metadataData: string;
  createdAt: string;
}
export interface StoredCheckpointWrite {
  threadId: string;
  checkpointNs: string;
  checkpointId: string;
  taskId: string;
  idx: number;
  channel: string;
  valueType: string;
  valueData: string;
}
/** Durable storage behind PersistentCheckpointSaver. apps/api implements
 *  this over MongoDB; tests use an in-memory map with the same semantics. */
export interface CheckpointStorage {
  get(threadId: string, checkpointNs: string, checkpointId?: string): Promise<StoredCheckpoint | null>;
  put(record: StoredCheckpoint): Promise<void>;
  list(threadId: string, checkpointNs: string, limit: number, beforeCheckpointId?: string): Promise<StoredCheckpoint[]>;
  putWrites(writes: StoredCheckpointWrite[]): Promise<void>;
  getWrites(threadId: string, checkpointNs: string, checkpointId: string): Promise<StoredCheckpointWrite[]>;
  deleteThread(threadId: string): Promise<void>;
}

const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const fromBase64 = (data: string) => new Uint8Array(Buffer.from(data, 'base64'));

/**
 * LangGraph checkpointer persisted through injected storage. This is what
 * makes human-approval interrupt/resume survive a service restart: the
 * checkpoint (graph state + pending writes) lives in MongoDB, not in
 * process memory. Serialization uses LangGraph's own serde, exactly like
 * MemorySaver, so channel values round-trip faithfully.
 */
export class PersistentCheckpointSaver extends BaseCheckpointSaver {
  constructor(private readonly storage: CheckpointStorage) {
    super();
  }

  private async tupleFrom(record: StoredCheckpoint): Promise<CheckpointTuple> {
    const checkpoint = await this.serde.loadsTyped(
      record.checkpointType, fromBase64(record.checkpointData)) as Checkpoint;
    const metadata = await this.serde.loadsTyped(
      record.metadataType, fromBase64(record.metadataData)) as CheckpointMetadata;
    const writes = await this.storage.getWrites(record.threadId, record.checkpointNs, record.checkpointId);
    const pendingWrites: CheckpointTuple['pendingWrites'] = [];
    for (const write of writes.sort((a, b) => a.idx - b.idx)) {
      pendingWrites.push([
        write.taskId, write.channel,
        await this.serde.loadsTyped(write.valueType, fromBase64(write.valueData)),
      ]);
    }
    return {
      config: {
        configurable: {
          thread_id: record.threadId,
          checkpoint_ns: record.checkpointNs,
          checkpoint_id: record.checkpointId,
        },
      },
      checkpoint,
      metadata,
      pendingWrites,
      parentConfig: record.parentCheckpointId
        ? {
          configurable: {
            thread_id: record.threadId,
            checkpoint_ns: record.checkpointNs,
            checkpoint_id: record.parentCheckpointId,
          },
        }
        : undefined,
    };
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const threadId = config.configurable?.thread_id as string | undefined;
    if (!threadId) return undefined;
    const ns = (config.configurable?.checkpoint_ns as string | undefined) ?? '';
    const checkpointId = config.configurable?.checkpoint_id as string | undefined;
    const record = await this.storage.get(threadId, ns, checkpointId);
    return record ? this.tupleFrom(record) : undefined;
  }

  async *list(
    config: RunnableConfig,
    options?: { limit?: number; before?: RunnableConfig },
  ): AsyncGenerator<CheckpointTuple> {
    const threadId = config.configurable?.thread_id as string | undefined;
    if (!threadId) return;
    const ns = (config.configurable?.checkpoint_ns as string | undefined) ?? '';
    const beforeId = options?.before?.configurable?.checkpoint_id as string | undefined;
    const records = await this.storage.list(threadId, ns, options?.limit ?? 100, beforeId);
    for (const record of records) yield this.tupleFrom(record);
  }

  async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
  ): Promise<RunnableConfig> {
    const threadId = config.configurable?.thread_id as string;
    const ns = (config.configurable?.checkpoint_ns as string | undefined) ?? '';
    const parentCheckpointId = config.configurable?.checkpoint_id as string | undefined;
    const [checkpointType, checkpointBytes] = await this.serde.dumpsTyped(checkpoint);
    const [metadataType, metadataBytes] = await this.serde.dumpsTyped(metadata);
    await this.storage.put({
      threadId,
      checkpointNs: ns,
      checkpointId: checkpoint.id,
      parentCheckpointId,
      checkpointType,
      checkpointData: toBase64(checkpointBytes),
      metadataType,
      metadataData: toBase64(metadataBytes),
      createdAt: checkpoint.ts ?? new Date().toISOString(),
    });
    return {
      configurable: { thread_id: threadId, checkpoint_ns: ns, checkpoint_id: checkpoint.id },
    };
  }

  async putWrites(
    config: RunnableConfig,
    writes: Array<[string, unknown]>,
    taskId: string,
  ): Promise<void> {
    const threadId = config.configurable?.thread_id as string;
    const ns = (config.configurable?.checkpoint_ns as string | undefined) ?? '';
    const checkpointId = config.configurable?.checkpoint_id as string;
    const records: StoredCheckpointWrite[] = [];
    for (let idx = 0; idx < writes.length; idx += 1) {
      const [channel, value] = writes[idx]!;
      const [valueType, valueBytes] = await this.serde.dumpsTyped(value);
      records.push({
        threadId, checkpointNs: ns, checkpointId, taskId, idx, channel,
        valueType, valueData: toBase64(valueBytes),
      });
    }
    await this.storage.putWrites(records);
  }

  async deleteThread(threadId: string): Promise<void> {
    await this.storage.deleteThread(threadId);
  }
}
