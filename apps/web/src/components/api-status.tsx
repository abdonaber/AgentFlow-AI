import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, Server } from 'lucide-react';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { cn } from '../lib/utils';

type HealthState =
  | { kind: 'checking' }
  | { kind: 'connected'; detail: string | null; checkedAt: Date }
  | { kind: 'offline'; checkedAt: Date };

const HEALTH_TIMEOUT_MS = 5000;

/**
 * Real API connectivity check: fetches /health (proxied to the API on
 * localhost:4000 in dev). Shows exactly what the network says — Connected
 * only on an OK response, Offline otherwise. Nothing is simulated.
 */
export function ApiStatus() {
  const [state, setState] = useState<HealthState>({ kind: 'checking' });
  const requestRef = useRef(0);

  const check = useCallback(async () => {
    const requestId = ++requestRef.current;
    setState({ kind: 'checking' });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
    try {
      const response = await fetch('/health', { signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      let detail: string | null = null;
      try {
        const body: unknown = await response.json();
        if (body && typeof body === 'object' && 'status' in body) {
          const status = (body as { status: unknown }).status;
          if (typeof status === 'string') detail = status;
        }
      } catch {
        // A non-JSON OK response still means the API answered.
      }
      if (requestRef.current === requestId) {
        setState({ kind: 'connected', detail, checkedAt: new Date() });
      }
    } catch {
      if (requestRef.current === requestId) {
        setState({ kind: 'offline', checkedAt: new Date() });
      }
    } finally {
      clearTimeout(timeout);
    }
  }, []);

  useEffect(() => {
    void check();
  }, [check]);

  return (
    <Card>
      <CardHeader className="flex-row items-start justify-between space-y-0">
        <div className="space-y-1.5">
          <CardTitle className="flex items-center gap-2">
            <Server className="size-4 text-primary" aria-hidden />
            API connection
          </CardTitle>
          <CardDescription>
            Live check against <code className="text-foreground/80">GET /health</code> on the
            AgentFlow API.
          </CardDescription>
        </div>
        {state.kind === 'checking' && <Badge variant="outline">Checking…</Badge>}
        {state.kind === 'connected' && (
          <Badge variant="success">
            <span className="size-1.5 rounded-full bg-success" aria-hidden />
            Connected
          </Badge>
        )}
        {state.kind === 'offline' && (
          <Badge variant="warning">
            <span className="size-1.5 rounded-full bg-warning" aria-hidden />
            Offline
          </Badge>
        )}
      </CardHeader>
      <CardContent className="flex flex-wrap items-center gap-3">
        <p className="text-sm text-muted-foreground" role="status">
          {state.kind === 'checking' && 'Contacting the API…'}
          {state.kind === 'connected' &&
            `The API answered${state.detail ? ` with status “${state.detail}”` : ''} at ${state.checkedAt.toLocaleTimeString()}.`}
          {state.kind === 'offline' &&
            `No answer from the API at ${state.checkedAt.toLocaleTimeString()}. Start it with the API dev command, then re-check.`}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void check()}
          disabled={state.kind === 'checking'}
          className="ms-auto"
        >
          <RefreshCw className={cn(state.kind === 'checking' && 'animate-spin')} aria-hidden />
          Re-check
        </Button>
      </CardContent>
    </Card>
  );
}
