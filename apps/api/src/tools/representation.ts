import { createHash } from 'node:crypto';

/**
 * Stage 1 of the PR #12 security follow-up: a pure, bounded engine that
 * expands outbound field values into the representations a receiver could
 * decode (percent, Unicode escapes, Base64, Hex, indicated UTF-16LE)
 * before secret/taint decisions run. It performs no I/O and no logging;
 * decoded text exists only in memory for the detectors in egress.ts and
 * must never reach logs, errors, summaries or classification reasons.
 */
export type SurfaceKind =
  | 'search_query' | 'url_path' | 'url_query_key' | 'url_query_value'
  | 'header_value' | 'body' | 'hostname_label';

export interface Representation {
  /** Decoded text. Internal only: never log or surface this value. */
  text: string;
  surface: SurfaceKind;
  /** Base64/Hex layers above the raw value (percent/Unicode not counted). */
  depth: number;
  /** Symbolic transform chain, e.g. ['percent', 'base64']. No values. */
  via: string[];
  /** Canonical re-encoding + valid text decoding. Unverified (lenient)
   *  representations may prove a confirmed secret, never a taint link. */
  verified: boolean;
}

export interface ExpansionLimits {
  maxDepth: number;
  maxCandidatesPerField: number;
  maxCandidatesPerClassification: number;
  maxDecodedCharsPerRepresentation: number;
  maxDecodedCharsPerClassification: number;
  minBase64Length: number;
  minHexLength: number;
}

export const DEFAULT_EXPANSION_LIMITS: ExpansionLimits = {
  maxDepth: 3,
  maxCandidatesPerField: 32,
  maxCandidatesPerClassification: 128,
  maxDecodedCharsPerRepresentation: 16 * 1024,
  maxDecodedCharsPerClassification: 64 * 1024,
  minBase64Length: 12,
  minHexLength: 16,
};

/** Shared budget so per-classification caps hold across all fields. */
export interface ExpansionBudget {
  candidatesRemaining: number;
  decodedCharsRemaining: number;
  truncated: boolean;
}

export function createExpansionBudget(
  limits: ExpansionLimits = DEFAULT_EXPANSION_LIMITS,
): ExpansionBudget {
  return {
    candidatesRemaining: limits.maxCandidatesPerClassification,
    decodedCharsRemaining: limits.maxDecodedCharsPerClassification,
    truncated: false,
  };
}

export interface ExpansionResult {
  representations: Representation[];
  /** A limit stopped full inspection: callers must not allow_auto. */
  truncated: boolean;
}

const MAX_PERCENT_PASSES = 32;

/** Percent-decode to stability. `plusAsSpace` is the form-encoding
 *  interpretation; the data interpretation preserves '+' (Base64 data,
 *  Bearer tokens). A '+' produced by decoding %2B is never reinterpreted
 *  as a space by a later pass. */
function percentDecode(value: string, plusAsSpace: boolean): string {
  let out = value;
  for (let i = 0; i < MAX_PERCENT_PASSES; i += 1) {
    try {
      const decoded = decodeURIComponent(
        i === 0 && plusAsSpace ? out.replace(/\+/g, ' ') : out,
      );
      if (decoded === out) break;
      out = decoded;
    } catch { break; }
  }
  return out;
}

/** Decode general \uXXXX escapes (JSON-style) as an extra representation.
 *  A valid high+low surrogate escape pair combines into its astral code
 *  point (emoji and other non-BMP text); a lone or mismatched surrogate
 *  escape is rejected as a decode and left untouched, so it can neither
 *  invent a character nor hide the surrounding text from detectors. */
