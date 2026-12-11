import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Bot,
  Loader2,
  MessageSquare,
  Plus,
  Send,
  ShieldAlert,
  Square,
  Trash2,
  User,
  Wrench,
} from 'lucide-react';
import { ConfirmDialog } from './confirm-dialog';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card } from './ui/card';
import { Textarea } from './ui/input';
import {
  ApiError,
  createConversation,
  decideToolApproval,
  deleteConversation,
  getConversation,
  listConversations,
  streamMessage,
} from '../lib/api';
import { errorMessage, formatDateTime, formatUsage, providerLabel } from '../lib/format';
import { cn } from '../lib/utils';
import type {
  Agent,
  Conversation,
  Message,
  StreamDone,
  ToolApprovalInfo,
  ToolCallRecord,
} from '../lib/types';

interface ChatPanelProps {
  agent: Agent;
  /** False when the agent's provider is known to be unconfigured server-side. */
  providerConfigured: boolean | null;
}

type StreamState = 'idle' | 'streaming' | 'stopped';

let tempCounter = 0;
const tempId = () => `temp-${++tempCounter}`;

function isAbortError(cause: unknown): boolean {
  return cause instanceof DOMException && cause.name === 'AbortError';
}

/**
 * Interactive conversation panel for one agent: past conversations, message
 * history, and live streaming replies over fetch + ReadableStream with a
 * working Stop (AbortController). Incomplete/failed replies are shown
 * exactly as the server recorded them.
 */
