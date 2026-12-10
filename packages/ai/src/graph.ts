import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import type { ToolContext, ToolDefinition } from './contracts.js';
import type { ChatMessage, LlmProvider } from './types.js';

/**
 * Structural agent graph (LangGraph):
 *
 *   START -> model -> (tool calls? -> tools -> model ...) -> END
 *
 * The `model` node calls the injected LlmProvider — real in production,
 * a fake only inside tests. The `tools` node is an explicit contract:
 * if the model requests a tool that was not registered, the node appends
 * a refusal tool-message and ends the run. It never fabricates a result.
 */
export const AgentState = Annotation.Root({
  messages: Annotation<ChatMessage[]>({
    reducer: (prev, next) => prev.concat(next),
    default: () => [],
  }),
  /** Number of model invocations so far. */
  steps: Annotation<number>({ reducer: (_prev, next) => next, default: () => 0 }),
  status: Annotation<'running' | 'completed' | 'tool_unavailable' | 'max_steps'>({
    reducer: (_prev, next) => next,
    default: () => 'running',
  }),
});
export type AgentGraphState = typeof AgentState.State;

export interface AgentGraphOptions {
  provider: LlmProvider;
  tools?: ToolDefinition[];
  systemPrompt?: string;
  /** Max model invocations per run (default 10) — bounds tool loops. */
  maxSteps?: number;
  toolContext?: ToolContext;
}

export function createAgentGraph(options: AgentGraphOptions) {
  const maxSteps = options.maxSteps ?? 10;
  const toolsByName = new Map((options.tools ?? []).map((t) => [t.name, t]));
  const context: ToolContext = options.toolContext ?? { organizationId: '', userId: '' };

  const modelNode = async (state: AgentGraphState): Promise<Partial<AgentGraphState>> => {
    const messages = options.systemPrompt && !state.messages.some((m) => m.role === 'system')
      ? [{ role: 'system' as const, content: options.systemPrompt }, ...state.messages]
      : state.messages;
    const result = await options.provider.chat(messages);
    const steps = state.steps + 1;
    return {
      messages: [{ role: 'assistant', content: result.content, toolCalls: result.toolCalls }],
      steps,
      status: result.toolCalls.length > 0 ? (steps >= maxSteps ? 'max_steps' : 'running') : 'completed',
    };
  };

  const toolsNode = async (state: AgentGraphState): Promise<Partial<AgentGraphState>> => {
    const last = [...state.messages].reverse().find((m) => m.role === 'assistant');
    const calls = last?.toolCalls ?? [];
    const out: ChatMessage[] = [];
    let unavailable = false;
    for (const call of calls) {
      const tool = toolsByName.get(call.name);
      if (!tool) {
        unavailable = true;
        out.push({
          role: 'tool', toolCallId: call.id,
          content: `Tool "${call.name}" is not registered for this agent, so it was not executed.`,
        });
        continue;
      }
      try {
        const value = await tool.execute(call.args, context);
        out.push({ role: 'tool', toolCallId: call.id, content: typeof value === 'string' ? value : JSON.stringify(value) });
      } catch (err) {
        out.push({ role: 'tool', toolCallId: call.id, content: `Tool "${call.name}" failed: ${err instanceof Error ? err.message : 'unknown error'}` });
      }
    }
    return { messages: out, status: unavailable ? 'tool_unavailable' : 'running' };
  };

  return new StateGraph(AgentState)
    .addNode('model', modelNode)
    .addNode('tools', toolsNode)
    .addEdge(START, 'model')
    .addConditionalEdges('model', (state: AgentGraphState) => {
      const last = [...state.messages].reverse().find((m) => m.role === 'assistant');
      return last?.toolCalls?.length && state.steps < maxSteps ? 'tools' : END;
    })
    .addConditionalEdges('tools', (state: AgentGraphState) => (state.status === 'tool_unavailable' ? END : 'model'))
    .compile();
}