function unicodeEscapeDecode(value: string): string {
  let out = value;
  if (/\\u[0-9a-f]{4}/i.test(out)) {
    out = out.replace(
      /\\+u(d[89ab][0-9a-f]{2})\\+u(d[c-f][0-9a-f]{2})/gi,
      (_match, high: string, low: string) => String.fromCodePoint(
        0x10000
        + ((Number.parseInt(high, 16) - 0xd800) << 10)
        + (Number.parseInt(low, 16) - 0xdc00),
      ),
    );
    out = out.replace(/\\+u([0-9a-f]{4})/gi, (match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return code >= 0xd800 && code <= 0xdfff ? match : String.fromCharCode(code);
    });
  }
  // JSON/JS string escapes a receiver would resolve before decoding:
  // \/ inside a JSON string value, and \xXX byte escapes.
  if (/\\x[0-9a-f]{2}/i.test(out)) {
    out = out.replace(/\\x([0-9a-f]{2})/gi,
      (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  }
  if (out.includes('\\/')) out = out.replace(/\\\//g, '/');
  return out;
}

function decodeBytesToText(bytes: Buffer): string | undefined {
  // UTF-16LE only on clear indicators: BOM, or a regular alternating-NUL
  // pattern over at least 8 bytes. No general guessing.
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    try {
      return new TextDecoder('utf-16le', { fatal: true })
        .decode(bytes.subarray(2));
    } catch { return undefined; }
  }
  if (bytes.length >= 8 && bytes.length % 2 === 0) {
    let nulOdd = 0;
    let pairs = 0;
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      pairs += 1;
      if (bytes[i] !== 0 && bytes[i + 1] === 0) nulOdd += 1;
    }
    if (nulOdd === pairs) {
      try {
        return new TextDecoder('utf-16le', { fatal: true }).decode(bytes);
      } catch { return undefined; }
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { return undefined; }
}

interface Candidate {
  kind: 'base64' | 'hex';
  raw: string;
}

function base64Candidates(text: string, minLength: number): Candidate[] {
  const out: Candidate[] = [];
  // Whitespace-wrapped Base64 (MIME-style line wrapping): a receiver
  // joins the chunks, so the joined form is a candidate too.
  for (const match of text.matchAll(
    /[A-Za-z0-9+/_-]{8,}={0,2}(?:[ \t\r\n]+[A-Za-z0-9+/_-]{4,}={0,2})+/g,
  )) {
    const joined = match[0].replace(/\s+/g, '');
    const core = joined.replace(/=+$/, '');
    if (core.length >= minLength && core.length % 4 !== 1
      && !(/[+/]/.test(core) && /[-_]/.test(core))) {
      out.push({ kind: 'base64', raw: joined });
    }
  }
  // Segments split on characters outside both Base64 alphabets; '=' is
  // kept inside a segment first (padding), then key=value parts are also
  // considered so a value after '=' is its own candidate.
  for (const segment of text.split(/[^A-Za-z0-9+/_=-]+/)) {
    if (!segment) continue;
    const parts = [segment, ...segment.split('=')];
    for (const part of parts) {
      const candidate = part.replace(/=+$/, (pad) => pad.slice(0, 2));
      const core = candidate.replace(/=+$/, '');
      if (core.length < minLength) continue;
      if (core.length % 4 === 1) continue;
      const standard = /[+/]/.test(core);
      const urlSafe = /[-_]/.test(core);
      if (standard && urlSafe) continue; // never mix alphabets
      if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(candidate)) continue;
      out.push({ kind: 'base64', raw: candidate });
    }
  }
  return out;
}

function hexCandidates(text: string, minLength: number): Candidate[] {
  const out: Candidate[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    if (!seen.has(raw)) { seen.add(raw); out.push({ kind: 'hex', raw }); }
  };
  for (const match of text.matchAll(/0[xX]([0-9a-fA-F]+)/g)) {
    if (match[1].length >= minLength) add(match[0]);
  }
  // Byte-separated forms: aa:bb:..., aa-bb-..., aa bb ...
  for (const match of text.matchAll(
    /\b[0-9a-fA-F]{2}(?:[:\- ][0-9a-fA-F]{2}){7,}\b/g,
  )) add(match[0]);
  for (const match of text.matchAll(/\b[0-9a-fA-F]+\b/g)) {
    if (match[0].length >= minLength) add(match[0]);
  }
  return out;
}

function decodeCandidate(candidate: Candidate): {
  text: string; verified: boolean;
} | undefined {
  if (candidate.kind === 'base64') {
    const core = candidate.raw.replace(/=+$/, '');
    const urlSafe = /[-_]/.test(core);
    const standardCore = core.replace(/-/g, '+').replace(/_/g, '/');
    const padded = standardCore + '='.repeat((4 - (standardCore.length % 4)) % 4);
    const bytes = Buffer.from(padded, 'base64');
    if (bytes.length === 0) return undefined;
    const text = decodeBytesToText(bytes);
    if (text === undefined) return undefined;
    // Canonical check: re-encoding must reproduce the candidate core
    // (padding tolerated). A lenient decode that still yields text is
    // kept unverified: it can prove a confirmed secret (a receiver may
    // decode leniently) but never a taint link.
    const reencoded = (urlSafe
      ? bytes.toString('base64url')
      : bytes.toString('base64')).replace(/=+$/, '');
    return { text, verified: reencoded === core };
  }
  const digits = candidate.raw.replace(/^0[xX]/, '').replace(/[:\- ]/g, '');
  if (digits.length % 2 !== 0) {
    // Odd-length hex: lenient receivers may drop the final nibble.
    const bytes = Buffer.from(digits.slice(0, -1), 'hex');
    const text = decodeBytesToText(bytes);
    return text === undefined ? undefined : { text, verified: false };
  }
  const bytes = Buffer.from(digits, 'hex');
  if (bytes.length === 0) return undefined;
  const text = decodeBytesToText(bytes);
  if (text === undefined) return undefined;
  return { text, verified: bytes.toString('hex') === digits.toLowerCase() };
}

export function expandRepresentations(
  value: string,
  surface: SurfaceKind,
  limits: ExpansionLimits = DEFAULT_EXPANSION_LIMITS,
  budget: ExpansionBudget = createExpansionBudget(limits),
): ExpansionResult {
  const representations: Representation[] = [];
  const visited = new Set<string>();
  let fieldCandidates = 0;
  let truncated = false;

  const enqueue = (rep: Representation, queue: Representation[]): boolean => {
    const key = createHash('sha256')
      .update(surface).update('\0').update(rep.text).digest('hex');
    if (visited.has(key)) return false;
    if (rep.depth > 0 || rep.via.length > 0) {
      if (rep.text.length > limits.maxDecodedCharsPerRepresentation
        || rep.text.length > budget.decodedCharsRemaining) {
        truncated = true;
        budget.truncated = true;
        return false;
      }
      budget.decodedCharsRemaining -= rep.text.length;
    }
    visited.add(key);
    representations.push(rep);
    queue.push(rep);
    return true;
  };

  const queue: Representation[] = [];
  enqueue(
    { text: value, surface, depth: 0, via: [], verified: true }, queue,
  );

  while (queue.length > 0) {
    const rep = queue.shift()!;
    // Percent interpretations are surface-correct: '+' is form-encoding
    // for a space only in URL query keys/values. Query surfaces also keep
    // the data reading so standard Base64 (which may contain '+') stays
    // intact for extraction; on every other surface (search query, path,
    // headers, body, hostname) '+' is data and is never turned into a
    // space, so it cannot manufacture a taint phrase or break Base64.
    const percentForms: Array<[string, string]> = [
      [percentDecode(rep.text, false), 'percent'],
      ...(surface === 'url_query_key' || surface === 'url_query_value'
        ? [[percentDecode(rep.text, true), 'percent-form'] as [string, string]]
        : []),
    ];
    for (const [decoded, via] of percentForms) {
      if (decoded !== rep.text) {
        enqueue({
          text: decoded, surface, depth: rep.depth,
          via: [...rep.via, via], verified: rep.verified,
        }, queue);
      }
    }
    const unicodeDecoded = unicodeEscapeDecode(rep.text);
    if (unicodeDecoded !== rep.text) {
      enqueue({
        text: unicodeDecoded, surface, depth: rep.depth,
        via: [...rep.via, 'unicode-escape'], verified: rep.verified,
      }, queue);
    }

    const candidates = [
      ...base64Candidates(rep.text, limits.minBase64Length),
      ...hexCandidates(rep.text, limits.minHexLength),
    ];
    if (candidates.length === 0) continue;
    if (rep.depth >= limits.maxDepth) {
      // Encoded content remains beyond the inspected depth: inspection
      // is incomplete, so the caller must escalate, never allow_auto.
      truncated = true;
      budget.truncated = true;
      continue;
    }
    for (const candidate of candidates) {
      fieldCandidates += 1;
      if (fieldCandidates > limits.maxCandidatesPerField
        || budget.candidatesRemaining <= 0) {
        truncated = true;
        budget.truncated = true;
        break;
      }
      budget.candidatesRemaining -= 1;
      const decoded = decodeCandidate(candidate);
      if (!decoded) continue;
      enqueue({
        text: decoded.text, surface, depth: rep.depth + 1,
        via: [...rep.via, candidate.kind],
        verified: rep.verified && decoded.verified,
      }, queue);
    }
  }

  return { representations, truncated: truncated || budget.truncated };
}