export function ChatPanel({ agent, providerConfigured }: ChatPanelProps) {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversationsPage, setConversationsPage] = useState(1);
  const [conversationsTotalPages, setConversationsTotalPages] = useState(1);
  const [conversationsState, setConversationsState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [conversationsError, setConversationsError] = useState<string | null>(null);

  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [messagesState, setMessagesState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [messagesError, setMessagesError] = useState<string | null>(null);

  const [draft, setDraft] = useState('');
  /** Sensitive tool call paused for the user's decision, if any. */
  const [pendingApproval, setPendingApproval] = useState<ToolApprovalInfo | null>(null);
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const [streamState, setStreamState] = useState<StreamState>('idle');
  const [streamError, setStreamError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Conversation | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  /** On phones the list and the thread take turns; on md+ both are visible. */
  const [mobileView, setMobileView] = useState<'list' | 'thread'>('list');

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const activeIdRef = useRef<string | null>(null);
  activeIdRef.current = activeId;

  const agentDisabled = agent.status === 'disabled';
  const providerBlocked = providerConfigured === false;
  const canSend =
    Boolean(activeId) &&
    streamState !== 'streaming' &&
    !pendingApproval &&
    !agentDisabled &&
    !providerBlocked;

  /* ---------------------------------------------------------- conversations */

  const loadConversations = useCallback(
    async (page: number, append: boolean) => {
      if (!append) setConversationsState('loading');
      try {
        const result = await listConversations(agent.id, page, 20);
        setConversations((current) => (append ? [...current, ...result.items] : result.items));
        setConversationsPage(result.pagination.page);
        setConversationsTotalPages(result.pagination.totalPages);
        setConversationsState('ready');
        setConversationsError(null);
      } catch (cause) {
        setConversationsState('error');
        setConversationsError(errorMessage(cause, 'Could not load conversations.'));
      }
    },
    [agent.id],
  );

  useEffect(() => {
    void loadConversations(1, false);
  }, [loadConversations]);

  const openConversation = useCallback(async (conversationId: string) => {
    // Leaving a thread cancels any in-flight generation.
    abortRef.current?.abort();
    setActiveId(conversationId);
    setMobileView('thread');
    setMessagesState('loading');
    setMessagesError(null);
    setStreamError(null);
    setNotice(null);
    setPendingApproval(null);
    setApprovalError(null);
    try {
      const detail = await getConversation(conversationId);
      if (activeIdRef.current !== conversationId) return;
      setMessages(detail.messages);
      // Restore a still-pending sensitive-tool approval (e.g. after a
      // page reload) so its Approve/Reject card comes back.
      setPendingApproval(detail.pendingApproval ?? null);
      setMessagesState('ready');
    } catch (cause) {
      if (activeIdRef.current !== conversationId) return;
      setMessagesState('error');
      setMessagesError(errorMessage(cause, 'Could not load this conversation.'));
    }
  }, []);

  const startConversation = async () => {
    setCreating(true);
    setStreamError(null);
    try {
      const conversation = await createConversation(agent.id);
      setConversations((current) => [conversation, ...current]);
      setActiveId(conversation.id);
      setMessages([]);
      setMessagesState('ready');
      setMobileView('thread');
      setNotice(null);
      setPendingApproval(null);
      setApprovalError(null);
    } catch (cause) {
      setStreamError(errorMessage(cause, 'Could not start a conversation.'));
    } finally {
      setCreating(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteConversation(deleteTarget.id);
      setConversations((current) => current.filter((c) => c.id !== deleteTarget.id));
      if (activeId === deleteTarget.id) {
        abortRef.current?.abort();
        setActiveId(null);
        setMessages([]);
        setMessagesState('idle');
        setMobileView('list');
        setPendingApproval(null);
        setApprovalError(null);
      }
      setDeleteTarget(null);
      setNotice('Conversation deleted.');
    } catch (cause) {
      setDeleteError(errorMessage(cause, 'Could not delete the conversation.'));
    } finally {
      setDeleting(false);
    }
  };

  /* --------------------------------------------------------------- streaming */

  // Cancel generation when the panel unmounts (leaving the agent page).
  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    const element = scrollRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [messages, pendingApproval]);

  /** Swap the optimistic/persisted pair for the server's record. */
  const applyResult = useCallback((result: StreamDone, replaceIds?: [string, string]) => {
    setMessages((current) => {
      let sawUser = false;
      let sawAssistant = false;
      const next = current.map((message) => {
        if (message.id === result.userMessage.id || message.id === replaceIds?.[0]) {
          sawUser = true;
          return result.userMessage;
        }
        if (message.id === result.assistantMessage.id || message.id === replaceIds?.[1]) {
          sawAssistant = true;
          return result.assistantMessage;
        }
        return message;
      });
      if (!sawUser) next.push(result.userMessage);
      if (!sawAssistant) next.push(result.assistantMessage);
      return next;
    });
    // A chained sensitive call replaces the card with the next decision.
    setPendingApproval(result.approval ?? null);
    setApprovalError(null);
  }, []);

  const decideApproval = async (decision: 'approve' | 'reject') => {
    if (!pendingApproval || !activeId || approvalBusy) return;
    const conversationId = activeId;
    setApprovalBusy(true);
    setApprovalError(null);
    try {
      const result = await decideToolApproval(conversationId, pendingApproval.id, decision);
      if (activeIdRef.current !== conversationId) return;
      applyResult(result);
      void loadConversations(1, false);
    } catch (cause) {
      if (activeIdRef.current !== conversationId) return;
      // Keep the card so the user can retry the decision.
      setApprovalError(
        errorMessage(cause, 'Could not record your decision. Please try again.'),
      );
    } finally {
      setApprovalBusy(false);
    }
  };

  const stopStreaming = () => {
    abortRef.current?.abort();
  };

  const send = async (event?: FormEvent) => {
    event?.preventDefault();
    const content = draft.trim();
    if (!content || !activeId || streamState === 'streaming') return;
    if (content.length > 8000) {
      setStreamError('Messages are limited to 8,000 characters. Shorten this message and try again.');
      return;
    }
    const conversationId = activeId;
    setDraft('');
    setStreamError(null);
    setNotice(null);
    setStreamState('streaming');

    const tempUser: Message = {
      id: tempId(),
      conversationId,
      role: 'user',
      content,
      status: 'complete',
      createdAt: new Date().toISOString(),
    };
    const tempAssistant: Message = {
      id: tempId(),
      conversationId,
      role: 'assistant',
      content: '',
      status: 'incomplete',
      provider: agent.provider,
      model: agent.model,
      toolCalls: [],
      createdAt: new Date().toISOString(),
    };
    setMessages((current) => [...current, tempUser, tempAssistant]);

    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const done = await streamMessage(conversationId, content, {
        signal: controller.signal,
        onToken: (delta) => {
          if (activeIdRef.current !== conversationId) return;
          setMessages((current) =>
            current.map((message) =>
              message.id === tempAssistant.id
                ? { ...message, content: message.content + delta }
                : message,
            ),
          );
        },
        onToolCall: (toolCall) => {
          if (activeIdRef.current !== conversationId) return;
          setMessages((current) =>
            current.map((message) => {
              if (message.id !== tempAssistant.id) return message;
              const existing = message.toolCalls ?? [];
              const index = existing.findIndex((entry) => entry.id === toolCall.id);
              return {
                ...message,
                toolCalls:
                  index === -1
                    ? [...existing, toolCall]
                    : existing.map((entry, i) => (i === index ? toolCall : entry)),
              };
            }),
          );
        },
      });
      if (activeIdRef.current === conversationId) {
        // Covers both `done` and `approval_required`: the latter also sets
        // the pending-approval card below the thread.
        applyResult(done, [tempUser.id, tempAssistant.id]);
      }
      // Refresh titles/order: the server may have titled the conversation
      // from the first message.
      void loadConversations(1, false);
    } catch (cause) {
      if (isAbortError(cause)) {
        setStreamState('stopped');
        if (activeIdRef.current === conversationId) {
          setNotice('Generation stopped. Showing the conversation as saved on the server.');
          // The server persists the partial reply as incomplete; reload the
          // thread so what is shown matches the record exactly. If the
          // reload fails, keep the local partial and mark it incomplete.
          try {
            const detail = await getConversation(conversationId);
            if (activeIdRef.current === conversationId) {
              setMessages(detail.messages);
              setPendingApproval(detail.pendingApproval ?? null);
            }
          } catch {
            if (activeIdRef.current === conversationId) {
              setMessages((current) =>
                current.map((message) =>
                  message.id === tempAssistant.id ? { ...message, status: 'incomplete' } : message,
                ),
              );
            }
          }
        }
        return;
      }
      const message = errorMessage(cause, 'The agent could not reply. Please try again.');
      if (activeIdRef.current === conversationId) {
        setStreamError(message);
        const persisted = cause instanceof ApiError ? cause.assistantMessage : undefined;
        setMessages((current) =>
          current.map((entry) => {
            if (entry.id !== tempAssistant.id) return entry;
            if (persisted) return persisted;
            return { ...entry, status: 'failed' };
          }),
        );
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setStreamState((current) => (current === 'streaming' ? 'idle' : current));
    }
  };

  const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void send();
    }
  };

  /* -------------------------------------------------------------------- UI */

  const activeConversation = conversations.find((c) => c.id === activeId) ?? null;

  return (
    <section aria-label={`Conversations with ${agent.name}`} className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-lg font-semibold tracking-tight">Conversations</h2>
        {streamState === 'streaming' && (
          <Badge variant="secondary" role="status">
            <Loader2 className="animate-spin" aria-hidden />
            Generating…
          </Badge>
        )}
        {streamState === 'stopped' && <Badge variant="warning">Generation stopped</Badge>}
        <Button
          type="button"
          size="sm"
          className="ms-auto"
          onClick={() => void startConversation()}
          disabled={creating || agentDisabled}
        >
          {creating ? <Loader2 className="animate-spin" aria-hidden /> : <Plus aria-hidden />}
          New conversation
        </Button>
      </div>

      {agentDisabled && (
        <p className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          This agent is disabled. Re-enable it to start or continue conversations.
        </p>
      )}
      {providerBlocked && !agentDisabled && (
        <p className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          {providerLabel(agent.provider)} is not configured on the server, so this agent cannot
          reply yet. Configure the provider API key server-side, then come back.
        </p>
      )}
      {notice && (
        <p role="status" className="rounded-md border border-success/40 bg-success/10 px-3 py-2 text-sm text-success">
          {notice}
        </p>
      )}

      <Card className="overflow-hidden">
        <div className="grid md:grid-cols-[280px_1fr]">
          {/* Conversation list */}
          <div
            className={cn(
              'border-b md:border-b-0 md:border-e',
              mobileView === 'thread' && 'hidden md:block',
            )}
          >
            <div className="max-h-[32rem] overflow-y-auto p-2 md:max-h-[36rem]">
              {conversationsState === 'loading' && (
                <p role="status" className="flex items-center gap-2 px-2 py-4 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" aria-hidden /> Loading conversations…
                </p>
              )}
              {conversationsState === 'error' && (
                <div className="space-y-2 px-2 py-4">
                  <p role="alert" className="text-sm text-destructive">
                    {conversationsError}
                  </p>
                  <Button type="button" variant="outline" size="sm" onClick={() => void loadConversations(1, false)}>
                    Retry
                  </Button>
                </div>
              )}
              {conversationsState === 'ready' && conversations.length === 0 && (
                <div className="px-2 py-6 text-center">
                  <MessageSquare className="mx-auto size-6 text-muted-foreground" aria-hidden />
                  <p className="mt-2 text-sm font-medium">No conversations yet</p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    Start one to talk to {agent.name}.
                  </p>
                </div>
              )}
              <ul className="space-y-1">
                {conversations.map((conversation) => (
                  <li key={conversation.id} className="group relative">
                    <button
                      type="button"
                      onClick={() => void openConversation(conversation.id)}
                      aria-current={conversation.id === activeId ? 'true' : undefined}
                      className={cn(
                        'w-full rounded-md px-3 py-2 pe-10 text-start transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        conversation.id === activeId
                          ? 'bg-primary/15'
                          : 'hover:bg-accent hover:text-accent-foreground',
                      )}
                    >
                      <span className="block truncate text-sm font-medium">
                        {conversation.title || 'Untitled conversation'}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {formatDateTime(conversation.updatedAt)}
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete conversation ${conversation.title || 'Untitled conversation'}`}
                      onClick={() => {
                        setDeleteError(null);
                        setDeleteTarget(conversation);
                      }}
                      className="absolute end-1.5 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/15 hover:text-destructive focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100"
                    >
                      <Trash2 className="size-4" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
              {conversationsState === 'ready' && conversationsPage < conversationsTotalPages && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="mt-2 w-full"
                  onClick={() => void loadConversations(conversationsPage + 1, true)}
                >
                  Load more conversations
                </Button>
              )}
            </div>
          </div>

          {/* Thread */}
          <div className={cn('flex min-h-[28rem] flex-col', mobileView === 'list' && 'hidden md:flex')}>
            <div className="flex items-center gap-2 border-b px-4 py-3">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="md:hidden"
                aria-label="Back to conversation list"
                onClick={() => setMobileView('list')}
              >
                <ArrowLeft className="rtl:-scale-x-100" aria-hidden />
              </Button>
              <p className="min-w-0 truncate text-sm font-medium">
                {activeConversation
                  ? activeConversation.title || 'Untitled conversation'
                  : 'Select a conversation'}
              </p>
              {streamState === 'streaming' && (
                <span role="status" className="ms-auto flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span className="size-1.5 animate-pulse rounded-full bg-primary" aria-hidden />
                  Streaming reply…
                </span>
              )}
            </div>

            <div ref={scrollRef} className="max-h-[30rem] flex-1 overflow-y-auto px-4 py-4" aria-live="polite">
              {!activeId && (
                <div className="flex h-full flex-col items-center justify-center py-10 text-center">
                  <Bot className="size-8 text-muted-foreground" aria-hidden />
                  <p className="mt-3 text-sm font-medium">No conversation selected</p>
                  <p className="mt-1 max-w-sm text-sm text-muted-foreground">
                    Pick a previous conversation to continue it, or start a new one.
                  </p>
                </div>
              )}
              {activeId && messagesState === 'loading' && (
                <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" aria-hidden /> Loading messages…
                </p>
              )}
              {activeId && messagesState === 'error' && (
                <div className="space-y-2">
                  <p role="alert" className="text-sm text-destructive">
                    {messagesError}
                  </p>
                  <Button type="button" variant="outline" size="sm" onClick={() => void openConversation(activeId)}>
                    Retry
                  </Button>
                </div>
              )}
              {activeId && messagesState === 'ready' && messages.length === 0 && (
                <p className="py-10 text-center text-sm text-muted-foreground">
                  This conversation is empty. Send the first message below.
                </p>
              )}
              <ol className="space-y-4">
                {messages.map((message) => (
                  <MessageBubble
                    key={message.id}
                    message={message}
                    streaming={
                      streamState === 'streaming' &&
                      message.role === 'assistant' &&
                      message.id.startsWith('temp-')
                    }
                  />
                ))}
              </ol>
            </div>

            {pendingApproval && (
              <div
                role="group"
                aria-label="Tool approval required"
                className="mx-4 mb-3 space-y-3 rounded-md border border-warning/50 bg-warning/10 px-4 py-3"
              >
                <p className="flex items-start gap-2 text-sm font-semibold text-warning">
                  <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
                  Approval required — the agent wants to run a sensitive tool
                </p>
                <div className="space-y-1 text-sm">
                  <p>
                    Tool:{' '}
                    <code className="rounded bg-background/70 px-1.5 py-0.5 text-xs font-semibold">
                      {pendingApproval.toolName}
                    </code>
                  </p>
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    Arguments
                  </p>
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-md bg-background/70 px-3 py-2 text-xs">
                    {JSON.stringify(pendingApproval.args, null, 2)}
                  </pre>
                  <p className="text-xs text-muted-foreground">
                    This request expires {formatDateTime(pendingApproval.expiresAt)}. Nothing runs
                    until you approve it.
                  </p>
                </div>
                {approvalError && (
                  <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                    {approvalError}
                  </p>
                )}
                <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={approvalBusy}
                    onClick={() => void decideApproval('reject')}
                  >
                    {approvalBusy && <Loader2 className="animate-spin" aria-hidden />}
                    Reject
                  </Button>
                  <Button
                    type="button"
                    disabled={approvalBusy}
                    onClick={() => void decideApproval('approve')}
                  >
                    {approvalBusy && <Loader2 className="animate-spin" aria-hidden />}
                    Approve
                  </Button>
                </div>
              </div>
            )}

            {streamError && (
              <p role="alert" className="mx-4 mb-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {streamError}
              </p>
            )}

            <form onSubmit={(event) => void send(event)} className="border-t px-4 py-3">
              <label htmlFor="chat-composer" className="sr-only">
                Message {agent.name}
              </label>
              <div className="flex items-end gap-2">
                <Textarea
                  id="chat-composer"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={onComposerKeyDown}
                  placeholder={
                    !activeId
                      ? 'Select or start a conversation first'
                      : pendingApproval
                        ? 'Approve or reject the tool call above to continue'
                        : agentDisabled
                        ? 'This agent is disabled'
                        : providerBlocked
                          ? 'Provider not configured on the server'
                          : `Message ${agent.name}… (Enter to send, Shift+Enter for a new line)`
                  }
                  rows={2}
                  disabled={!canSend && streamState !== 'streaming'}
                  className="min-h-11 flex-1"
                />
                {streamState === 'streaming' ? (
                  <Button type="button" variant="destructive" onClick={stopStreaming}>
                    <Square aria-hidden />
                    Stop
                  </Button>
                ) : (
                  <Button type="submit" disabled={!canSend || draft.trim() === ''}>
                    <Send className="rtl:-scale-x-100" aria-hidden />
                    Send
                  </Button>
                )}
              </div>
            </form>
          </div>
        </div>
      </Card>

      {deleteTarget && (
        <ConfirmDialog
          title="Delete this conversation?"
          description={`“${deleteTarget.title || 'Untitled conversation'}” and all of its messages will be permanently deleted.`}
          confirmLabel="Delete conversation"
          busy={deleting}
          error={deleteError}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
    </section>
  );
}

const TOOL_CALL_STATUS: Record<
  ToolCallRecord['status'],
  { label: string; variant: 'success' | 'destructive' | 'warning' | 'secondary' }
> = {
  completed: { label: 'Completed', variant: 'success' },
  failed: { label: 'Failed', variant: 'destructive' },
  awaiting_approval: { label: 'Awaiting approval', variant: 'warning' },
  denied: { label: 'Denied', variant: 'secondary' },
};

function formatDuration(durationMs: number): string {
  return durationMs < 1000 ? `${durationMs} ms` : `${(durationMs / 1000).toFixed(1)} s`;
}

/** Tool-call log inside an assistant bubble: name, outcome, duration, and
 *  the result summary / error behind a collapsible details element. */
function ToolCallLog({ toolCalls }: { toolCalls: ToolCallRecord[] }) {
  return (
    <ul aria-label="Tool calls" className="mt-2 space-y-1.5">
      {toolCalls.map((toolCall) => {
        const status = TOOL_CALL_STATUS[toolCall.status];
        const detail = toolCall.error ?? toolCall.resultSummary;
        return (
          <li
            key={toolCall.id}
            className="rounded-md border bg-background/60 px-2.5 py-2 text-start text-xs"
          >
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <Wrench className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <code className="font-semibold">{toolCall.name}</code>
              <Badge variant={status.variant}>{status.label}</Badge>
              {toolCall.durationMs !== undefined && (
                <span className="text-muted-foreground">{formatDuration(toolCall.durationMs)}</span>
              )}
            </p>
            {detail && (
              <details className="mt-1">
                <summary className="cursor-pointer font-medium text-muted-foreground">
                  {toolCall.error ? 'Error details' : 'Result'}
                </summary>
                <p
                  className={cn(
                    'mt-1 whitespace-pre-wrap break-words',
                    toolCall.error ? 'text-destructive' : 'text-muted-foreground',
                  )}
                >
                  {detail}
                </p>
              </details>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function MessageBubble({ message, streaming }: { message: Message; streaming: boolean }) {
  const isUser = message.role === 'user';
  const usage = formatUsage(message.usage);
  const toolCalls = !isUser ? (message.toolCalls ?? []) : [];
  return (
    <li className={cn('flex gap-3', isUser && 'flex-row-reverse')}>
      <span
        className={cn(
          'flex size-8 shrink-0 items-center justify-center rounded-full',
          isUser ? 'bg-secondary text-secondary-foreground' : 'bg-primary/15 text-primary',
        )}
        aria-hidden
      >
        {isUser ? <User className="size-4" /> : <Bot className="size-4" />}
      </span>
      <div className={cn('max-w-[85%] space-y-1 sm:max-w-[75%]', isUser && 'text-end')}>
        <div
          className={cn(
            'rounded-lg px-3.5 py-2.5 text-start text-sm leading-relaxed',
            isUser
              ? 'bg-primary text-primary-foreground'
              : 'bg-muted text-foreground',
            message.status === 'failed' && 'border border-destructive/50 bg-destructive/10',
            message.status === 'incomplete' && !streaming && 'border border-warning/50 bg-warning/10',
          )}
        >
          {message.content ? (
            <p className="whitespace-pre-wrap break-words">{message.content}</p>
          ) : streaming ? (
            <p className="flex items-center gap-2 text-muted-foreground">
              <Loader2 className="size-4 animate-spin" aria-hidden /> Thinking…
            </p>
          ) : toolCalls.length > 0 ? null : (
            <p className="italic text-muted-foreground">(empty reply)</p>
          )}
          {toolCalls.length > 0 && <ToolCallLog toolCalls={toolCalls} />}
          {streaming && message.content && (
            <span className="ms-1 inline-block size-1.5 animate-pulse rounded-full bg-primary align-middle" aria-hidden />
          )}
        </div>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span>{isUser ? 'You' : 'Assistant'}</span>
          <span aria-hidden>·</span>
          <time dateTime={message.createdAt}>{formatDateTime(message.createdAt)}</time>
          {!isUser && message.model && (
            <>
              <span aria-hidden>·</span>
              <span>
                {message.provider ? `${providerLabel(message.provider)} · ` : ''}
                {message.model}
              </span>
            </>
          )}
          {usage && (
            <>
              <span aria-hidden>·</span>
              <span>{usage}</span>
            </>
          )}
          {message.status === 'incomplete' && !streaming && (
            <Badge variant="warning">Incomplete — generation did not finish</Badge>
          )}
          {message.status === 'failed' && <Badge variant="destructive">Failed</Badge>}
        </p>
        {!isUser && message.sources && message.sources.length > 0 && (
          <div className="rounded-md border bg-background/60 px-3 py-2 text-start">
            <p className="text-xs font-semibold text-muted-foreground">Sources</p>
            <ul className="mt-1 space-y-1">
              {message.sources.map((source) => (
                <li key={`${source.documentId}-${source.chunkIndex}`} className="text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{source.filename}</span>
                  {' '}· chunk {source.chunkIndex} · relevance {source.score.toFixed(2)}
                  <span className="block truncate">{source.snippet}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {!isUser && message.contextWarnings && message.contextWarnings.length > 0 && (
          <p className="text-start text-xs text-warning">{message.contextWarnings.join(' ')}</p>
        )}
      </div>
    </li>
  );
}
