import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

/**
 * SSRF-hardened outbound HTTP for the http_request tool.
 *
 * Defences, in order:
 *  - http/https only, no URL credentials, standard ports only (80/443,
 *    matching the scheme) unless the host is explicitly allow-listed;
 *  - optional host allow-list (HTTP_TOOL_ALLOWED_HOSTS): when configured,
 *    only those exact hosts (or subdomains of `*.example.com`) are allowed;
 *  - hostname is resolved via DNS and EVERY returned address must be a
 *    public unicast address — private, loopback, link-local (incl. cloud
 *    metadata 169.254.169.254), CGNAT, multicast, reserved and
 *    documentation ranges are refused for IPv4 and IPv6 (incl. IPv4-mapped
 *    and 6to4 forms);
 *  - the TCP connection is made to the validated IP directly (Host header
 *    and TLS SNI/cert verification still use the hostname), so a DNS
 *    rebinding between validation and connect cannot redirect the request
 *    to an internal address;
 *  - redirects are followed manually (max 3) and every hop re-runs the
 *    full validation; a redirect that changes method to GET drops the body;
 *  - response body is capped while streaming; request has a hard deadline
 *    and honours the caller's AbortSignal.
 */
export class SafeHttpError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'SafeHttpError';
  }
}

const MAX_REDIRECTS = 3;
export const MAX_HTTP_RESPONSE_BYTES = 256 * 1024;

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => ((acc << 8) | Number(part)) >>> 0, 0);
}
function inCidr4(ip: number, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ip & mask) === (ipv4ToInt(base) & mask);
}

/** True only for globally routable unicast IPv4 addresses. */
export function isPublicIpv4(ip: string): boolean {
  if (!net.isIPv4(ip)) return false;
  const n = ipv4ToInt(ip);
  const blocked: Array<[string, number]> = [
    ['0.0.0.0', 8], // "this host"
    ['10.0.0.0', 8], // private
    ['100.64.0.0', 10], // CGNAT shared address space
    ['127.0.0.0', 8], // loopback
    ['169.254.0.0', 16], // link-local incl. cloud metadata
    ['172.16.0.0', 12], // private
    ['192.0.0.0', 24], // IETF protocol assignments
    ['192.0.2.0', 24], // TEST-NET-1
    ['192.88.99.0', 24], // 6to4 relay anycast (deprecated)
    ['192.168.0.0', 16], // private
    ['198.18.0.0', 15], // benchmarking
    ['198.51.100.0', 24], // TEST-NET-2
    ['203.0.113.0', 24], // TEST-NET-3
    ['224.0.0.0', 4], // multicast
    ['240.0.0.0', 4], // reserved incl. 255.255.255.255
  ];
  return !blocked.some(([base, bits]) => inCidr4(n, base, bits));
}

/** Expand an IPv6 address to 8 hextets, or null when unparseable. */
function expandIpv6(ip: string): number[] | null {
  let addr = ip.toLowerCase().split('%')[0]!; // drop zone id
  // IPv4-embedded tail (::ffff:1.2.3.4)
  const v4 = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    if (!net.isIPv4(v4[1]!)) return null;
    const n = ipv4ToInt(v4[1]!);
    addr = `${addr.slice(0, addr.length - v4[1]!.length)}${((n >>> 16) & 0xffff).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [left, right] = addr.split('::');
  const leftParts = left ? left.split(':').filter(Boolean) : [];
  const rightParts = right !== undefined && right !== '' ? right.split(':').filter(Boolean) : [];
  if (right === undefined && leftParts.length !== 8) return null;
  if (leftParts.length + rightParts.length > 8) return null;
  const missing = 8 - leftParts.length - rightParts.length;
  const parts = [...leftParts, ...Array.from({ length: missing }, () => '0'), ...rightParts];
  const hextets = parts.map((p) => Number.parseInt(p, 16));
  return hextets.length === 8 && hextets.every((h) => Number.isInteger(h) && h >= 0 && h <= 0xffff)
    ? hextets
    : null;
}

/** True only for globally routable unicast IPv6 addresses. */
export function isPublicIpv6(ip: string): boolean {
  if (!net.isIPv6(ip)) return false;
  const h = expandIpv6(ip);
  if (!h) return false;
  const [a, b] = [h[0]!, h[1]!];
  if (h.every((x) => x === 0)) return false; // :: unspecified
  if (h.slice(0, 7).every((x) => x === 0) && h[7] === 1) return false; // ::1 loopback
  // IPv4-mapped ::ffff:a.b.c.d and 6to4 2002::/16 embed an IPv4 address:
  // judge the embedded address by the IPv4 rules.
  if (h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff) {
    return isPublicIpv4(`${h[6]! >> 8}.${h[6]! & 0xff}.${h[7]! >> 8}.${h[7]! & 0xff}`);
  }
  if (a === 0x2002) {
    return isPublicIpv4(`${b >> 8}.${b & 0xff}.${h[2]! >> 8}.${h[2]! & 0xff}`);
  }
  if ((a & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((a & 0xfe00) === 0xfc00) return false; // fc00::/7 unique-local
  if ((a & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  if (a === 0x2001 && b === 0x0db8) return false; // documentation
  if (a === 0x0100) return false; // 100::/64 discard-only (first hextet 0x0100 with next bits 0)
  if ((a & 0xe000) !== 0x2000) return false; // only 2000::/3 global unicast
  return true;
}

export function isPublicIp(ip: string): boolean {
  return net.isIPv4(ip) ? isPublicIpv4(ip) : net.isIPv6(ip) ? isPublicIpv6(ip) : false;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost', 'metadata.google.internal', 'metadata', 'instance-data',
]);

export interface SafeHttpOptions {
  method: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Exact hosts or `*.example.com` patterns; empty = any public host. */
  allowedHosts?: string[];
  /** PR4: approved/auto envelope; redirects may not leave it. */
  egressEnvelopeHash?: string;
  egressAuto?: boolean;
  /** PR4: reclassify the (decoded-aware) redirect target with the egress
   *  policy before sending; return false to block the hop. */
  validateRedirectTarget?: (target: {
    url: URL; method: string;
    headers: Record<string, string>; body?: string;
  }) => boolean;
  /** TEST ONLY: injectable DNS resolver. */
  resolve?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  /** TEST ONLY: injectable single-hop transport (receives validated IP). */
  transport?: (req: {
    url: URL; ip: string; method: string;
    headers: Record<string, string>; body?: string;
    timeoutMs: number; signal?: AbortSignal;
  }) => Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string; truncated: boolean }>;
}

export interface SafeHttpResult {
  status: number;
  finalUrl: string;
  contentType?: string;
  body: string;
  truncated: boolean;
  redirects: number;
}

function hostAllowed(hostname: string, allowedHosts: string[]): boolean {
  if (allowedHosts.length === 0) return true;
  const host = hostname.toLowerCase();
  return allowedHosts.some((pattern) => {
    const p = pattern.trim().toLowerCase();
    if (p.startsWith('*.')) return host === p.slice(2) || host.endsWith(p.slice(1));
    return host === p;
  });
}

async function validateUrl(
  rawUrl: string, allowedHosts: string[],
  resolve: NonNullable<SafeHttpOptions['resolve']>,
): Promise<{ url: URL; ip: string }> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SafeHttpError('invalid_url', 'The URL is not valid.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SafeHttpError('blocked_url', 'Only http:// and https:// URLs are allowed.');
  }
  if (url.username || url.password) {
    throw new SafeHttpError('blocked_url', 'URLs with embedded credentials are not allowed.');
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname || BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost')
    || hostname.endsWith('.internal') || hostname.endsWith('.local')) {
    throw new SafeHttpError('blocked_url', 'This host is not allowed.');
  }
  if (!hostAllowed(hostname, allowedHosts)) {
    throw new SafeHttpError('blocked_url', 'This host is not in the allowed-hosts list for the HTTP tool.');
  }
  const defaultPort = url.protocol === 'https:' ? 443 : 80;
  const port = url.port ? Number(url.port) : defaultPort;
  if (port !== defaultPort && allowedHosts.length === 0) {
    throw new SafeHttpError('blocked_url', 'Only the standard port for the scheme is allowed.');
  }
  // Literal IP: judge it directly, no DNS involved.
  if (net.isIP(hostname)) {
    if (!isPublicIp(hostname)) {
      throw new SafeHttpError('blocked_url', 'Requests to private or reserved IP addresses are blocked.');
    }
    return { url, ip: hostname };
  }
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await resolve(hostname);
  } catch {
    throw new SafeHttpError('dns_failed', 'The host could not be resolved.');
  }
  if (addresses.length === 0) {
    throw new SafeHttpError('dns_failed', 'The host could not be resolved.');
  }
  // Every resolved address must be public: a name that resolves to a mix
  // of public and private addresses is a rebinding attempt.
  for (const { address } of addresses) {
    if (!isPublicIp(address)) {
      throw new SafeHttpError('blocked_url', 'The host resolves to a private or reserved address and is blocked.');
    }
  }
  return { url, ip: addresses[0]!.address };
}

function singleHop(req: {
  url: URL; ip: string; method: string;
  headers: Record<string, string>; body?: string;
  timeoutMs: number; signal?: AbortSignal;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string; truncated: boolean }> {
  return new Promise((resolvePromise, reject) => {
    const isHttps = req.url.protocol === 'https:';
    const port = req.url.port ? Number(req.url.port) : isHttps ? 443 : 80;
    const headers: Record<string, string> = {
      ...req.headers,
      host: req.url.host,
      'user-agent': 'AgentFlow-AI-Tool/1.0',
      accept: req.headers.accept ?? '*/*',
    };
    if (req.body !== undefined) headers['content-length'] = String(Buffer.byteLength(req.body));
    const request = (isHttps ? https : http).request({
      host: req.ip,
      port,
      path: `${req.url.pathname}${req.url.search}`,
      method: req.method,
      headers,
      // TLS: SNI + certificate verification against the hostname, even
      // though TCP goes to the validated IP.
      ...(isHttps ? { servername: req.url.hostname, rejectUnauthorized: true } : {}),
      timeout: req.timeoutMs,
    }, (response) => {
      const chunks: Buffer[] = [];
      let received = 0;
      let truncated = false;
      response.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (received > MAX_HTTP_RESPONSE_BYTES) {
          truncated = true;
          const keep = chunk.subarray(0, Math.max(0, MAX_HTTP_RESPONSE_BYTES - (received - chunk.length)));
          if (keep.length > 0) chunks.push(keep);
          response.destroy();
          finish();
          return;
        }
        chunks.push(chunk);
      });
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8'),
          truncated,
        });
      };
      response.on('end', finish);
      response.on('error', (err) => { if (!settled) { settled = true; cleanup(); reject(err); } });
    });
    const onAbort = () => request.destroy(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    const cleanup = () => req.signal?.removeEventListener('abort', onAbort);
    if (req.signal) {
      if (req.signal.aborted) { onAbort(); }
      else req.signal.addEventListener('abort', onAbort, { once: true });
    }
    request.on('timeout', () => {
      request.destroy(new SafeHttpError('timeout', 'The HTTP request timed out.'));
    });
    request.on('error', (err) => { cleanup(); reject(err); });
    if (req.body !== undefined) request.write(req.body);
    request.end();
  });
}

export async function safeHttpRequest(rawUrl: string, options: SafeHttpOptions): Promise<SafeHttpResult> {
  const allowedHosts = options.allowedHosts ?? [];
  const resolve = options.resolve ?? ((hostname: string) => lookup(hostname, { all: true, verbatim: true }));
  const transport = options.transport ?? singleHop;
  const deadline = Date.now() + options.timeoutMs;
  let currentUrl = rawUrl;
  let method = options.method.toUpperCase();
  let body = options.body;
  let headers = { ...options.headers };
  let redirects = 0;

  for (;;) {
    if (options.signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new SafeHttpError('timeout', 'The HTTP request timed out.');
    const { url, ip } = await validateUrl(currentUrl, allowedHosts, resolve);
    let hop: Awaited<ReturnType<typeof singleHop>>;
    try {
      hop = await transport({
        url, ip, method, headers, body,
        timeoutMs: remaining, signal: options.signal,
      });
    } catch (err) {
      if (err instanceof SafeHttpError) throw err;
      if (err instanceof Error && err.name === 'AbortError') throw err;
      // Never leak socket/TLS internals (they can contain addresses).
      throw new SafeHttpError('request_failed', 'The HTTP request failed.');
    }
    const location = hop.headers.location;
    if ([301, 302, 303, 307, 308].includes(hop.status) && typeof location === 'string') {
      redirects += 1;
      if (redirects > MAX_REDIRECTS) {
        throw new SafeHttpError('too_many_redirects', `More than ${MAX_REDIRECTS} redirects.`);
      }
      const target = new URL(location, url);
      // Redirect enforcement before any request to the target: manual
      // handling only, no downgrade, no cross-host hop outside the
      // approved/auto envelope, and no sensitive headers across hosts.
      if (url.protocol === 'https:' && target.protocol === 'http:') {
        throw new SafeHttpError('blocked_redirect', 'HTTPS to HTTP redirects are blocked.');
      }
      const currentPort = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
      const targetPort = target.port ? Number(target.port) : target.protocol === 'https:' ? 443 : 80;
      if (targetPort !== currentPort) {
        throw new SafeHttpError('blocked_redirect',
          'Redirects that change the port are outside the approved egress envelope; submit the final URL as a new request.');
      }
      if (target.hostname.toLowerCase() !== url.hostname.toLowerCase()) {
        headers = Object.fromEntries(Object.entries(headers).filter(([name]) =>
          !['authorization', 'cookie', 'x-api-key', 'content-type'].includes(name.toLowerCase())));
        body = undefined;
        throw new SafeHttpError('blocked_redirect',
          'Cross-host redirects are outside the approved egress envelope; submit the final URL as a new request.');
      }
      if ((hop.status === 307 || hop.status === 308) && !['GET', 'HEAD'].includes(method)) {
        throw new SafeHttpError('blocked_redirect',
          'Redirects that preserve a non-GET request are outside the approved egress envelope.');
      }
      let nextMethod = method;
      let nextBody = body;
      let nextHeaders = headers;
      if (hop.status === 303 || ((hop.status === 301 || hop.status === 302) && method === 'POST')) {
        nextMethod = 'GET';
        nextBody = undefined;
        nextHeaders = Object.fromEntries(Object.entries(headers).filter(([name]) =>
          name.toLowerCase() !== 'content-type'));
      }
      // Reclassify the redirect target with the egress policy before any
      // request is sent to it. The classifier decodes percent-encoding
      // repeatedly, so an encoded secret/sensitive query on the same host
      // cannot slip past a raw-text check. Without a policy callback, fall
      // back to the same check on the decoded query.
      if (options.validateRedirectTarget) {
        if (!options.validateRedirectTarget({
          url: target, method: nextMethod, headers: nextHeaders, body: nextBody,
        })) {
          throw new SafeHttpError('blocked_redirect',
            'Redirect target is outside the approved egress envelope; submit the final URL as a new request.');
        }
      } else {
        let decodedSearch = target.search;
        for (let i = 0; i < 32; i += 1) {
          try {
            // Only a literal '+' in the original query is a space; a '+'
            // decoded from %2B is data and stays a plus (see egress.ts).
            const decoded = decodeURIComponent(
              i === 0 ? decodedSearch.replace(/\+/g, ' ') : decodedSearch);
            if (decoded === decodedSearch) break;
            decodedSearch = decoded;
          } catch { break; }
        }
        if (/%[0-9a-f]{2}/i.test(decodedSearch)
          || /(token|secret|password|api[_-]?key|authorization|cookie)\s*[:=]/i.test(decodedSearch)
          || target.search.length > 200) {
          throw new SafeHttpError('blocked_redirect',
            'Redirect target query is outside the approved egress envelope.');
        }
      }
      currentUrl = target.toString();
      method = nextMethod;
      body = nextBody;
      headers = nextHeaders;
      continue; // full SSRF/DNS/policy re-validation before transport
    }
    const contentType = hop.headers['content-type'];
    return {
      status: hop.status,
      finalUrl: url.toString(),
      contentType: typeof contentType === 'string' ? contentType : undefined,
      body: hop.body,
      truncated: hop.truncated,
      redirects,
    };
  }
}
